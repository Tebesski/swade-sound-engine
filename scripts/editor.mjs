import {equipmentFlagSources, missingActorPatterns, percentage, soundFlagExamples, soundFlagSources, soundTriggers} from "./rules.mjs";
import {playSound} from "./playback.mjs";
import {MODULE_ID, report} from "./shared.mjs";
import {exportLibrary, mergeLibraries, parseLibrary} from "./library-transfer.mjs";

const escape = value => foundry.utils.escapeHTML(String(value ?? ""));
const field = (row, key) => row.querySelector(`[data-field="${key}"]`);
const read = (row, key) => field(row, key).value.trim();
const clip = path => path?.split(/[\\/]/).at(-1);
const set = {entry: ".sse-entry", behavior: ".sse-behavior", variation: ".sse-variation"};
const attackResults = {"": "Any", hit: "Hit", miss: "Missed", distracted: "Distracted (Suppressive Fire)"};
const rollResults = {"": "Any", success: "Success or raise", raise: "Raise", fail: "Failure", "critical-failure": "Critical failure"};

function select(key, choices, selected) {
  return `<select data-field="${key}">${Object.entries(choices).map(([value, label]) =>
    `<option value="${escape(value)}"${value === selected ? " selected" : ""}>${escape(label)}</option>`).join("")}</select>`;
}

function button(action, icon, label, iconOnly = false) {
  return `<button type="button" data-sse-action="${action}"${iconOnly ? ` aria-label="${label}" title="${label}"` : ""}>
    <i class="fa-solid fa-${icon}" aria-hidden="true"></i>${iconOnly ? "" : ` ${label}`}</button>`;
}

function input(key, label, value, placeholder = "") {
  return `<label><span>${label}</span><input type="text" data-field="${key}" value="${escape(value)}" placeholder="${escape(placeholder)}"></label>`;
}

function equipmentConditions(side, flags) {
  return `<details class="sse-conditions">
    <summary>${side === "source" ? "Source conditions" : "Target conditions"}</summary>
    <div class="sse-body">
      <p class="hint">${side === "source" ? "Attacker or acting actor." : "Defender or recipient."}
        All flags in a comma group must match the same item. Carried uses the SWADE Carried status.</p>
      ${Object.entries(equipmentFlagSources).filter(([, condition]) => condition.side === side).map(([key, {state}]) =>
        `<label><span>${state === "equipped" ? "Equipped" : "Carried"} items have flags</span>
          <input type="text" data-flag="${key}" value="${escape(flags?.[key])}" placeholder="weapon,material-steel"></label>`).join("")}
    </div>
  </details>`;
}

function percentageControl(key, label, value) {
  const percent = percentage(value);
  return `<fieldset class="sse-percentage" data-percentage>
    <legend>${label} (%)</legend>
    <input type="range" min="0" max="100" step="1" value="${percent}" aria-label="${label} slider">
    <input type="number" data-field="${key}" required min="0" max="100" step="1" value="${percent}" aria-label="${label} (%)">
  </fieldset>`;
}

