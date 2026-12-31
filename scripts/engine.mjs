import {COMBAT_ID, EFFECTS_ID, MODULE_ID, wrapMethod} from "./shared.mjs";
import {compileSoundRules, matchesSound} from "./rules.mjs";
import {playSound} from "./playback.mjs";
import {canSelectCue, clearMissingCues, preloadSceneCues} from "./cues.mjs";
import {actionLabel, attackShots, calledShotFor, effectsApi, installRollCapture, resolve, rollItem, rollOutcome} from "./rolls.mjs";

const detailKey = "soundEngine";
const woundKey = "system.wounds.value";
const incapacitated = "incapacitated";
const rangeFlags = new Set(["short-range", "medium-range", "long-range", "extreme-range"]);
const outcomeFlag = /^(?:success|fail|critical-failure|raise-\d+)$/;
const moving = new WeakMap();
const macroActions = new WeakMap();
let library = compileSoundRules([]);

export function setSfxEngineRules(entries) {
  library = compileSoundRules(entries);
  clearMissingCues();
  warmSceneSounds();
}

function warmSceneSounds(scene = globalThis.canvas?.scene ?? game.scenes?.viewed ?? game.scenes?.current) {
  if (!game.audio || !scene) return;
  const names = new Set();
  for (const token of scene.tokens ?? []) {
    const name = token.actor?.name;
    if (name) names.add(name);
  }
  const sources = library.sourcesForActors(names);
  preloadSceneCues(scene.id, Array.from(sources, ([path, files]) => ({path, files})));
}

function rollRecipients(message) {
  if (!message?.blind && !message?.whisper?.length) return undefined;
  const author = message.author;
  const recipients = new Set(message.whisper ?? []);
  if (message.blind) {
    if (!recipients.size) for (const user of game.users) if (user.isGM) recipients.add(user.id);
    if (author?.isGM) recipients.add(author.id);
    else if (author) recipients.delete(author.id);
  } else if (author) recipients.add(author.id);
  return [...recipients];
}

const forActor = (trigger, actor) => library.forActor(trigger, actor?.name);
const warn = error => console.warn(`${MODULE_ID} | SFX Engine`, error);
const local = userId => userId === game.user.id;
const memoize = fn => {
  let done = false;
  let value;
  return () => {
    if (!done) { value = fn(); done = true; }
    return value;
  };
};

function scheduleSound(rule, recipients, onUnavailable, elapsed = 0) {
  if (!rule.volume) return;
  const broadcast = () => {
    void playSound(rule.src, true, rule.files, {recipients, onUnavailable, volume: rule.volume}).catch(warn);
  };
  const delay = rule.delay - elapsed;
  if (delay > 0) setTimeout(broadcast, delay);
  else broadcast();
}

const passesChance = rule => rule.chance >= 100 || Math.random() * 100 < rule.chance;

function play(rules, event, heard) {
  for (const rule of rules) {
    if (heard?.has(rule) || !matchesSound(rule, event) || !passesChance(rule)) continue;
    heard?.add(rule);
    scheduleSound(rule, event.recipients);
  }
}

function equipmentMatcher(effects) {
  const inventories = new WeakMap();
  const itemFlags = new WeakMap();
  const {CARRIED} = CONFIG.SWADE.CONST.EQUIP_STATE;
  return (actor, state, predicate) => {
    if (!actor?.items || !effects?.getFlags || !effects?.testPredicate) return false;
    if (!inventories.has(actor)) {
      const items = {equipped: [], carried: []};
      for (const item of actor.items) {
        const status = Number(item.system?.equipStatus);
        if (!(Number(item.system?.quantity ?? 1) > 0)) continue;
        if (status === CARRIED) items.carried.push(item);
        else if (status > CARRIED) items.equipped.push(item);
      }
      inventories.set(actor, items);
    }
    return inventories.get(actor)[state].some(item => {
      if (!itemFlags.has(item)) {
        const flags = effects.getFlags(item) ?? [];
        // Item flags do not always include the native gear type.
        const excluded = item.flags?.[EFFECTS_ID]?.excludedTags ?? [];
        itemFlags.set(item, item.type && !excluded.includes(item.type) ? [...flags, item.type] : flags);
      }
      return effects.testPredicate(predicate, {actor: itemFlags.get(item)});
    });
  };
}

