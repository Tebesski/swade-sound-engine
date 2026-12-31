import assert from "node:assert/strict";
import {test} from "node:test";
import {installSfxEngine, setSfxEngineRules, suppressionSoundShots} from "../scripts/engine.mjs";
import {compileSoundRules, matchesSound, missingActorPatterns, normalizeEntries} from "../scripts/rules.mjs";
import {COMBAT_ID, EFFECTS_ID, MODULE_ID} from "../scripts/shared.mjs";
import {indexAudioFiles, playSound} from "../scripts/playback.mjs";
import {exportLibrary, mergeLibraries, parseLibrary} from "../scripts/library-transfer.mjs";

const sounds = triggers => triggers.map(trigger => ({trigger, src: trigger + ".ogg"}));

test("legacy rules migrate to variations and merge both movement phases without reintroducing shield filters", () => {
  const [entry] = normalizeEntries([{actors: "Goblin-*, GOBLIN-CHIEF, *chief", sounds: [
    ...sounds(["attack", "moveStart", "moveEnd"]), {trigger: "attack", src: "other.ogg", shield: "equipped"}
  ]}]);
  assert.deepEqual(entry.behaviors, [
    {trigger: "attack", variations: [{src: "attack.ogg"}, {src: "other.ogg"}]},
    {trigger: "move", variations: [{src: "moveStart.ogg", phase: "start"}, {src: "moveEnd.ogg", phase: "end"}]}
  ]);
  const names = new Set(["goblin-chief", "ogre", "a[b]"]);
  assert.deepEqual(missingActorPatterns("Goblin-*, OGRE, A[b], Troll, *Goblin*Chief*", names), ["Troll"]);
  const rules = compileSoundRules([entry]);
  assert.deepEqual(rules.forActor("attack", "Goblin-Chief").map(rule => rule.src), ["attack.ogg", "other.ogg"]);
  assert.equal(rules.forActor("attack", "Ogre").length, 0);
  assert.equal(rules.has("turn"), false);
});

test("conditions retain AND groups within OR alternatives and negate a single flag", () => {
  const rules = compileSoundRules([{actors: "Goblin*", sounds: [
    {trigger: "attacked", src: "miss.ogg", result: "miss", flags: {roll: "weapon,melee,sharp;weapon,ranged,!sharp,raise-*", actor: "orc"}}
  ]}]).forActor("attacked", "Goblin");
  const flag = (source, flag) => ({op: "flag", source, flag});
  assert.deepEqual(rules[0].predicates, [
    {source: "roll", predicate: {op: "any", children: [
      {op: "all", children: ["weapon","melee","sharp"].map(key => flag("roll", key))},
      {op: "all", children: [flag("roll","weapon"), flag("roll","ranged"),
        {op: "not", child: flag("roll","sharp")}, flag("roll","raise-*")]}
    ]}},
    {source: "actor", predicate: {op: "any", children: [{op: "all", children: [flag("actor","orc")]}]}}
  ]);
  const event = {result: "miss", testPredicate: (node, ctx) => !!ctx.roll || !!ctx.actor,
    flagContext: key => key === "actor" ? {actor: ["orc"]} : {roll: ["weapon","melee","sharp"]}};
  assert.equal(matchesSound(rules[0], event), true);
  assert.equal(matchesSound(rules[0], {...event, result: "hit"}), false);
});

test("Suppressive Fire waits for casualty selection before playing its pending results", () => {
  const results = [{uuid: "a", outcome: "miss"}, {uuid: "b", outcome: "success"},
    {uuid: "c", outcome: "raise"}, {uuid: "d", outcome: "raise"}];
  assert.deepEqual(suppressionSoundShots({selected: null, results}).map(row => row.result), ["miss", "distracted"]);
  assert.deepEqual(suppressionSoundShots({selected: ["c"], results}, true).map(row => row.result), ["hit", "distracted"]);
});