function variationRow(sound = {}, open = false) {
  const title = sound.name || "Variation";
  return `<details class="sse-variation"${open ? " open" : ""}>
    <summary><span data-summary-name>${escape(title)}</span><span data-clip>${escape(clip(sound.src))}</span></summary>
    <div class="sse-body">
      <div class="sse-line">
        ${input("name", "Variation name", sound.name, "Optional")}
        ${button("duplicate-variation", "copy", "Duplicate variation", true)}
        ${button("remove-variation", "trash", "Remove variation", true)}
      </div>
      <div class="sse-line">
        <label><span>Sound</span><file-picker type="audio" data-field="src" value="${escape(sound.src)}"
          placeholder="assets/sfx/*.ogg"></file-picker></label>
        ${button("preview", "play", "Preview sound", true)}
      </div>
      <div class="sse-grid">
        ${percentageControl("chance", "Trigger chance", sound.chance)}
        ${percentageControl("volume", "Volume", sound.volume)}
      </div>
      <div class="sse-grid">
        <label><span>Delay (ms)</span><input type="number" min="0" step="1" data-field="delay" value="${escape(sound.delay ?? 0)}"></label>
        <label data-when="attack attacked"><span>Attack result</span>${select("attackResult", attackResults, sound.result)}</label>
        <label data-when="trait action power"><span>Roll outcome</span>${select("rollResult", rollResults, sound.result)}</label>
        <label data-when="move"><span>Play when</span>${select("phase", {start: "Movement starts", end: "Movement finishes"}, sound.phase)}</label>
        <div data-when="effect incapacitated">${input("effect", "Effect", sound.effect, "Any effect, name or status ID")}</div>
        <div data-when="action">${input("action", "Action name", sound.action, "Any action")}</div>
        <div data-when="power">${input("power", "Power name", sound.power, "Any power")}</div>
      </div>
      <label class="sse-layer" data-when="attack attacked">
        <input type="checkbox" data-field="layerOnMiss"${sound.layerOnMiss === true ? " checked" : ""}>
        <span>Layer on misses</span>
      </label>
      <div class="sse-line" data-when="trait">
        ${input("trait", "Attribute or skill", sound.trait, "Any trait")}
        ${game.modules.get("swade-better-setting")?.api?.openTraitPicker ? button("pick-trait", "list", "Choose trait", true) : ""}
      </div>
      <details class="sse-conditions">
        <summary>Better Effects conditions</summary>
        <div class="sse-body">
          <p class="hint">Roll flags describe the action. Item flags check the weapon or power used. Target flags check the defender's combined flags. Actor flags check the actor who triggers the sound.</p>
          <p class="hint">Separate AND conditions with commas and OR groups with semicolons. Use ! for NOT and * as a wildcard.</p>
          ${Object.entries(soundFlagSources).map(([key, label]) => `<label${key === "effect" ? ' data-when="effect incapacitated"' : ""}><span>${label}</span>
            <input type="text" data-flag="${key}" value="${escape(sound.flags?.[key])}"
              placeholder="${soundFlagExamples[key]}"></label>`).join("")}
        </div>
      </details>
      ${equipmentConditions("source", sound.flags)}
      ${equipmentConditions("target", sound.flags)}
    </div>
  </details>`;
}

function behaviorRow({trigger, variations = []}, open = false) {
  return `<details class="sse-behavior"${open ? " open" : ""}>
    <summary><span data-summary-behavior>${escape(soundTriggers[trigger])}</span></summary>
    <div class="sse-body">
      <div class="sse-line">
        <label><span>Behavior</span>${select("trigger", soundTriggers, trigger)}</label>
        ${button("remove-behavior", "trash", "Remove behavior", true)}
      </div>
      <p class="hint" data-miss-note hidden>On a miss, layered sounds play alongside one random result sound. Each variation must pass its trigger chance.</p>
      <div class="sse-variations">${variations.map(sound => variationRow(sound)).join("")}</div>
      ${button("add-variation", "plus", "Add variation")}
    </div>
  </details>`;
}

function entryRow(entry = {}, open = false) {
  const warningId = `sse-actors-${foundry.utils.randomID()}`;
  return `<details class="sse-entry"${open ? " open" : ""}>
    <summary><span data-summary-name>${escape(entry.name || "New entry")}</span><span data-summary-actors>${escape(entry.actors)}</span></summary>
    <div class="sse-body">
      <div class="sse-line">
        ${input("name", "Entry name", entry.name)}
        ${button("duplicate-entry", "copy", "Duplicate entry", true)}
        ${button("remove-entry", "trash", "Remove entry", true)}
      </div>
      <label><span>Actor names</span><input type="text" data-field="actors" value="${escape(entry.actors)}"
        aria-describedby="${warningId}" placeholder="Goblin-*, Ogre"></label>
      <p class="sse-warning" id="${warningId}" data-warning role="status" hidden></p>
      <div class="sse-behaviors">${(entry.behaviors ?? []).map(behavior => behaviorRow(behavior)).join("")}</div>
      ${button("add-behavior", "plus", "Add behavior")}
    </div>
  </details>`;
}