function eventDetails({actor, source, target, item, effect, names, result, band, raises, critical, rollContext, actorFlags, targetFlags,
  combatRoll, resolvedDamage, attackKind, sourceActor = actor, targetActor, matchEquipment, recipients}) {
  const effects = effectsApi();
  const documentFlags = (doc, token) => doc && effects?.getFlags?.(doc, token);
  const combined = (doc, token) => doc ? [...documentFlags(doc, token) ?? [], ...documentFlags(token) ?? []] : undefined;
  const providedItem = memoize(() => typeof item === "function" ? item() : item);
  const context = memoize(() => {
    const saved = rollContext?.();
    if (!saved?.hasRoll && !combatRoll) return saved;
    let roll = saved?.roll ?? [];
    // A native chat card can have an attack item even when the roll context has none.
    const attackItem = attackKind && !saved?.itemUuid && !saved?.item?.length && providedItem();
    if (attackItem) {
      const flags = [...documentFlags(attackItem) ?? [], "attack", attackKind];
      if (attackItem.type === "weapon" || attackItem.type === "shield" && attackItem.system?.isMelee) flags.push("weapon");
      roll = [...new Set([...roll, ...flags])];
    }
    const range = rangeFlags.has(`${band}-range`) ? `${band}-range`
      : saved?.attackRanges?.find(entry => entry.uuid === target?.uuid)?.flag;
    if (!resolvedDamage && (range || target && saved?.attackRanges?.length)) {
      roll = roll.filter(flag => !rangeFlags.has(flag));
      if (range) roll.push(range);
    }
    if (result) {
      const successful = ["hit", "distracted", "success", "raise"].includes(result);
      const outcome = successful
        ? raises ? [`raise-${raises}`, "success"] : ["success"]
        : critical ? ["critical-failure", "fail"] : ["fail"];
      roll = [...roll.filter(flag => !outcomeFlag.test(flag)), ...outcome];
    }
    const scoped = {...saved, roll, hasRoll: true};
    return resolvedDamage ? scoped : effects?.withGrantedRollFlags?.(scoped) ?? scoped;
  });
  const sourceToken = memoize(() => source ?? resolve(context()?.tokenUuid));
  const targetToken = memoize(() => target === undefined ? resolve(context()?.targetUuids?.[0]) : target);
  const selectedItem = memoize(() => resolve(context()?.itemUuid) ?? providedItem());
  const lookups = {
    roll: () => context()?.hasRoll ? context().roll : undefined,
    opposed: () => context()?.hasRoll ? context().opposed : undefined,
    actor: actorFlags ?? memoize(() => {
      const defender = targetToken(), attacker = sourceToken();
      return combined(actor, defender?.actor === actor ? defender : attacker?.actor === actor ? attacker : actor?.token);
    }),
    target: targetFlags ?? memoize(() => combined(targetToken()?.actor ?? targetActor, targetToken())),
    effect: memoize(() => effect ? [...documentFlags(effect) ?? [], ...effect.statuses ?? []] : undefined),
    attacker: memoize(() => {
      const token = sourceToken();
      const saved = context();
      return saved?.actorUuid || Array.isArray(saved?.attacker) && saved.attacker.length
        ? saved.attacker ?? combined(token?.actor, token) : combined(token?.actor, token);
    }),
    item: memoize(() => {
      const saved = context();
      return saved?.itemUuid || Array.isArray(saved?.item) && saved.item.length
        ? saved.item ?? documentFlags(selectedItem()) : documentFlags(selectedItem());
    })
  };
  const contexts = new Map();
  return {names: names && memoize(names), result, recipients, testPredicate: effects?.testPredicate,
    testEquipment({side, state}, predicate) {
      const owner = side === "source" ? sourceToken()?.actor ?? resolve(context()?.actorUuid) ?? sourceActor
        : targetToken()?.actor ?? targetActor;
      matchEquipment ??= equipmentMatcher(effects);
      return matchEquipment(owner, state, predicate);
    },
    flagContext(key) {
      if (!contexts.has(key)) {
        const flags = lookups[key]?.();
        contexts.set(key, Array.isArray(flags) ? {[key === "effect" ? "actor" : key]: flags, hasRoll: true} : null);
      }
      return contexts.get(key);
    }};
}