test("a sword miss randomly selects one eligible sound across Attack and Attacked", () => {
  const callbacks = new Map(), played = [];
  const swordFlags = String.raw`*longsword\*;\*sword\*;\*shortsword\*;\*scimitar\*;\*sablya\*;\*sabre\*;\*saber*`;
  const sword = {uuid: "Actor.source.Item.sword", type: "weapon", tags: ["longsword", "material-steel"],
    system: {equipStatus: 4}};
  const shield = {type: "shield", tags: ["material-steel"], system: {equipStatus: 2}};
  const spare = {type: "weapon", tags: ["material-steel"], system: {equipStatus: 1, quantity: 1}};
  const defenderSword = {type: "weapon", tags: ["material-steel"], system: {equipStatus: 5}};
  const defenderSpare = {type: "weapon", tags: ["material-steel"], system: {equipStatus: 1}};
  const attacker = {name: "Swordsman", items: [sword, spare]};
  const target = {uuid: "Scene.arena.Token.guard", actor: {name: "Guard", tags: ["armor-torso", "material-steel", "shield"],
    items: [defenderSword, defenderSpare, shield]}};
  const steelWeapon = "weapon,material-steel";
  const entries = [
    {actors: "Swordsman", sounds: [
      {trigger: "attack", src: "swoosh.ogg", result: "miss", flags: {roll: swordFlags}},
      {trigger: "attack", src: "armor.ogg", result: "miss", flags: {roll: swordFlags, target: String.raw`\*armor\*,material-steel`}},
      {trigger: "attack", src: "reserve.ogg", result: "hit", flags: {sourceCarried: steelWeapon, targetCarried: steelWeapon}}
    ]},
    {actors: "Guard", sounds: [
      {trigger: "attacked", src: "shield.ogg", flags: {actor: "shield,material-steel", roll: "weapon"}},
      {trigger: "attacked", src: "parry.ogg", result: "miss", flags: {sourceEquipped: steelWeapon, targetEquipped: steelWeapon}}
    ]}
  ];
  const testPredicate = (node, context) => {
    if (node.op === "any") return node.children.some(child => testPredicate(child, context));
    if (node.op === "all") return node.children.every(child => testPredicate(child, context));
    if (node.op === "not") return !testPredicate(node.child, context);
    // These fixture flags are slugs. Match globs and treat a literal backslash as a separator.
    const pattern = node.flag.replaceAll("\\", "-").replaceAll("*", ".*");
    return context[node.source]?.some(flag => new RegExp(`^${pattern}$`).test(flag));
  };
  const effects = {getFlags: doc => doc.tags ?? [], getRollContext: message => message.context, testPredicate};
  globalThis.game = {user: {id: "local"}, modules: new Map([[EFFECTS_ID, {api: effects}]]), scenes: new Map()};
  globalThis.CONFIG = {Item: {documentClass: class {}}, SWADE: {CONST: {EQUIP_STATE: {CARRIED: 1}}}};
  globalThis.foundry = {utils: {fromUuidSync: uuid => [target, sword].find(doc => doc.uuid === uuid)},
    audio: {AudioHelper: {play: ({src}) => played.push(src)}}};
  globalThis.Hooks = {on: (hook, callback) => callbacks.set(hook, callback)};
  installSfxEngine(entries);

  const attack = {kind: "melee", itemUuid: sword.uuid, targets: [{uuid: target.uuid, tn: 6}]};
  const message = {speakerActor: attacker, significantRoll: {total: 5, options: {rollType: "trait"}},
    flags: {[COMBAT_ID]: {attack}}, context: {hasRoll: true, roll: ["attack"], targetUuids: [target.uuid]}};
  const fire = (random, roll = message) => {
    const original = Math.random;
    Math.random = Array.isArray(random) ? () => random.shift() : () => random;
    try { callbacks.get("createChatMessage")(roll, {}, "local"); }
    finally { Math.random = original; }
    return played.splice(0);
  };
  assert.deepEqual([0, .25, .5, .75].map(random => fire(random)),
    [["shield.ogg"], ["parry.ogg"], ["swoosh.ogg"], ["armor.ogg"]]);

  const parry = entries[1].sounds[1];
  parry.chance = 25;
  setSfxEngineRules(entries);
  assert.deepEqual(fire([.24, .25]), ["parry.ogg"]);
  assert.deepEqual(fire([.25, .4]), ["swoosh.ogg"]);
  parry.chance = 0;
  setSfxEngineRules(entries);
  assert.deepEqual(fire(.4), ["swoosh.ogg"]);
  delete parry.chance;
  setSfxEngineRules(entries);

  const originalArmor = entries[0].sounds[1];
  entries[0].sounds[1] = {...originalArmor, src: "removed-*.ogg", files: []};
  setSfxEngineRules(entries);
  assert.deepEqual(fire(.99), ["swoosh.ogg"]);
  entries[0].sounds[1] = originalArmor;
  setSfxEngineRules(entries);

  // Neither a carried sword nor steel from a different equipped item can satisfy the source's equipped check.
  sword.tags = ["longsword"];
  attacker.items.push(shield);
  assert.deepEqual(fire(.4), ["swoosh.ogg"]);
  sword.tags.push("material-steel");
  defenderSword.system.equipStatus = 0;
  assert.deepEqual(fire(.4), ["swoosh.ogg"]);

  message.significantRoll.total = 6;
  assert.deepEqual(fire(0), ["shield.ogg", "reserve.ogg"]);
  defenderSpare.system.equipStatus = 3;
  assert.deepEqual(fire(0), ["shield.ogg"]);
  defenderSpare.system.equipStatus = 1;
  spare.system.quantity = 0;
  assert.deepEqual(fire(0), ["shield.ogg"]);

  // A shot without a resolved defender must not borrow the previous defender's inventory.
  message.significantRoll.total = 3;
  attack.targets = [];
  assert.deepEqual(fire(.9), ["swoosh.ogg"]);

  attack.targets = [{uuid: target.uuid, tn: 6}];
  const [swoosh] = entries[0].sounds;
  swoosh.result = "";
  swoosh.layerOnMiss = true;
  swoosh.volume = 35;
  setSfxEngineRules(entries);
  const volumes = [];
  foundry.audio.AudioHelper.play = ({src, volume}) => { played.push(src); volumes.push(volume); };
  assert.deepEqual(fire(.99), ["swoosh.ogg", "armor.ogg"]);
  assert.deepEqual(volumes.splice(0), [.35, 1]);
  message.significantRoll.total = 8;
  assert.deepEqual(fire(.99), ["shield.ogg", "swoosh.ogg"]);
  assert.deepEqual(volumes, [1, .35]);
});