function readVariation(row, trigger) {
  const result = ["attack", "attacked"].includes(trigger) ? read(row, "attackResult")
    : ["trait", "action", "power"].includes(trigger) ? read(row, "rollResult") : "";
  return {
    name: read(row, "name"), src: read(row, "src"), delay: Number(read(row, "delay")) || 0,
    chance: percentage(read(row, "chance")), volume: percentage(read(row, "volume")),
    ...(["attack", "attacked"].includes(trigger) && field(row, "layerOnMiss").checked && {layerOnMiss: true}),
    ...(result && {result}), ...(trigger === "move" && {phase: read(row, "phase")}),
    ...(["effect", "incapacitated"].includes(trigger) && {effect: read(row, "effect")}),
    ...(["trait", "action", "power"].includes(trigger) && {[trigger]: read(row, trigger)}),
    flags: Object.fromEntries([...row.querySelectorAll("[data-flag]")]
      .map(control => [control.dataset.flag, control.value.trim()]).filter(([, value]) => value))
  };
}

function readEntry(row) {
  return {name: read(row, "name"), actors: read(row, "actors"),
    behaviors: [...row.querySelectorAll(set.behavior)].map(behavior => {
      const trigger = read(behavior, "trigger");
      return {trigger, variations: [...behavior.querySelectorAll(set.variation)].map(row => readVariation(row, trigger))};
    })};
}

function updateVariation(row, trigger, traits) {
  for (const group of row.querySelectorAll("[data-when]")) group.hidden = !group.dataset.when.split(" ").includes(trigger);
  field(row, "trait").setAttribute("list", traits);
}

function updateBehaviors(entry, traits) {
  const rows = [...entry.querySelectorAll(set.behavior)];
  const used = new Set(rows.map(row => read(row, "trigger")));
  for (const row of rows) {
    const control = field(row, "trigger");
    for (const option of control.options) option.disabled = option.value !== control.value && used.has(option.value);
    row.querySelector("[data-summary-behavior]").textContent = soundTriggers[control.value];
    row.querySelector("[data-miss-note]").hidden = !["attack", "attacked"].includes(control.value);
    for (const variation of row.querySelectorAll(set.variation)) updateVariation(variation, control.value, traits);
  }
  entry.querySelector('[data-sse-action="add-behavior"]').disabled = used.size === Object.keys(soundTriggers).length;
  return used;
}

async function actorDirectoryNames() {
  const names = new Set();
  const add = actors => { for (const actor of actors) if (actor.name) names.add(actor.name.trim().toLowerCase()); };
  add(game.actors);
  const packs = [...game.packs].filter(pack => pack.documentName === "Actor" && pack.visible);
  const failures = [];
  for (let i = 0; i < packs.length; i += 6) {
    const group = packs.slice(i, i + 6);
    const results = await Promise.allSettled(group.map(pack => pack.getIndex()));
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") add(result.value);
      else failures.push(group[index].title);
    }
  }
  return {names, failures};
}

function traitOptions() {
  const names = new Set(Object.values(CONFIG.SWADE.attributes).map(attribute => game.i18n.localize(attribute.long)));
  for (const name of game.settings.get("swade", "coreSkills").split(",")) {
    if (name.trim()) names.add(name.trim());
  }
  for (const actor of game.actors) {
    for (const item of actor.items) if (item.type === "skill") names.add(item.name);
  }
  for (const item of game.items) if (item.type === "skill") names.add(item.name);
  return [...names].sort((a, b) => a.localeCompare(b)).map(name => `<option value="${escape(name)}"></option>`).join("");
}

