const extensions = [".ogg", ".mp3", ".wav", ".flac", ".webm", ".m4a", ".aac", ".opus"];
const wildcards = new Map();
const maxPatterns = 128;
const maxPreloads = 64;
let revision = 0;

async function browseWildcard(pattern) {
  const picker = CONFIG.ux.FilePicker;
  const s3 = picker.matchS3URL?.(pattern)?.groups;
  const options = {wildcard: true, extensions};
  if (s3) return picker.browse("s3", s3.key, {...options, bucket: s3.bucket});
  if (!/^(?:\/)?(?:cards|css|fonts|icons|lang|scripts|sounds|ui)\//.test(pattern))
    return picker.browse("data", pattern, options);
  const result = await picker.browse("data", pattern, options).catch(() => null);
  return result?.files?.length ? result : picker.browse("public", pattern, options);
}

function wildcardFiles(pattern) {
  const cached = wildcards.get(pattern);
  if (cached && Date.now() < cached.expires) return cached.files ?? cached.request;
  if (!cached && wildcards.size >= maxPatterns) wildcards.delete(wildcards.keys().next().value);
  const entry = {expires: Infinity};
  wildcards.set(pattern, entry);
  entry.request = browseWildcard(pattern).then(({files = []}) => {
    entry.files = files;
    if (!files.length) entry.expires = Date.now() + 5000;
    return files;
  }).catch(error => {
    if (wildcards.get(pattern) === entry) wildcards.delete(pattern);
    throw error;
  });
  return entry.request;
}

export async function playSound(path, broadcast = false, indexedFiles) {
  let src = path;
  if (path?.includes("*")) {
    if (!indexedFiles && game.user?.hasPermission?.("FILES_BROWSE") === false) return false;
    const files = indexedFiles ?? wildcardFiles(path);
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
      wildcards.delete(pattern);
      try {
        indexed.set(pattern, await wildcardFiles(pattern));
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

const idle = () => new Promise(resolve => {
  if (globalThis.requestIdleCallback) requestIdleCallback(resolve);
  else setTimeout(resolve, 0);
});

export function warmSounds(sources) {
  const current = ++revision;
  wildcards.clear();
  if (!sources.size || !game.audio) return;
  void (async () => {
    // Resolve a bounded set of wildcards and let Foundry manage decoded buffer memory.
    await idle();
    if (current !== revision) return;
    const paths = [];
    const patterns = [];
    for (const [path, indexed] of sources) {
      if (!path.includes("*")) paths.push(path);
      else if (indexed) paths.push(...indexed.slice(0, maxPreloads));
      else if (game.user?.hasPermission?.("FILES_BROWSE") !== false && patterns.length < maxPatterns) patterns.push(path);
    }
    const resolvePatterns = async () => {
      for (const pattern of patterns) {
        if (current !== revision) return;
        const files = await Promise.resolve().then(() => wildcardFiles(pattern)).catch(() => []);
        paths.push(...files.slice(0, maxPreloads));
      }
    };
    const expanded = resolvePatterns();
    if (game.audio.locked) await game.audio.unlock;
    const loaded = new Set();
    const preload = async () => {
      for (const src of paths) {
        if (current !== revision || loaded.size >= maxPreloads) return;
        if (src.includes("*") || loaded.has(src)) continue;
        loaded.add(src);
        await idle();
        if (current !== revision) return;
        try {
          await game.audio.create({src, context: game.audio.interface}).load();
        } catch (error) {
          console.debug("swade-sound-engine | Could not preload", src, error);
        }
      }
    };
    await preload();
    await expanded;
    await preload();
  })();
}