test("audio conditions distinguish sources, target range, and resolved damage flags", () => {
  const callbacks = new Map(), played = [];
  const document = (uuid, name, tags = []) => ({uuid, name, tags});
  const archer = document("Actor.archer", "Archer", ["dim-light", "silver"]);
  const bow = document("Actor.archer.Item.bow", "Bow", ["bow"]);
  const first = {uuid: "Token.first", actor: document("Actor.first", "First", ["shield"])};
  const second = {uuid: "Token.second", actor: document("Actor.second", "Second", ["оглушен"])};
  second.actor.documentName = "Actor";
  second.actor.system = {wounds: {value: 0}};
  const entries = [
    {actors: "Archer", sounds: [
      {trigger: "attack", src: "wrong-silver.ogg", flags: {roll: "silver"}},
      {trigger: "attack", src: "bow.ogg", flags: {attacker: "dim-light", item: "bow", roll: "attack"}},
      {trigger: "action", src: "reload.ogg", flags: {item: "bow"}},
      {trigger: "action", src: "missing-item.ogg", flags: {item: "!bow"}},
      {trigger: "action", src: "invalid.ogg", flags: {item: "bow,!"}}
    ]},
    {actors: "First", sounds: [{trigger: "attacked", src: "shield-hit.ogg", flags: {target: "shield", roll: "short-range,success"}}]},
    {actors: "Second", sounds: [
      {trigger: "attacked", src: "long-shot.ogg", flags: {actor: "оглуш*", roll: "long-range,fail"}},
      {trigger: "attacked", src: "wrong-range.ogg", flags: {roll: "short-range"}},
      {trigger: "wound", src: "fire-wound.ogg", flags: {item: "bow", roll: "damage-fire", target: "vulnerable"}},
      {trigger: "effect", src: "stunned.ogg", flags: {effect: "stunned", roll: "damage-fire"}},
      {trigger: "effect", src: "wrong-roll-stunned.ogg", flags: {roll: "stunned"}}
    ]}
  ];
  const match = (node, context) => {
    if (node.op === "any") return node.children.some(child => match(child, context));
    if (node.op === "all") return node.children.every(child => match(child, context));
    if (node.op === "not") return !match(node.child, context);
    const prefix = node.flag.endsWith("*");
    return context[node.source]?.some(flag => prefix ? flag.startsWith(node.flag.slice(0, -1)) : flag === node.flag);
  };
  const effects = {getFlags: doc => doc.tags ?? [], getRollContext: message => message.context, testPredicate: match};
  globalThis.game = {user: {id: "local"}, modules: new Map([["swade-better-effects", {api: effects}]]),
    scenes: new Map(), messages: new Map(), users: {}};
  globalThis.CONFIG = {Item: {documentClass: class {}}};
  globalThis.foundry = {utils: {fromUuidSync: uuid => [first, second, bow].find(doc => doc.uuid === uuid)},
    audio: {AudioHelper: {play: ({src}) => played.push(src)}}};
  globalThis.Hooks = {on: (hook, callback) => callbacks.set(hook, callback)};
  installSfxEngine(entries);

  const message = {id: "attack", speakerActor: archer, significantRoll: {total: 6, options: {rollType: "trait"}},
    context: {hasRoll: true, actorUuid: archer.uuid, itemUuid: bow.uuid, attacker: archer.tags, item: bow.tags,
      roll: ["attack", "short-range"], attackRanges: [{uuid: first.uuid, flag: "short-range"}, {uuid: second.uuid, flag: "long-range"}]},
    flags: {[COMBAT_ID]: {attack: {kind: "ranged", targets: [{uuid: first.uuid, tn: 4}, {uuid: second.uuid, tn: 8}]}}}};
  game.messages.set(message.id, message);
  callbacks.get("createChatMessage")(message, {}, "local");
  assert.deepEqual(played.splice(0), ["reload.ogg", "shield-hit.ogg", "bow.ogg", "long-shot.ogg"]);
  callbacks.get("swadeBetterCombatActionTaken")(archer, {action: "Reload", item: bow});
  callbacks.get("swadeBetterCombatActionTaken")(archer, {action: "Aim"});
  assert.deepEqual(played.splice(0), ["reload.ogg"]);

  const update = {"system.wounds.value": 1}, operation = {betterCombatSfx: {messageId: message.id, targetUuid: second.uuid,
    rollFlags: ["damage-fire", "damage"], targetFlags: ["vulnerable"]}};
  callbacks.get("preUpdateActor")(second.actor, update, operation, "local");
  second.actor.system.wounds.value = 1;
  callbacks.get("updateActor")(second.actor, update, operation, "local");
  callbacks.get("createActiveEffect")({parent: second.actor, name: "Stun", active: true,
    statuses: new Set(["stunned"])}, operation, "local");
  assert.deepEqual(played, ["fire-wound.ogg", "stunned.ogg"]);
});