function bindEditor(root, traits) {
  const list = root.querySelector(".sse-entries");
  const search = root.querySelector("[data-search]");
  const empty = root.querySelector("[data-empty]");
  const status = root.querySelector("[data-directory]");
  const importFile = root.querySelector("[data-import-file]");
  const checks = new WeakMap();
  let directory;
  const validate = row => {
    if (!directory || !row.isConnected) return;
    const missing = missingActorPatterns(read(row, "actors"), directory.names);
    const warning = row.querySelector("[data-warning]");
    warning.textContent = missing.length ? `No matching world or compendium actors found for ${missing.join(", ")}.` : "";
    warning.hidden = !missing.length;
  };
  const filter = () => {
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let count = 0;
    for (const row of list.children) {
      const text = [read(row, "name"), read(row, "actors"), ...[...row.querySelectorAll("[data-summary-behavior]")]
        .map(summary => summary.textContent)].join(" ").toLowerCase();
      row.hidden = !terms.every(term => text.includes(term));
      if (!row.hidden) count++;
    }
    empty.hidden = !!count;
    empty.textContent = terms.length ? "No entries match your search." : "No entries yet.";
  };
  for (const row of list.children) updateBehaviors(row, traits);
  filter();
  void actorDirectoryNames().then(result => {
    if (!root.isConnected) return;
    directory = result;
    status.hidden = !result.failures.length;
    status.textContent = result.failures.length ? `Could not check these actor compendiums: ${result.failures.join(", ")}.` : "";
    for (const row of list.children) validate(row);
  }).catch(error => {
    if (!root.isConnected) return;
    status.textContent = "Actor names could not be checked.";
    console.warn(`${MODULE_ID} | Actor directory`, error);
  });
  search.addEventListener("input", filter);
  search.addEventListener("keydown", event => {
    if (event.key === "Enter") event.preventDefault();
  });
  const readLibrary = () => [...list.children].map(readEntry);
  importFile.addEventListener("change", async () => {
    const file = importFile.files?.[0];
    importFile.value = "";
    if (!file) return;
    try {
      const imported = parseLibrary(await file.text());
      const mode = await foundry.applications.api.DialogV2.wait({
        window: {title: "Import sound compendium"}, rejectClose: false,
        content: "<p>Merge adds new entries to this draft. Replace clears the draft and uses the imported entries. Use Save to apply the import.</p>",
        buttons: [{action: "merge", label: "Merge", default: true}, {action: "replace", label: "Replace"},
          {action: "cancel", label: "Cancel"}]
      });
      if (!root.isConnected || !["merge", "replace"].includes(mode)) return;
      const entries = mode === "merge" ? mergeLibraries(readLibrary(), imported) : imported;
      search.value = "";
      list.innerHTML = entries.map(entry => entryRow(entry)).join("");
      for (const row of list.children) {
        updateBehaviors(row, traits);
        validate(row);
      }
      filter();
    } catch (error) { report(error); }
  });
  const onEdit = ({target}) => {
    const pair = target.closest("[data-percentage]");
    if (pair && target.value !== "") {
      const counterpart = pair.querySelector(target.type === "range" ? 'input[type="number"]' : 'input[type="range"]');
      counterpart.value = target.value;
    }
    if (target.dataset.field === "name") {
      const row = target.closest(set.variation) ?? target.closest(set.entry);
      row.querySelector("[data-summary-name]").textContent = target.value.trim() || (row.matches(set.variation) ? "Variation" : "New entry");
    }
    if (target.dataset.field === "actors") {
      const row = target.closest(set.entry);
      row.querySelector("[data-summary-actors]").textContent = target.value.trim();
      clearTimeout(checks.get(row));
      checks.set(row, setTimeout(() => validate(row), 150));
    }
    const picker = target.closest('file-picker[data-field="src"]');
    if (picker) picker.closest(set.variation).querySelector("[data-clip]").textContent = clip(picker.value) ?? "";
  };
  root.addEventListener("input", onEdit);
  root.addEventListener("change", event => {
    if (event.target.matches('[data-percentage] input[type="number"]')) event.target.value = percentage(event.target.value);
    onEdit(event);
    if (event.target.dataset.field === "trigger") updateBehaviors(event.target.closest(set.entry), traits);
  });
  root.addEventListener("click", event => {
    const control = event.target.closest("[data-sse-action]");
    if (!control) return;
    const entry = control.closest(set.entry);
    const behavior = control.closest(set.behavior);
    const variation = control.closest(set.variation);
    switch (control.dataset.sseAction) {
      case "import-library": importFile.click(); break;
      case "export-library":
        foundry.utils.saveDataToFile(exportLibrary(readLibrary()), "application/json", "swade-sound-compendium.json");
        break;
      case "add-entry":
      case "duplicate-entry": {
        const data = entry ? readEntry(entry) : {};
        if (entry) data.name = `${data.name || "Entry"} (copy)`;
        else search.value = "";
        (entry ?? list).insertAdjacentHTML(entry ? "afterend" : "beforeend", entryRow(data, true));
        const row = entry?.nextElementSibling ?? list.lastElementChild;
        updateBehaviors(row, traits);
        validate(row);
        filter();
        field(row, "name").focus();
        break;
      }
      case "remove-entry": entry.remove(); filter(); break;
      case "add-behavior": {
        const used = updateBehaviors(entry, traits);
        const trigger = Object.keys(soundTriggers).find(key => !used.has(key));
        if (!trigger) break;
        const rows = entry.querySelector(".sse-behaviors");
        rows.insertAdjacentHTML("beforeend", behaviorRow({trigger, variations: [{}]}, true));
        updateBehaviors(entry, traits);
        field(rows.lastElementChild, "trigger").focus();
        break;
      }
      case "remove-behavior": behavior.remove(); updateBehaviors(entry, traits); break;
      case "add-variation":
      case "duplicate-variation": {
        const trigger = read(behavior, "trigger");
        const data = variation ? readVariation(variation, trigger) : {};
        const rows = behavior.querySelector(".sse-variations");
        (variation ?? rows).insertAdjacentHTML(variation ? "afterend" : "beforeend", variationRow(data, true));
        const row = variation?.nextElementSibling ?? rows.lastElementChild;
        updateVariation(row, trigger, traits);
        field(row, "name").focus();
        break;
      }
      case "remove-variation": variation.remove(); break;
      case "pick-trait": {
        const input = field(variation, "trait");
        void game.modules.get("swade-better-setting")?.api?.openTraitPicker?.(value => {
          if (input.isConnected) input.value = value;
        });
        break;
      }
      case "preview": {
        const path = read(variation, "src");
        if (!path) { ui.notifications.warn("Choose a sound to preview."); break; }
        const volume = percentage(read(variation, "volume")) / 100;
        void playSound(path, false, undefined, {preview: true, volume}).then(played => {
          if (!played) ui.notifications.warn("Could not play any audio from this path.");
        }).catch(report);
        break;
      }
    }
  });
}

