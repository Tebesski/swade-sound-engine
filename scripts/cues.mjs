import {audioFiles} from "./playback.mjs";
import {MODULE_ID} from "./shared.mjs";

const channel = `module.${MODULE_ID}`;
const oneShotLifetime = 1200;
const loadTimeout = 12000;
const coldCueSpacing = 40;
const preloadBytes = 2 * 1024 * 1024;
const maxPreloadFileBytes = 256 * 1024;
const failedFiles = new Map();
const downloads = new Map();
const latestCue = new Map();
const recentPackets = new Map();
const warmQueue = new Map();
const warming = new Set();
let warmingCount = 0;
let preloadScheduled = false;
let preloadScene;
let preloadBudget = {remaining: preloadBytes, active: true};

const serverTime = () => game.time?.serverTime ?? Date.now();
const choose = files => files[Math.floor(Math.random() * files.length)];
const warn = (src, error) => console.warn(`${MODULE_ID} | Audio could not play`, src, error);
const soundPath = value => typeof value === "string" ? value.trim() : "";
const validFile = src => typeof src === "string" && src === src.trim() && !!src
  && !src.includes("*") && !/^(?!https?:)[a-z][a-z\d+.-]*:/i.test(src);
const canBrowse = () => game.user?.hasPermission?.("FILES_BROWSE") ?? game.user?.can?.("FILES_BROWSE") ?? true;
const available = src => validFile(src) && !(failedFiles.get(src) > performance.now());