test("commit hooks play concurrent Wound, Action, Trait, Power, effect and movement sounds only on the initiating client", async () => {
  const callbacks = new Map();
  const played = [];
  const shooter = {name: "Gunner"};
  const actor = {uuid: "Actor.defender", name: "Goblin-Chief", documentName: "Actor",
    system: {wounds: {value: 0}}, appliedEffects: []};
  const target = {actor, uuid: "defender"};
  const getProperty = (source, path) => source[path] ?? path.split(".").reduce((obj, key) => obj?.[key], source);
  const entries = [{actors: "Goblin-*", sounds: [...sounds(["wound", "effect", "incapacitated", "attacked", "moveStart", "moveEnd", "turn"]),
    {trigger:"wound", src:"second-wound.ogg"}, {trigger:"wound", src:"delayed.ogg", delay:20}]},
  {actors: "Gunner", sounds: [...sounds(["attack", "action"]),
    {trigger:"action", src:"named.ogg", action:"Fire"}, {trigger:"trait", src:"shooting.ogg", trait:"Shooting"},
    {trigger:"power", src:"bolt.ogg", power:"Bolt"}]}];
  globalThis.game = {user: {id: "local"}, modules: new Map(), scenes: new Map(), messages: new Map(),
    users: {activeGM: {isSelf: true}}};
  globalThis.CONFIG = {Item: {documentClass: class {}}};
  globalThis.foundry = {utils: {getProperty, fromUuidSync: uuid => uuid === target.uuid ? target : undefined},
    audio: {AudioHelper: {play: ({src, autoplay}, broadcast) => {
      assert.equal(autoplay, true);
      played.push([src, broadcast]);
    }}}};
  globalThis.Hooks = {on: (hook, callback) => callbacks.set(hook, callback)};
  const fire = (hook, ...args) => callbacks.get(hook)(...args);
  installSfxEngine(entries);

  const attack = {kind:"ranged", targets:[{uuid:target.uuid, tn:4}]};
  const message = {speakerActor:shooter, significantRoll:{total:6, options:{rollType:"trait"}},
    flags:{[COMBAT_ID]:{attack}, [MODULE_ID]:{action:"Fire", traits:["Shooting"], power:"Bolt"}}};
  fire("createChatMessage", message, {}, "another-client");
  fire("createChatMessage", message, {}, "local");
  assert.deepEqual(played.map(([src]) => src), ["action.ogg", "named.ogg", "shooting.ogg", "bolt.ogg", "attacked.ogg", "attack.ogg"]);
  assert.ok(played.every(([, global]) => global));

  played.length = 0;
  const update = {"system.wounds.value": 1}, operation = {};
  fire("preUpdateActor", actor, update, operation, "local");
  assert.equal(played.length, 0);
  actor.system.wounds.value = 1;
  fire("updateActor", actor, update, operation, "another-client");
  fire("updateActor", actor, update, operation, "local");
  assert.deepEqual(played.map(([src]) => src), ["wound.ogg", "second-wound.ogg"]);
  const effect = {uuid: "effect", parent: actor, active: true, statuses: new Set(["incapacitated"])};
  fire("createActiveEffect", effect, {}, "local");
  fire("updateActiveEffect", effect, {img: "different"}, {}, "local");
  fire("combatTurnChange", {started: true, combatants: new Map([["goblin", {actor}]])},
    {combatantId: "gunner", round: 1}, {combatantId: "goblin", round: 1});
  const finished = Promise.withResolvers();
  const animation = Promise.withResolvers();
  const move = {finished: finished.promise, origin: {x: 0}, passed: {waypoints: [{x: 1}]}, animation: {ended: animation.promise}};
  fire("moveToken", target, move, {}, {id: "local"});
  fire("moveToken", target, {...move, passed: {waypoints: [{x: 2}]}}, {}, {id: "local"});
  await Promise.resolve();
  finished.resolve();
  await Promise.resolve();
  assert.deepEqual(played.map(([src]) => src), ["wound.ogg", "second-wound.ogg", "effect.ogg", "incapacitated.ogg", "turn.ogg", "moveStart.ogg"]);
  animation.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(played.at(-1), ["moveEnd.ogg", true]);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(played.at(-1), ["delayed.ogg", true]);
});

