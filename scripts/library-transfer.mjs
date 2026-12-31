import {normalizeEntries, percentage, soundTriggers} from "./rules.mjs";
import {MODULE_ID} from "./shared.mjs";

const fileVersion = 1;
const isRecord = value => value && typeof value === "object" && !Array.isArray(value);

function portableEntries(entries) {
  const normalized = normalizeEntries(entries);
  for (const entry of normalized) for (const behavior of entry.behaviors) {
    for (const variation of behavior.variations) delete variation.files;
  }
  return normalized;
}

export function exportLibrary(entries) {
  return JSON.stringify({format: MODULE_ID, version: fileVersion, entries: portableEntries(entries)}, null, 2);
}

function validVariation(sound) {
  if (!isRecord(sound)) return false;
  for (const key of ["name", "src", "result", "phase", "effect", "trait", "action", "power"]) {
    if (sound[key] != null && typeof sound[key] !== "string") return false;
  }
  return sound.flags == null || isRecord(sound.flags) && Object.values(sound.flags).every(flag => typeof flag === "string");
}

function validEntry(entry) {
  return isRecord(entry) && (entry.name == null || typeof entry.name === "string") && typeof entry.actors === "string"
    && Array.isArray(entry.behaviors) && entry.behaviors.every(behavior =>
      isRecord(behavior) && Object.hasOwn(soundTriggers, behavior.trigger)
      && Array.isArray(behavior.variations) && behavior.variations.every(validVariation));
}

export function parseLibrary(json) {
  const data = JSON.parse(json);
  if (data?.format !== MODULE_ID || data.version !== fileVersion
    || !Array.isArray(data.entries) || !data.entries.every(validEntry)) {
    throw new Error("Choose a valid Sound Engine compendium export.");
  }
  return portableEntries(data.entries);
}

function entrySignature(entry) {
  return JSON.stringify([entry.name, entry.actors, entry.behaviors.map(({trigger, variations}) => [trigger, variations.map(sound => [
    sound.name ?? "", sound.src ?? "", Number(sound.delay) || 0, percentage(sound.chance), percentage(sound.volume),
    sound.layerOnMiss === true, sound.phase ?? "start", sound.result ?? "", sound.effect ?? "", sound.trait ?? "",
    sound.action ?? "", sound.power ?? "", Object.entries(sound.flags ?? {}).sort(([a], [b]) => a.localeCompare(b))
  ])])]);
}

export function mergeLibraries(current, incoming) {
  const known = new Set(current.map(entrySignature));
  const merged = [...current];
  for (const entry of incoming) {
    const signature = entrySignature(entry);
    if (known.has(signature)) continue;
    known.add(signature);
    merged.push(entry);
  }
  return merged;
}