function actorSound(trigger, actor, details = {}) {
  const rules = forActor(trigger, actor);
  if (rules.length) play(rules, eventDetails({actor, ...details}));
}

function damageSound(trigger, actor, detail, effect) {
  const rules = forActor(trigger, actor);
  if (!rules.length) return;
  const message = detail?.messageId && game.messages.get(detail.messageId);
  const recipients = rollRecipients(message);
  if (recipients?.length === 0) return;
  const rollContext = memoize(() => {
    const context = message && effectsApi()?.getRollContext?.(message);
    return Array.isArray(detail?.rollFlags) ? {...context, ...detail.rollContext, roll: detail.rollFlags, hasRoll: true} : context;
  });
  play(rules, eventDetails({actor, effect, recipients, names: effect && (() => [effect.name, ...effect.statuses]),
    sourceActor: message?.speakerActor ?? null, targetActor: actor,
    source: resolve(detail?.sourceUuid ?? message?.flags?.[COMBAT_ID]?.attack?.sourceTokenUuid),
    target: resolve(detail?.targetUuid), item: detail?.itemUuid || message
      ? () => detail?.itemUuid ? resolve(detail.itemUuid) : rollItem(message) : undefined,
    rollContext, targetFlags: Array.isArray(detail?.targetFlags) ? () => detail.targetFlags : undefined,
    resolvedDamage: Array.isArray(detail?.rollFlags)}));
}

function actionSound(actor, details, rules = forActor("action", actor)) {
  if (!rules.length) return;
  const item = typeof details.item === "function" ? details.item() : details.item;
  const macro = item && macroActions.get(item);
  if (macro?.played) return;
  if (macro) macro.played = true;
  play(rules, eventDetails({actor, ...details, names: () => [details.action, macro?.name, item?.name]}));
}

export function suppressionSoundShots(suppression, selectionPhase = false) {
  const selected = suppression?.selected;
  const hits = new Set(selected);
  return (suppression?.results ?? []).flatMap((row, shot) => {
    if (selectionPhase ? row.outcome !== "raise" || !selected : row.outcome === "raise" && selected === null) return [];
    const result = hits.has(row.uuid) ? "hit" : row.outcome === "miss" ? "miss" : "distracted";
    return [{...row, result, shot}];
  });
}

function playMiss(incoming, outgoing, defenderEvent, attackerEvent, played, recipients) {
  const candidates = [];
  for (const rule of incoming) {
    if (!matchesSound(rule, defenderEvent) || !passesChance(rule)) continue;
    if (rule.layerOnMiss) scheduleSound(rule, recipients);
    else candidates.push({rule, outgoing: false});
  }
  if (attackerEvent) for (const rule of outgoing) {
    if (played.has(rule) || !matchesSound(rule, attackerEvent) || !passesChance(rule)) continue;
    if (rule.layerOnMiss) {
      played.add(rule);
      scheduleSound(rule, recipients);
    } else candidates.push({rule, outgoing: true});
  }
  let remaining = candidates;
  const started = performance.now();
  const select = () => {
    remaining = remaining.filter(({rule, outgoing}) =>
      (!outgoing || !played.has(rule)) && (!rule.volume || canSelectCue(rule.src, rule.files)));
    if (!remaining.length) return;
    const index = remaining.length === 1 ? 0 : Math.floor(Math.random() * remaining.length);
    const [{rule, outgoing}] = remaining.splice(index, 1);
    if (outgoing) played.add(rule);
    scheduleSound(rule, recipients, () => {
      if (outgoing) played.delete(rule);
      select();
    }, performance.now() - started);
  };
  select();
}

