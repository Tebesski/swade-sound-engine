export const soundTriggers = Object.freeze({
  wound: "Wound taken",
  attacked: "Attacked",
  effect: "Effect received",
  incapacitated: "Incapacitated",
  attack: "Attack",
  action: "Action",
  move: "Actor moves",
  trait: "Trait Roll",
  power: "Power",
  turn: "Turn begins"
});

export const soundFlagSources = Object.freeze({
  roll: "Roll flags",
  opposed: "Opposed roll flags",
  actor: "Actor flags",
  attacker: "Attacker flags",
  target: "Target flags",
  effect: "Received effect flags",
  item: "Item flags"
});

export const equipmentFlagSources = Object.freeze({
  sourceEquipped: {side: "source", state: "equipped"},
  sourceCarried: {side: "source", state: "carried"},
  targetEquipped: {side: "target", state: "equipped"},
  targetCarried: {side: "target", state: "carried"}
});

export const soundFlagExamples = Object.freeze({
  roll: "weapon,melee,sharp;weapon,ranged,!sharp,raise-*",
  opposed: "grapple",
  actor: "wounded-*",
  attacker: "dim-light",
  target: "shield",
  effect: "stunned",
  item: "silver"
});

const cleanName = value => String(value ?? "").trim().toLowerCase();
const noRules = Object.freeze([]);
const variationFields = ["name", "src", "delay", "chance", "volume", "layerOnMiss", "phase", "result", "effect", "trait", "action", "power", "flags", "files"];

export function percentage(value) {
  const number = value == null || value === "" ? 100 : Number(value);
  return Number.isFinite(number) ? Math.min(100, Math.max(0, Math.round(number))) : 100;
}

export function normalizeEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter(Boolean).map(entry => {
    const behaviors = new Map();
    const add = (key, variation) => {
      const trigger = key === "moveStart" || key === "moveEnd" ? "move" : key;
      if (!Object.hasOwn(soundTriggers, trigger)) return;
      if (!behaviors.has(trigger)) behaviors.set(trigger, {trigger, variations: []});
      if (!variation) return;
      const sound = Object.fromEntries(variationFields.filter(field => Object.hasOwn(variation, field))
        .map(field => [field, variation[field]]));
      if (key === "moveStart") sound.phase = "start";
      if (key === "moveEnd") sound.phase = "end";
      behaviors.get(trigger).variations.push(sound);
    };
    if (Array.isArray(entry.behaviors)) {
      // The editor may contain multiple groups of the same behavior before saving.
      for (const behavior of entry.behaviors) {
        add(behavior.trigger);
        for (const variation of behavior.variations ?? []) add(behavior.trigger, variation);
      }
    } else {
      for (const sound of entry.sounds ?? []) add(sound.trigger, sound);
    }
    return {name: entry.name ?? "", actors: entry.actors ?? "", behaviors: [...behaviors.values()]};
  });
}

export function actorPatterns(value) {
  return [...new Set(String(value ?? "").split(",").map(name => name.trim()).filter(Boolean))];
}

function glob(pattern) {
  const [prefix, ...parts] = cleanName(pattern).split(/\*+/);
  if (!parts.length) return name => name === prefix;
  const suffix = parts.pop();
  return name => {
    const limit = name.length - suffix.length;
    if (prefix.length > limit || !name.startsWith(prefix) || !name.endsWith(suffix)) return false;
    let index = prefix.length;
    for (const part of parts) {
      const start = name.indexOf(part, index);
      if (start === -1 || start + part.length > limit) return false;
      index = start + part.length;
    }
    return true;
  };
}

export function missingActorPatterns(value, names) {
  return actorPatterns(value).filter(pattern => {
    const normalized = cleanName(pattern);
    if (!normalized.includes("*")) return !names.has(normalized);
    const matches = glob(normalized);
    for (const name of names) if (matches(name)) return false;
    return true;
  });
}

function flagPredicate(source, expression) {
  if (!String(expression ?? "").trim()) return null;
  const alternatives = String(expression ?? "").split(";").map(group => group.split(",").flatMap(raw => {
    const flag = raw.trim();
    if (!flag) return [];
    const negate = flag.startsWith("!");
    const value = (negate ? flag.slice(1).trim() : flag).replaceAll("\\*", "*");
    if (!/[\p{L}\p{N}*]/u.test(value.normalize("NFKD"))) return [null];
    const node = {op: "flag", source, flag: value};
    return [negate ? {op: "not", child: node} : node];
  })).filter(group => group.length);
  if (!alternatives.length || alternatives.some(group => group.includes(null))) return {op: "any", children: []};
  return {op: "any", children: alternatives.map(children => ({op: "all", children}))};
}

