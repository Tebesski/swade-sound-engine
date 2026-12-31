import {MODULE_ID} from "./shared.mjs";

const extensions = [".ogg", ".mp3", ".wav", ".flac", ".webm", ".m4a", ".aac", ".opus"];
const wildcards = new Map();
const maxPatterns = 128;

async function browseWildcard(pattern) {
  const picker = CONFIG.ux.FilePicker;
  const s3 = picker.matchS3URL?.(pattern)?.groups;
  const options = {wildcard: true, extensions};
  if (s3) return picker.browse("s3", s3.key, {...options, bucket: s3.bucket});
  const forge = globalThis.ForgeVTT?.ASSETS_LIBRARY_URL_PREFIX;
  if (forge && pattern.startsWith(forge)) return picker.browse("forgevtt", pattern, options);
  if (!/^(?:\/)?(?:cards|css|fonts|icons|lang|scripts|sounds|ui)\//.test(pattern))
    return picker.browse("data", pattern, options);
  const result = await picker.browse("data", pattern, options).catch(() => null);
  return result?.files?.length ? result : picker.browse("public", pattern, options);
}

export function audioFiles(pattern, {refresh = false} = {}) {
  const cached = wildcards.get(pattern);
  if (cached && (cached.expires === Infinity || (!refresh && Date.now() < cached.expires))) return cached.files ?? cached.request;
  if (!cached && wildcards.size >= maxPatterns) wildcards.delete(wildcards.keys().next().value);
  const entry = {expires: Infinity};
  wildcards.set(pattern, entry);
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Audio file listing timed out")), 12000);
  });
  entry.request = Promise.race([browseWildcard(pattern), timeout]).then(({files = []}) => {
    entry.files = files;
    entry.expires = Date.now() + (files.length ? 60000 : 5000);
    return files;
  }).catch(error => {
    if (wildcards.get(pattern) === entry) wildcards.delete(pattern);
    throw error;
  }).finally(() => clearTimeout(timer));
  return entry.request;
}

export async function playSound(path, broadcast = false, indexedFiles, {preview = false, recipients, onUnavailable, volume = 1} = {}) {
  const cues = game.modules?.get(MODULE_ID)?.api;
  if (cues?.play) return !!(await cues.play(path, {
    broadcast, files: indexedFiles, preview, recipients, onUnavailable, volume, simultaneous: true
  }));
  let src = path;
  if (path?.includes("*")) {
    const files = indexedFiles ?? (game.user?.hasPermission?.("FILES_BROWSE") === false ? [] : audioFiles(path));
    const choices = Array.isArray(files) ? files : await files;
    src = choices[Math.floor(Math.random() * choices.length)];
  }
  if (!src) { onUnavailable?.(); return false; }
  const data = {src, channel: "interface", autoplay: true, volume};
  if (recipients) {
    const remote = recipients.filter(id => id !== game.user.id);
    if (broadcast && remote.length) game.socket.emit("playAudio", data, {recipients: remote});
    if (!recipients.includes(game.user.id)) return broadcast && remote.length > 0;
  }
  const sound = await foundry.audio.AudioHelper.play(data, broadcast && !recipients);
  return !sound?.failed;
}

const variationsIn = entries => entries.flatMap(entry => entry.behaviors.flatMap(behavior => behavior.variations));
const wildcard = sound => typeof sound.src === "string" && sound.src.includes("*") ? sound.src.trim() : undefined;

export function savedAudioIndexes(entries) {
  return new Map(variationsIn(entries).filter(sound => wildcard(sound) && Array.isArray(sound.files))
    .map(sound => [wildcard(sound), sound.files]));
}

export function needsAudioIndex(entries) {
  return variationsIn(entries).some(sound => wildcard(sound) && !Array.isArray(sound.files));
}

export function applyAudioIndexes(entries, indexes, {replace = false} = {}) {
  let changed = false;
  for (const sound of variationsIn(entries)) {
    const files = indexes.get(wildcard(sound));
    if (!files || (!replace && Array.isArray(sound.files))) continue;
    if (sound.files?.length === files.length && files.every((path, i) => path === sound.files[i])) continue;
    sound.files = files;
    changed = true;
  }
  return changed;
}

// Persist listings so players with no file browsing permission can resolve wildcards.
export async function indexAudioFiles(entries, {previous = [], refresh = true, onIssue, onIndexed} = {}) {
  applyAudioIndexes(entries, savedAudioIndexes(previous));
  const existing = savedAudioIndexes(entries);
  applyAudioIndexes(entries, existing);
  const patterns = [...new Set(variationsIn(entries).map(wildcard).filter(path => path && (refresh || !existing.has(path))))];
  const indexed = new Map();
  const unmatched = [];
  const failed = [];
  for (let offset = 0; offset < patterns.length; offset += 6) {
    await Promise.all(patterns.slice(offset, offset + 6).map(async pattern => {
      try {
        const files = await audioFiles(pattern, {refresh: true});
        indexed.set(pattern, files);
        if (!files.length) unmatched.push(pattern);
      } catch (error) {
        failed.push(pattern);
        console.warn("swade-sound-engine | Could not index audio files", pattern, error);
      }
    }));
  }
  applyAudioIndexes(entries, indexed, {replace: true});
  if (indexed.size) onIndexed?.(indexed);
  if (unmatched.length || failed.length) onIssue?.({unmatched, failed});
  return entries;
}