function attackSounds(message, attack, actor, base, selectionPhase = false) {
  const outgoing = forActor("attack", actor);
  if (!outgoing.length && !library.has("attacked")) return;
  const called = calledShotFor(message);
  const targetRecords = attack.targets ?? [];
  const targets = new Map();
  const heard = new Map();
  const effects = effectsApi();
  let equipment;
  const matchEquipment = (owner, state, predicate) => {
    equipment ??= equipmentMatcher(effects);
    return equipment(owner, state, predicate);
  };
  const roll = message.significantRoll;
  const rollContext = attack.suppression ? memoize(() => ({
    hasRoll: true, roll: ["attack", "trait", attack.kind, "suppressive-fire", ...(attack.profiles ?? []).flatMap(profile => profile.flags ?? [])]
  })) : base.rollContext;
  const outgoingNeedsOutcome = outgoing.some(rule => rule.needsOutcome);
  const targetInfo = row => {
    if (row && !targets.has(row.uuid)) {
      const target = resolve(row.uuid);
      const targetFlags = target?.actor && memoize(() =>
        [...effects?.getFlags?.(target.actor, target) ?? [], ...effects?.getFlags?.(target) ?? []]);
      targets.set(row.uuid, {target, incoming: forActor("attacked", target?.actor), targetFlags});
    }
    return targets.get(row?.uuid) ?? {};
  };
  const emit = (row, shot, result, {raises, critical, flags} = {}) => {
    const {target, incoming = [], targetFlags} = targetInfo(row);
    if (!incoming.length && !outgoing.length) return;
    const context = flags ? () => ({...rollContext(), roll: flags}) : rollContext;
    const details = {...base, target: target ?? null, targetFlags, result, raises, critical, sourceActor: actor,
      band: row?.band, rollContext: context, combatRoll: true, attackKind: attack.kind, matchEquipment};
    if (outgoing.length && !heard.has(shot)) heard.set(shot, new Set());
    const played = heard.get(shot);
    const defenderEvent = incoming.length ? eventDetails({...details, actor: target.actor, actorFlags: targetFlags}) : null;
    const attackerEvent = played?.size < outgoing.length ? eventDetails({...details, actor}) : null;

    if (result === "miss") {
      playMiss(incoming, outgoing, defenderEvent, attackerEvent, played, base.recipients);
      return;
    }

    if (incoming.length) play(incoming, defenderEvent);
    if (attackerEvent) play(outgoing, attackerEvent, played);
  };

  if (attack.suppression) {
    for (const row of suppressionSoundShots(message.flags?.[COMBAT_ID]?.suppression, selectionPhase))
      emit(row, row.shot, row.result, {flags: row.flags, raises: row.outcome === "raise" ? Math.max(1, Math.floor((row.total - 4) / 4)) : 0});
    return;
  }
  const shotsFor = attackShots(message, attack);
  const records = called?.tokenUuid ? [{...targetRecords.find(row => row.uuid === called.tokenUuid),
    uuid: called.tokenUuid, tn: called.targetNumber}] : targetRecords;
  const critical = message.isCritfail ?? roll?.isCritfail;
  for (const row of records) {
    const {target, incoming} = targetInfo(row);
    if (!incoming.length && !outgoing.length) continue;
    const needsOutcome = outgoing.length + incoming.length > 1 || outgoingNeedsOutcome || incoming.some(rule => rule.needsOutcome);
    const context = needsOutcome && !called && target && effects?.traitAdjustment ? rollContext() : null;
    const adjustment = context?.traitTargetUuid === row.uuid ? 0
      : context ? effects.traitAdjustment(context, target).value - (context.traitApplied ?? 0) : 0;
    for (const shot of shotsFor(row, adjustment, row.tn, critical))
      emit(row, shot.shot, shot.hit ? "hit" : "miss", {raises: shot.raises, critical});
  }
  if (outgoing.length) {
    for (const shot of shotsFor(undefined, 0, roll?.targetNumber ?? 4, critical)) {
      if (!heard.has(shot.shot))
        emit(null, shot.shot, shot.hit ? "hit" : "miss", {raises: shot.raises, critical});
    }
  }
}

