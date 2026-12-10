import {COMBAT_ID, MODULE_ID, wrapMethod} from "./shared.mjs";

const calledShots = "swade-better-called-shots";
const effectsId = "swade-better-effects";
export const resolve = uuid => uuid && foundry.utils.fromUuidSync(uuid);
export const effectsApi = () => game.modules.get(effectsId)?.api;
const attrLabel = key => CONFIG.SWADE?.attributes[key]?.long;

export function attackShots(message, attack) {
  const evaluate = game.modules.get(COMBAT_ID)?.api?.attackRollShots;
  if (evaluate && message.flags?.[COMBAT_ID]?.attack?.kind) return evaluate(message, attack);
  const roll = message.significantRoll;
  if (!Number.isFinite(roll?.total)) return () => [];
  const pool = roll.terms?.[0];
  const bonus = pool?.rolls ? (roll.total - pool.total) : 0;
  const kept = pool?.rolls?.flatMap(({total}, shot) => {
    const result = pool.results[shot];
    return result?.active && !result.discarded ? [{total, shot}] : [];
  }) ?? [{total: roll.total, shot: 0}];
  return (_target, adjustment, tn = 4, critical) => kept.map(({total, shot}) => {
    const margin = total + bonus + adjustment - tn;
    return {shot, hit: !critical && margin >= 0, raises: critical ? 0 : Math.max(0, Math.floor(margin / 4))};
  });
}

export function calledShotFor(message) {
  const shot = message.flags?.[calledShots]?.shot;
  if (message.flags?.[COMBAT_ID]?.attack?.bystandersApplied && !shot) return;
  return shot ?? message.significantRoll?.options?.[calledShots];
}

export function rollItem(message) {
  const combat = message.flags?.[COMBAT_ID];
  const saved = message.flags?.[MODULE_ID];
  return resolve(saved?.itemUuid ?? combat?.attack?.itemUuid ?? combat?.damage?.itemUuid)
    ?? game.modules.get(COMBAT_ID)?.api?.attackSource?.(message);
}

export const actionLabel = (item, key) => item?.system?.actions?.additional?.[key]?.name;

function nativeAttack(actor, item, skill, options) {
  if (options.sbsResistance || options.sbeRequest || options.sbeOpposition || options.sbeResponse
    || options.effectFlags?.some(flag => flag === "support" || flag === "test")) return;
  const targets = [...game.user.targets].map(target => target.document).filter(token => token.actor);
  const fighting = skill?.system?.swid === "fighting" || skill?.name === game.i18n.localize("SWADE.Skills.Fighting");
  if (item?.type !== "weapon" && (item || !fighting || !targets.length)) return;
  const melee = !item || item.system.isMelee && (!item.system.isRanged || fighting);
  return {kind: melee ? "melee" : "ranged", targets: targets.map(token => ({
    uuid: token.uuid, tn: melee ? Number(token.actor.system.stats?.parry?.value ?? 4) : 4
  }))};
}

export function installRollCapture(needs) {
  const rolls = new WeakMap();
  const capture = (actor, trait, roll, options) => {
    if (!roll.terms[0] || options?.suppressChat) return;
    const {personal, attack} = needs(actor);
    if (!personal && !attack) return;
    const item = options?.item;
    const flavor = options?.flavour;
    const actions = item?.system?.actions?.additional ?? {};
    const action = options?.sbsTargetingAction ?? options?.action
      ?? (flavor && Object.keys(actions).find(key => actions[key].name === flavor));
    const attribute = typeof trait === "string";
    const label = attribute && attrLabel(trait);
    const traits = attribute ? [trait, label && game.i18n.localize(label)] : [trait?.name, trait?.system?.swid];
    const resistance = options?.sbsResistance || actions[action]?.type === "resist";
    const power = item?.type === "power" && !resistance;
    rolls.set(roll.terms[0], {
      traits: traits.filter(Boolean), action: actionLabel(item, action) || flavor || item?.name || traits[0] || "",
      itemUuid: item?.uuid, power: power ? item.name : undefined,
      attack: attack && !resistance ? nativeAttack(actor, item, attribute ? null : trait, options ?? {}) : undefined
    });
  };
  Hooks.on("swadePreRollAttribute", (actor, attribute, roll, _mods, options) => capture(actor, attribute, roll, options));
  Hooks.on("swadePreRollSkill", (actor, skill, roll, _mods, options) => capture(actor, skill, roll, options));
  wrapMethod(CONFIG.Dice?.TraitRoll?.prototype, "toMessage", function (original, data = {}, options) {
    const detail = rolls.get(this.terms[0]);
    if (!detail || this.rerollMode || this.options?.rerollMode) return original(data, options);
    return original({...data, flags: {...data.flags, [MODULE_ID]: detail}}, options);
  });
}

export function rollOutcome(message) {
  const roll = message.significantRoll;
  const total = roll?.total;
  if (!Number.isFinite(total)) return {};
  const context = message.flags?.[effectsId]?.context ?? roll.options?.[effectsId] ?? roll.terms?.[0]?.options?.[effectsId];
  const critical = message.isCritfail ?? roll.isCritfail;
  const tn = context?.opposition?.targetNumber ?? context?.response?.targetNumber ?? context?.request?.targetNumber
    ?? roll.targetNumber ?? roll.options?.targetNumber ?? 4;
  const adjustment = Number(message.flags?.["swade-tools"]?.gmmod) || 0;
  const margin = total + adjustment - tn;
  const raises = critical ? 0 : Math.max(0, Math.floor(margin / 4));
  return {result: critical ? "critical-failure" : margin < 0 ? "fail" : raises ? "raise" : "success",
    critical, raises, combatRoll: true};
}