export function registerEditor(loadEntries, saveEntries) {
  let editor;
  class SoundCompendium extends foundry.applications.api.ApplicationV2 {
    async render() {
      const entries = await loadEntries();
      if (editor?.rendered) return editor.bringToFront();
      const traits = `sse-traits-${foundry.utils.randomID()}`;
      const save = async (_event, control) => {
        try {
          await saveEntries([...control.form.querySelectorAll(set.entry)].map(readEntry), {refresh: control.dataset.action === "refresh"});
          await dialog.close({submitted: true});
        } catch (error) { report(error); }
      };
      const dialog = editor = new foundry.applications.api.DialogV2({
        classes: ["sse-editor"], window: {title: "SFX Engine compendium", resizable: true},
        position: {width: 730, top: Math.round(window.innerHeight * 0.12)},
        form: {closeOnSubmit: false},
        content: `<label class="sse-search"><span>Search entries</span><input type="search" data-search placeholder="Entry, actor, or behavior"></label>
          <p class="hint">Separate actor names with commas. Use * to match actor names or choose a random audio file.</p>
          <p class="sse-warning" data-directory role="status" hidden></p>
          <div class="sse-toolbar">
            ${button("import-library", "file-import", "Import compendium")}
            ${button("export-library", "file-export", "Export compendium")}
            <input type="file" data-import-file accept=".json,application/json" aria-label="Import compendium file" hidden>
          </div>
          <datalist id="${traits}">${traitOptions()}</datalist>
          <div class="sse-entries">${entries.map(entry => entryRow(entry)).join("")}</div>
          <p class="hint" data-empty hidden></p>
          ${button("add-entry", "plus", "Add entry")}`,
        buttons: [{action: "save", label: "Save", default: true, callback: save},
          {action: "refresh", label: "Save & refresh audio", callback: save}]
      });
      dialog.addEventListener("render", () => bindEditor(dialog.element, traits));
      return dialog.render({force: true});
    }
  }
  game.settings.registerMenu(MODULE_ID, "sfxEngine", {name: "SFX Engine compendium", label: "Manage actor sounds",
    icon: "fa-solid fa-volume-high", type: SoundCompendium, restricted: true});
}
