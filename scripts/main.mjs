import {installSfxEngine, setSfxEngineRules} from "./engine.mjs";
import {registerEditor} from "./editor.mjs";
import {applyAudioIndexes, audioFiles, indexAudioFiles, needsAudioIndex, savedAudioIndexes} from "./playback.mjs";
import {normalizeEntries} from "./rules.mjs";
import {COMBAT_ID, MODULE_ID, RULES_SETTING} from "./shared.mjs";
import {installCuePlayback, playCue, preloadCues, prepareCue} from "./cues.mjs";

const setting = namespace => game.settings.storage.get("world").getSetting(`${namespace}.${RULES_SETTING}`);

function legacyEntries() {
  const stored = setting(COMBAT_ID)?.value;
  return normalizeEntries(typeof stored === "string" ? JSON.parse(stored) : stored);
}

function readEntries() {
  const own = setting(MODULE_ID);
  return own ? normalizeEntries(own.value) : legacyEntries();
}

let migration;
let writeTail = Promise.resolve();
let saveRevision = 0;

function writeLibrary(work) {
  const next = writeTail.then(work);
  writeTail = next.catch(() => {});
  return next;
}

async function saveLibrary(entries, {refresh = false} = {}) {
  const revision = ++saveRevision;
  await writeLibrary(async () => {
    applyAudioIndexes(entries, savedAudioIndexes(readEntries()));
    await game.settings.set(MODULE_ID, RULES_SETTING, entries);
  });
  if (!refresh && !needsAudioIndex(entries)) return;
  let issues, indexes;
  void indexAudioFiles(structuredClone(entries), {
    refresh, onIssue: result => { issues = result; }, onIndexed: result => { indexes = result; }
  }).then(() => writeLibrary(async () => {
    if (revision !== saveRevision) return;
    if (indexes) {
      const current = readEntries();
      if (applyAudioIndexes(current, indexes, {replace: refresh}))
        await game.settings.set(MODULE_ID, RULES_SETTING, current);
    }
    if (issues?.unmatched.length) ui.notifications.warn(`No audio files match ${issues.unmatched.join(", ")}.`);
    if (issues?.failed.length) ui.notifications.warn(`Could not refresh audio listings for ${issues.failed.join(", ")}.`);
  })).catch(error => console.warn(`${MODULE_ID} | Could not save audio listings`, error));
}

Hooks.once("init", () => {
  game.modules.get(MODULE_ID).api = Object.freeze({play: playCue, prepare: prepareCue, preload: preloadCues, resolveFiles: audioFiles});
  game.settings.register(MODULE_ID, RULES_SETTING, {
    scope: "world", config: false, type: Array, default: [], onChange: setSfxEngineRules
  });
  registerEditor(async () => {
    await migration;
    return readEntries();
  }, saveLibrary);
});

Hooks.once("ready", () => {
  installCuePlayback();
  const entries = readEntries();
  installSfxEngine(entries);
  if (!setting(MODULE_ID) && entries.length && game.users.activeGM?.isSelf) {
    migration = saveLibrary(entries).catch(error => console.warn(`${MODULE_ID} | Could not migrate the Better Combat sound entries`, error));
  }
});
