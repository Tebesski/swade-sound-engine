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
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({}), 12000); });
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

export async function playSound(path, broadcast = false, indexedFiles, {preview = false} = {}) {
  const cues = game.modules?.get(MODULE_ID)?.api;
  if (cues?.play) return !!(await cues.play(path, {broadcast, files: indexedFiles, preview}));
  let src = path;
  if (path?.includes("*")) {
    if (!indexedFiles && game.user?.hasPermission?.("FILES_BROWSE") === false) return false;
    const files = indexedFiles ?? audioFiles(path);
    const choices = Array.isArray(files) ? files : await files;
    src = choices[Math.floor(Math.random() * choices.length)];
  }
  if (!src) return false;
  const sound = await foundry.audio.AudioHelper.play({src, channel: "interface", autoplay: true}, broadcast);
  return !sound?.failed;
}

// Only users with file browsing permission can expand wildcards. Save a shared
// snapshot so any player can immediately select and play the same library.
export async function indexAudioFiles(entries) {
  const variations = entries.flatMap(entry => entry.behaviors.flatMap(behavior => behavior.variations));
  const patterns = [...new Set(variations.map(sound => sound.src?.trim()).filter(src => src?.includes("*")))];
  const indexed = new Map();
  for (let offset = 0; offset < patterns.length; offset += 6) {
    await Promise.all(patterns.slice(offset, offset + 6).map(async pattern => {
      try {
        indexed.set(pattern, await audioFiles(pattern, {refresh: true}));
      } catch (error) {
        console.warn("swade-sound-engine | Could not index audio files", pattern, error);
      }
    }));
  }
  for (const sound of variations) {
    const files = indexed.get(sound.src?.trim());
    if (files) sound.files = files;
  }
  return entries;
}

export function warmSounds(sources) {
  const cues = game.modules?.get(MODULE_ID)?.api;
  cues?.preload?.(Array.from(sources, ([path, files]) => ({path, files})));
}