export function compileSoundRules(entries) {
  const byTrigger = new Map();
  for (const entry of normalizeEntries(entries)) {
    const patterns = [...new Set(actorPatterns(entry.actors).map(cleanName))];
    if (!patterns.length) continue;
    const exact = patterns.filter(pattern => !pattern.includes("*"));
    const wildcards = patterns.filter(pattern => pattern.includes("*")).map(glob);
    for (const {trigger, variations} of entry.behaviors) for (const sound of variations) {
      const src = String(sound.src ?? "").trim();
      const chance = percentage(sound.chance);
      if (!src || chance === 0) continue;
      const files = src.includes("*") && Array.isArray(sound.files) ? sound.files : undefined;
      const delay = Math.min(2_147_483_647, Math.max(0, Math.trunc(Number(sound.delay) || 0)));
      const predicates = Object.entries(sound.flags ?? {}).flatMap(([source, expression]) => {
        const equipment = Object.hasOwn(equipmentFlagSources, source) ? equipmentFlagSources[source] : undefined;
        if (!equipment && !Object.hasOwn(soundFlagSources, source)) return [];
        if (source === "effect" && !["effect", "incapacitated"].includes(trigger)) return [];
        // Evaluate effects and individual items using Better Effects' non-roll predicate source.
        const predicate = flagPredicate(equipment || source === "effect" ? "actor" : source, expression);
        return predicate ? [{source, predicate, ...(equipment && {equipment})}] : [];
      });
      const selectorKey = trigger === "incapacitated" ? "effect" : trigger;
      const selector = cleanName(sound[selectorKey]);
      const rule = {src, files, delay, chance, volume: percentage(sound.volume) / 100,
        layerOnMiss: sound.layerOnMiss === true, predicates, result: sound.result || "",
        needsOutcome: !!sound.result || predicates.some(({source}) => source === "roll"),
        match: selector ? glob(selector) : null};
      const event = trigger === "move" ? (sound.phase === "end" ? "moveEnd" : "moveStart") : trigger;
      let index = byTrigger.get(event);
      if (!index) {
        index = {exact: new Map(), wildcard: [], cache: new Map()};
        byTrigger.set(event, index);
      }
      if (wildcards.length) index.wildcard.push({rule, wildcards});
      for (const name of exact) {
        let rules = index.exact.get(name);
        if (!rules) index.exact.set(name, rules = []);
        rules.push(rule);
      }
    }
  }

  const library = {
    has: trigger => byTrigger.has(trigger),
    forActor(trigger, name) {
      const index = byTrigger.get(trigger);
      if (!index || !name) return noRules;
      const key = cleanName(name);
      const exact = index.exact.get(key) ?? noRules;
      if (!index.wildcard.length) return exact;
      if (index.cache.has(key)) return index.cache.get(key);
      const matches = new Set(exact);
      for (const {rule, wildcards} of index.wildcard) {
        if (wildcards.some(match => match(key))) matches.add(rule);
      }
      if (index.cache.size >= 256) index.cache.delete(index.cache.keys().next().value);
      const rules = [...matches];
      index.cache.set(key, rules);
      return rules;
    },
    sourcesForActors(names) {
      const sources = new Map();
      const triggers = ["wound", "attack", "attacked", "effect", "incapacitated", "action", "trait", "power", "moveStart", "moveEnd", "turn"];
      for (const trigger of triggers) for (const name of names) {
        for (const {src, files, volume} of library.forActor(trigger, name)) {
          if (!volume) continue;
          if (!sources.has(src) || files?.length) sources.set(src, files);
        }
      }
      return sources;
    }
  };
  return library;
}

export function matchesSound(rule, event) {
  if (rule.result && rule.result !== event.result && !(rule.result === "success" && event.result === "raise")) return false;
  if (rule.match && !event.names?.().some(name => name && rule.match(cleanName(name)))) return false;
  return rule.predicates.every(({source, predicate, equipment}) => {
    if (equipment) return event.testEquipment?.(equipment, predicate);
    const context = event.flagContext(source);
    return context && event.testPredicate?.(predicate, context);
  });
}