async function untilAbort(promise, signal) {
  if (!signal) return promise;
  let cancel;
  try {
    return await Promise.race([promise, new Promise(resolve => {
      cancel = () => resolve(undefined);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, {once: true});
    })]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function readFiles(path, indexed) {
  if (!path.includes("*")) return [path];
  if (Array.isArray(indexed)) return indexed;
  return canBrowse() ? audioFiles(path) : [];
}

export function canSelectCue(path, files) {
  if (!path.includes("*")) return available(path);
  return Array.isArray(files) ? files.some(available) : canBrowse();
}

export function clearMissingCues() {
  for (const [src, until] of failedFiles) if (until === Infinity) failedFiles.delete(src);
}

function takePreloadBytes(request, count) {
  const budget = request.budget;
  if (!budget) return true;
  if (!budget.active) return false;
  request.bytes += count;
  const fits = count <= budget.remaining && request.bytes <= maxPreloadFileBytes;
  budget.remaining = Math.max(0, budget.remaining - count);
  return fits;
}

async function readAudio(response, request) {
  if (!request.budget) return response.arrayBuffer();
  const length = Number(response.headers?.get("content-length"));
  if (!request.budget.active || length > Math.min(request.budget.remaining, maxPreloadFileBytes)) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  if (!response.body) {
    const data = await response.arrayBuffer();
    return takePreloadBytes(request, data.byteLength) ? data : undefined;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!takePreloadBytes(request, value.byteLength)) {
        void reader.cancel().catch(() => {});
        return;
      }
      chunks.push(value);
      bytes += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data.buffer;
}

function loadAudio(src, budget) {
  const audio = game.audio;
  if (audio.buffers.has(src) || !available(src)) return;
  failedFiles.delete(src);
  const pending = downloads.get(src);
  if (pending) {
    if (!budget) pending.budget = undefined;
    return pending;
  }
  const request = {nextStart: 0, budget, bytes: 0};
  let missing = false;
  request.ready = (async () => {
    // Fill Foundry's decoded cache with one request, skipping the separate media metadata load.
    const response = await fetch(src, {signal: AbortSignal.timeout(loadTimeout)});
    if (!response.ok) {
      missing = response.status === 404 || response.status === 410;
      throw new Error(`HTTP ${response.status}`);
    }
    const data = await readAudio(response, request);
    if (!data) return;
    if (audio.locked) await audio.unlock;
    if (request.budget && !request.budget.active) return;
    audio.buffers.setBuffer(src, await audio.interface.decodeAudioData(data));
  })().catch(error => {
    if (failedFiles.size >= 128) failedFiles.delete(failedFiles.keys().next().value);
    failedFiles.set(src, missing ? Infinity : performance.now() + 5000);
    throw error;
  }).finally(() => downloads.delete(src));
  downloads.set(src, request);
  return request;
}

function drainPreloads() {
  if (!preloadBudget.remaining) { warmQueue.clear(); return; }
  while (warmQueue.size && warmingCount < 2) {
    const [path, {files: indexed}] = warmQueue.entries().next().value;
    warmQueue.delete(path);
    const budget = preloadBudget;
    warming.add(path);
    warmingCount++;
    void (async () => {
      const files = await readFiles(path, indexed);
      let count = 0;
      for (const src of files) {
        if (!budget.active || budget.remaining <= 0 || count >= 4) break;
        if (!available(src) || game.audio.buffers.has(src)) continue;
        count++;
        await loadAudio(src, budget)?.ready.catch(() => {});
      }
    })().catch(() => {}).finally(() => {
      warming.delete(path);
      warmingCount--;
      schedulePreloads();
    });
  }
}

function schedulePreloads() {
  if (preloadScheduled || !warmQueue.size || warmingCount >= 2) return;
  preloadScheduled = true;
  const run = () => { preloadScheduled = false; drainPreloads(); };
  if (globalThis.requestIdleCallback) requestIdleCallback(run, {timeout: 250});
  else queueMicrotask(run);
}

function enqueuePreloads(entries, sceneCue = false) {
  for (const entry of entries) {
    const path = soundPath(typeof entry === "string" ? entry : entry?.path);
    if (!path || warming.has(path) || downloads.has(path) || game.audio.buffers.has(path)) continue;
    if (warmQueue.size >= 64 && !warmQueue.has(path)) break;
    warmQueue.set(path, {path, files: entry?.files, sceneCue});
  }
}

export function preloadCues(entries) {
  enqueuePreloads(entries);
  schedulePreloads();
}

export function preloadSceneCues(scene, entries) {
  if (scene !== preloadScene) {
    preloadScene = scene;
    preloadBudget.active = false;
    preloadBudget = {remaining: preloadBytes, active: true};
  }
  const other = [...warmQueue.values()].filter(entry => !entry.sceneCue);
  warmQueue.clear();
  enqueuePreloads(entries, true);
  enqueuePreloads(other.filter(entry => !warmQueue.has(entry.path)));
  schedulePreloads();
}

async function selectFile(path, files, signal) {
  if (signal?.aborted) return;
  if (!path.includes("*")) return available(path) ? path : undefined;
  const candidates = await untilAbort(readFiles(path, files), signal);
  return candidates?.length ? choose(candidates.filter(available)) : undefined;
}

export async function prepareCue(value, {files} = {}) {
  const path = soundPath(value);
  if (!path) return;
  const src = await selectFile(path, files, AbortSignal.timeout(loadTimeout));
  if (validFile(src)) void loadAudio(src)?.ready.catch(() => {});
  return src;
}

async function playLocal(src, {volume, loop, expires, signal, coalesce, enabled, simultaneous}) {
  const timeLeft = () => expires - serverTime();
  if (signal.aborted || timeLeft() <= 0 || (enabled && !enabled())) return;
  const request = loadAudio(src);
  const ticket = request && coalesce ? Symbol() : undefined;
  if (ticket) latestCue.set(src, ticket);
  const expired = () => signal.aborted || timeLeft() <= 0 || (ticket && latestCue.get(src) !== ticket) || (enabled && !enabled());
  try {
    if (request) await untilAbort(request.ready, signal);
    // A live request may reach a preload just as its byte budget cancels the download.
    if (request && !expired() && !game.audio.buffers.has(src) && available(src))
      await untilAbort(loadAudio(src)?.ready, signal);
    const context = game.audio.interface;
    if (!expired() && context?.state === "suspended" && globalThis.navigator?.userActivation?.isActive) {
      await untilAbort(context.resume(), signal);
    }
    if (expired() || context?.state !== "running" || !game.audio.buffers.has(src)) return;

    // Distinct cues can share a cold download. Leave space between those that become ready together.
    if (request && !ticket && !loop && !simultaneous) {
      const delay = Math.max(0, request.nextStart - performance.now());
      if (delay >= timeLeft()) return;
      request.nextStart = performance.now() + delay + coldCueSpacing;
      if (delay) await untilAbort(new Promise(resolve => setTimeout(resolve, delay)), signal);
    }
    const sound = new foundry.audio.Sound(src, {context});
    await sound.load();
    if (expired() || context.state !== "running" || !sound.loaded) return;
    await sound.play({volume, loop});
    if (signal.aborted) {
      await sound.stop();
      return;
    }
    return sound;
  } finally {
    if (ticket && latestCue.get(src) === ticket) latestCue.delete(src);
  }
}

export async function playCue(value, {
  files, prepared, broadcast = false, volume = 1, loop = false, signal, coalesce = false, enabled, preview = false,
  recipients, onUnavailable, simultaneous = false
} = {}) {
  const path = soundPath(value);
  if (!path || signal?.aborted || (enabled && !enabled())) return;
  const playHere = !recipients || recipients.includes(game.user.id);
  const remote = recipients?.filter(id => id !== game.user.id);
  if (!playHere && !(broadcast && !loop && remote?.length)) return;
  const duration = loop || (preview && !broadcast) ? loadTimeout : oneShotLifetime;
  const expires = serverTime() + duration;
  const timeout = AbortSignal.timeout(duration);
  const loading = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let src;
  try {
    const ready = prepared && await untilAbort(prepared, loading);
    src = available(ready) ? ready : await selectFile(path, files, loading);
  } catch (error) { warn(path, error); }
  if (loading.aborted || expires <= serverTime() || (enabled && !enabled())) return;
  if (!available(src)) {
    onUnavailable?.();
    return;
  }
  const gain = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1;

  // Broadcast the resolved asset immediately so peers can load it independently of the sender.
  // Scene-owned loops are delivered separately by their module and cancelled locally.
  if (broadcast && !loop) {
    const packet = {id: foundry.utils.randomID(), sender: game.user.id, src, volume: gain, expires, simultaneous};
    if (!recipients) game.socket.emit(channel, packet);
    // Foundry routes this event to the requested users server-side. Its own autoplay
    // stays off so our receiver can apply the same deadline as it does for public cues.
    else if (remote.length) game.socket.emit("playAudio", {autoplay: false, [MODULE_ID]: packet}, {recipients: remote});
  }
  if (playHere) return playLocal(src, {volume: gain, loop, expires, signal: loading, coalesce, enabled, simultaneous});
  return true;
}

export function installCuePlayback() {
  const receive = data => {
    const {id, sender, src, volume, expires, simultaneous} = data ?? {};
    if (sender === game.user.id || typeof id !== "string" || !validFile(src) || !Number.isFinite(volume) || !Number.isFinite(expires)) return;
    const now = serverTime();
    const remaining = expires - now;
    if (remaining <= 0 || remaining > oneShotLifetime * 2 || recentPackets.has(id)) return;
    for (const [previous, expiry] of recentPackets) if (expiry <= now) recentPackets.delete(previous);
    const duration = Math.min(remaining, oneShotLifetime);
    const deadline = now + duration;
    if (recentPackets.size >= 256) recentPackets.delete(recentPackets.keys().next().value);
    recentPackets.set(id, deadline);
    void playLocal(src, {volume: Math.max(0, Math.min(1, volume)), expires: deadline,
      simultaneous: simultaneous === true, signal: AbortSignal.timeout(Math.ceil(duration))}).catch(error => warn(src, error));
  };
  game.socket.on(channel, receive);
  game.socket.on("playAudio", (data, sender) => {
    if (data?.autoplay === false && data[MODULE_ID]?.sender === sender) receive(data[MODULE_ID]);
  });
  for (const event of ["pointerdown", "pointerup", "keydown"]) document.addEventListener(event, gesture => {
    const context = game.audio.interface;
    if (gesture.isTrusted && context?.state === "suspended") void context.resume().catch(() => {});
  }, {capture: true});
}
