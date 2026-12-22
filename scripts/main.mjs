import {installSfxEngine, setSfxEngineRules} from "./engine.mjs";
import {registerEditor} from "./editor.mjs";
import {audioFiles, indexAudioFiles} from "./playback.mjs";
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
Hooks.once("init", () => {
  game.modules.get(MODULE_ID).api = Object.freeze({play: playCue, prepare: prepareCue, preload: preloadCues, resolveFiles: audioFiles});
  game.settings.register(MODULE_ID, RULES_SETTING, {
    scope: "world", config: false, type: Array, default: [], onChange: setSfxEngineRules
  });
  registerEditor(async () => {
    await migration;
    return readEntries();
  }, async entries => game.settings.set(MODULE_ID, RULES_SETTING, await indexAudioFiles(entries)));
});

Hooks.once("ready", () => {
  installCuePlayback();
  const entries = readEntries();
  installSfxEngine(entries);
  if (!setting(MODULE_ID) && entries.length && game.users.activeGM?.isSelf) {
    migration = indexAudioFiles(entries).then(prepared => {
      if (!setting(MODULE_ID)) return game.settings.set(MODULE_ID, RULES_SETTING, prepared);
    }).catch(error => console.warn(`${MODULE_ID} | Could not migrate the Better Combat sound entries`, error));
  }
});