test("wildcard preview shares an in-flight lookup and indexed wildcards work for players without file browsing", async () => {
  let browses = 0;
  const played = [];
  globalThis.game = {user:{hasPermission: () => true}};
  globalThis.CONFIG = {ux: {FilePicker: {browse: async () => { browses++; return {files: ["test-one.ogg", "test-two.ogg"]}; }}}};
  globalThis.foundry = {audio: {AudioHelper: {play: (data, broadcast) => { played.push([data.src, broadcast]); }}}};
  await Promise.all([playSound("test-*.ogg"), playSound("test-*.ogg", true)]);
  assert.equal(browses, 1);
  const entries = normalizeEntries([{actors:"*", sounds:[{trigger:"wound",src:"test-*.ogg"}]}]);
  const [entry] = await indexAudioFiles(entries);
  assert.equal(browses, 2);
  game.user.hasPermission = () => false;
  const {src, files} = compileSoundRules([entry]).forActor("wound", "QA")[0];
  await playSound(src, true, files);
  assert.equal(browses, 2);
  assert.deepEqual(played.map(([, global]) => global), [false, true, true]);
  assert.ok(played.every(([path]) => /^test-(?:one|two)\.ogg$/.test(path)));
});

test("saving reports empty wildcard listings and retains the previous index if a browse fails", async t => {
  t.mock.method(console, "warn", () => {});
  globalThis.CONFIG = {ux: {FilePicker: {async browse(_source, path) {
    if (path === "offline-*.ogg") throw new Error("File host is offline");
    return {files: []};
  }}}};
  const entries = normalizeEntries([{actors: "*", sounds: [
    {trigger: "wound", src: "offline-*.ogg"}, {trigger: "wound", src: "empty-*.ogg"}
  ]}]);
  const previous = normalizeEntries([{actors: "*", sounds: [
    {trigger: "wound", src: "offline-*.ogg", files: ["offline-last.ogg"]},
    {trigger: "wound", src: "empty-*.ogg", files: ["empty-deleted.ogg"]}
  ]}]);
  let issues;
  await indexAudioFiles(entries, {previous, onIssue: result => { issues = result; }});
  assert.deepEqual(entries[0].behaviors[0].variations.map(rule => rule.files), [["offline-last.ogg"], []]);
  assert.deepEqual(issues, {unmatched: ["empty-*.ogg"], failed: ["offline-*.ogg"]});
});