function messageSounds(message, _options, userId, selectionPhase = false) {
  if (!local(userId)) return;
  const combat = message.flags?.[COMBAT_ID];
  const saved = message.flags?.[MODULE_ID];
  const attack = combat?.attack?.kind ? combat.attack : saved?.attack;
  const attacking = attack?.kind && (library.has("attack") || library.has("attacked"));
  if (!attacking && (selectionPhase || !(library.has("action") || library.has("trait") || library.has("power")))) return;
  const source = resolve(attack?.sourceTokenUuid) || game.scenes?.get(message.speaker?.scene)?.tokens?.get(message.speaker?.token);
  const actor = message.speakerActor ?? source?.actor;
  const actionRules = !selectionPhase && forActor("action", actor);
  const traitRules = !selectionPhase && !attack?.suppression && forActor("trait", actor);
  const powerRules = !selectionPhase && saved?.power && forActor("power", actor);
  const personal = actionRules?.length || traitRules?.length || powerRules?.length;
  if (!attacking && !personal) return;
  const roll = message.significantRoll;
  if (roll?.options?.[COMBAT_ID]?.automaticTrait) return;
  if (!attack?.suppression && (roll?.options?.rollType !== "trait" || roll.rerollMode || roll.options.rerollMode)) return;
  const item = memoize(() => rollItem(message));
  const recipients = rollRecipients(message);
  if (recipients?.length === 0) return;
  const base = {source, item, recipients, rollContext: memoize(() => effectsApi()?.getRollContext?.(message))};
  if (personal) {
    const details = {...base, ...rollOutcome(message)};
    if (actionRules?.length) {
      const action = attack?.suppression ? "Suppressive Fire" : saved?.action ?? actionLabel(item(), combat?.attack?.action);
      actionSound(actor, {...details, action}, actionRules);
    }
    if (traitRules?.length) play(traitRules, eventDetails({...details, actor, names: () => saved?.traits ?? []}));
    if (powerRules?.length) play(powerRules, eventDetails({...details, actor, names: () => [saved.power]}));
  }
  if (attacking) attackSounds(message, attack, actor, base, selectionPhase);
}

function soundEffect(effect, options, userId, created = false) {
  if (!local(userId) || !effect.active || !(library.has("effect") || library.has("incapacitated"))) return;
  const actor = effect.target ?? effect.parent;
  if (actor?.documentName !== "Actor" || actor.pack || effect.parent?.pack) return;
  const before = options[detailKey]?.effects?.[effect.uuid];
  if (!created && !before) return;
  const detail = options.betterCombatSfx;
  if (created || !before.active) damageSound("effect", actor, detail, effect);
  if (effect.statuses.has(incapacitated) && (created || !before.incapacitated)
    && !(actor.appliedEffects ?? []).some(other => other !== effect && other.active && other.statuses.has(incapacitated))) {
    damageSound("incapacitated", actor, detail, effect);
  }
}

function movementSounds(token, movement, _options, user) {
  if (!local(user?.id) || !(library.has("moveStart") || library.has("moveEnd"))) return;
  const actor = token.actor;
  const current = moving.get(token);
  if (current?.finished === movement.finished) {
    current.animation = movement.animation;
    return;
  }
  if (!movement.passed.waypoints.some(point => ["x", "y", "elevation", "level"]
    .some(key => point[key] !== undefined && point[key] !== movement.origin[key]))) return;
  if (!forActor("moveStart", actor).length && !forActor("moveEnd", actor).length) return;
  const state = {finished: movement.finished, animation: movement.animation};
  moving.set(token, state);
  const start = Promise.resolve(movement.animation?.started).then(() => actorSound("moveStart", actor, {source: token}));
  void Promise.all([start, movement.finished]).then(async () => {
    await state.animation?.ended;
    actorSound("moveEnd", actor, {source: token});
  }).catch(warn).finally(() => { if (moving.get(token) === state) moving.delete(token); });
}

