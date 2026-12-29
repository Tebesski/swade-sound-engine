import assert from "node:assert/strict";
import {test} from "node:test";
import {installSfxEngine, suppressionSoundShots} from "../scripts/engine.mjs";
import {compileSoundRules, matchesSound, missingActorPatterns, normalizeEntries} from "../scripts/rules.mjs";
import {COMBAT_ID, MODULE_ID} from "../scripts/shared.mjs";
import {indexAudioFiles, playSound} from "../scripts/playback.mjs";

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