test("ordinary indexing reuses saved wildcard paths when sound options change", async () => {
  let browses = 0;
  globalThis.CONFIG = {ux: {FilePicker: {async browse(_source, path) {
    browses++;
    assert.equal(path, "added-*.ogg");
    return {files: ["added-one.ogg"]};
  }}}};
  const previous = normalizeEntries([{actors: "*", sounds: [
    {trigger: "wound", src: "saved-*.ogg", files: ["saved-one.ogg"]}
  ]}]);
  const entries = normalizeEntries([{actors: "*", sounds: [
    {trigger: "wound", src: "saved-*.ogg", volume: 50}, {trigger: "wound", src: "added-*.ogg"}
  ]}]);
  await indexAudioFiles(entries, {previous, refresh: false});
  assert.equal(browses, 1);
  assert.deepEqual(entries[0].behaviors[0].variations.map(sound => sound.files), [["saved-one.ogg"], ["added-one.ogg"]]);
});

test("whole-library export preserves rules and merge skips identical entries", () => {
  const current = normalizeEntries([{name: "Swords", actors: "*", sounds: [
    {trigger: "attack", src: "blade-*.ogg", layerOnMiss: true, chance: 50, volume: 40,
      flags: {roll: "*longsword*"}, files: ["blade-a.ogg"]}
  ]}]);
  const imported = parseLibrary(exportLibrary(current));
  const sound = imported[0].behaviors[0].variations[0];
  assert.equal(sound.files, undefined);
  assert.equal(sound.volume, 40);
  assert.equal(sound.layerOnMiss, true);
  assert.deepEqual(mergeLibraries(current, imported), current);
  sound.volume = 60;
  assert.deepEqual(mergeLibraries(current, imported), [...current, ...imported]);
  assert.throws(() => parseLibrary('{"format":"swade-sound-engine","version":1,"entries":[null]}'));
});