export function installSfxEngine(entries) {
  setSfxEngineRules(entries);
  installRollCapture(actor => ({
    personal: !!(forActor("action", actor).length || forActor("trait", actor).length || forActor("power", actor).length),
    attack: !!forActor("attack", actor).length || library.has("attacked")
  }));
  Hooks.on("createChatMessage", messageSounds);
  Hooks.on("canvasReady", canvas => warmSceneSounds(canvas.scene));
  Hooks.on("createToken", token => {
    if (token.parent === globalThis.canvas?.scene) warmSceneSounds(token.parent);
  });
  Hooks.on("updateToken", (token, changes) => {
    if (token.parent === globalThis.canvas?.scene && ("actorId" in changes || "actorLink" in changes)) warmSceneSounds(token.parent);
  });
  Hooks.on("preUpdateChatMessage", (message, changes, options, userId) => {
    if (!local(userId) || !(library.has("attack") || library.has("attacked"))
      || message.flags?.[COMBAT_ID]?.suppression?.selected !== null) return;
    const path = `flags.${COMBAT_ID}.suppression.selected`;
    const selected = changes[path] ?? foundry.utils.getProperty(changes, path);
    if (Array.isArray(selected)) (options[detailKey] ??= {}).suppression = true;
  });
  Hooks.on("updateChatMessage", (message, _changes, options, userId) => {
    if (options[detailKey]?.suppression) messageSounds(message, options, userId, true);
  });
  Hooks.on("swadeBetterCombatActionTaken", (actor, detail) => {
    if (!detail?.chatMessage) actionSound(actor, {item: detail?.item, action: detail?.action ?? (detail?.preserveAim ? "Aim" : undefined)});
  });
  Hooks.on("swadeConsumeItem", item => {
    if (item.type === "consumable") actionSound(item.actor, {item, action: "Consume"});
  });
  wrapMethod(CONFIG.Item.documentClass.prototype, "reload", async function (original, ...args) {
    const result = await original(...args);
    if (result === true) actionSound(this.actor, {item: this, action: "Reload"});
    return result;
  });
  wrapMethod(CONFIG.Macro?.documentClass?.prototype, "execute", async function (original, scope, ...args) {
    const item = scope?.item;
    const actor = item?.actor;
    if (!item || !this.canExecute || !forActor("action", actor).length || macroActions.has(item))
      return original(scope, ...args);
    const action = Object.values(item.system?.actions?.additional ?? {}).find(action => action.uuid === this.uuid);
    macroActions.set(item, {played: false, name: action?.name || this.name});
    try {
      const result = await original(scope, ...args);
      if (result !== false) actionSound(actor, {item});
      return result;
    } finally { macroActions.delete(item); }
  });
  Hooks.on("preUpdateActor", (actor, changes, options, userId) => {
    if (!local(userId) || !forActor("wound", actor).length) return;
    const value = changes[woundKey] ?? foundry.utils.getProperty(changes, woundKey);
    if (Number.isFinite(value) && value > actor.system.wounds?.value)
      ((options[detailKey] ??= {}).wounds ??= {})[actor.uuid] = actor.system.wounds.value;
  });
  Hooks.on("updateActor", (actor, _changes, options, userId) => {
    if (!local(userId)) return;
    if (actor.system.wounds?.value > options[detailKey]?.wounds?.[actor.uuid])
      damageSound("wound", actor, options.betterCombatSfx);
  });
  Hooks.on("swadeBetterCombatWoundOverflow", (actor, detail) => damageSound("wound", actor, detail));
  Hooks.on("preUpdateActiveEffect", (effect, changes, options, userId) => {
    if (!local(userId) || !(library.has("effect") || library.has("incapacitated"))) return;
    const active = effect.active;
    const hadIncapacitation = active && effect.statuses.has(incapacitated);
    if (active && (!Object.hasOwn(changes, "statuses") || hadIncapacitation)) return;
    ((options[detailKey] ??= {}).effects ??= {})[effect.uuid] = {active, incapacitated: hadIncapacitation};
  });
  Hooks.on("createActiveEffect", (effect, options, userId) => soundEffect(effect, options, userId, true));
  Hooks.on("updateActiveEffect", (effect, _changes, options, userId) => soundEffect(effect, options, userId));
  Hooks.on("moveToken", movementSounds);
  Hooks.on("combatTurnChange", (combat, previous, current) => {
    if (!library.has("turn") || !combat.started || combat.system?.awaitingNextRound || !current.combatantId
      || previous.round === current.round && previous.combatantId === current.combatantId && previous.turn === current.turn) return;
    const combatant = combat.combatants.get(current.combatantId);
    if (!combatant?.actor) return;
    const authority = game.users.activeGM ?? game.users.find(user => user.active && combatant.actor.testUserPermission(user, "OWNER"));
    if (authority?.isSelf) actorSound("turn", combatant.actor, {source: combatant.token});
  });
}
