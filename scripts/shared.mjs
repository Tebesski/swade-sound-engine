export const MODULE_ID = "swade-sound-engine";
export const COMBAT_ID = "swade-better-combat";
export const EFFECTS_ID = "swade-better-effects";
export const RULES_SETTING = "sfxEngineRules";

export function wrapMethod(object, name, wrapper) {
  const original = object?.[name];
  if (typeof original !== "function") return;
  object[name] = function (...args) {
    return wrapper.call(this, original.bind(this), ...args);
  };
}

export function report(error) {
  ui.notifications.error(error.message, {console: true});
}
