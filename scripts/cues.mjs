import {audioFiles} from "./playback.mjs";
import {MODULE_ID} from "./shared.mjs";

const channel = `module.${MODULE_ID}`;
const oneShotLifetime = 700;
const loadTimeout = 12000;
const coldCueSpacing = 40;
const failedFiles = new Map();
const downloads = new Map();
const latestCue = new Map();
const recentPackets = new Map();
const warmQueue = new Map();
const warming = new Set();
let warmingCount = 0;

const serverTime = () => game.time?.serverTime ?? Date.now();
const choose = files => files[Math.floor(Math.random() * files.length)];
const warn = (src, error) => console.warn(`${MODULE_ID} | Audio could not play`, src, error);
const soundPath = value => typeof value === "string" ? value.trim() : "";
const validFile = src => typeof src === "string" && src === src.trim() && !!src
  && !src.includes("*") && !/^(?!https?:)[a-z][a-z\d+.-]*:/i.test(src);
const canBrowse = () => game.user?.hasPermission?.("FILES_BROWSE") ?? game.user?.can?.("FILES_BROWSE") ?? true;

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
  if (Array.isArray(indexed) && indexed.length) return indexed;
  return canBrowse() ? audioFiles(path) : [];
}

function loadAudio(src) {
  const audio = game.audio;
  if (audio.buffers.has(src) || (failedFiles.get(src) ?? 0) > performance.now()) return;
  failedFiles.delete(src);
  if (downloads.has(src)) return downloads.get(src);
  const request = {nextStart: 0};
  request.ready = (async () => {
    // Fill Foundry's decoded cache with one request, skipping the separate media metadata load.
    const response = await fetch(src, {signal: AbortSignal.timeout(loadTimeout)});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.arrayBuffer();
    if (audio.locked) await audio.unlock;
    audio.buffers.setBuffer(src, await audio.interface.decodeAudioData(data));
  })().catch(error => {
    if (failedFiles.size >= 128) failedFiles.delete(failedFiles.keys().next().value);
    failedFiles.set(src, performance.now() + 5000);
    throw error;
  }).finally(() => downloads.delete(src));
  downloads.set(src, request);
  return request;
}

function drainPreloads() {
  while (warmQueue.size && warmingCount < 3) {
    const [path, indexed] = warmQueue.entries().next().value;
    warmQueue.delete(path);
    warming.add(path);
    warmingCount++;
    void (async () => {
      const files = await readFiles(path, indexed);
      for (const src of files.slice(0, 4)) {
        if (validFile(src)) await loadAudio(src)?.ready.catch(() => {});
      }
    })().catch(() => {}).finally(() => {
      warming.delete(path);
      warmingCount--;
      drainPreloads();
    });
  }
}

export function preloadCues(entries) {
  for (const entry of entries) {
    const path = soundPath(typeof entry === "string" ? entry : entry?.path);
    if (!path || warming.has(path) || downloads.has(path) || game.audio.buffers.has(path)) continue;
    if (warmQueue.size >= 64 && !warmQueue.has(path)) break;
    warmQueue.set(path, entry?.files);
  }
  drainPreloads();
}

async function selectFile(path, files, signal) {
  if (signal?.aborted) return;
  if (!path.includes("*")) return path;
  const candidates = await untilAbort(readFiles(path, files), signal);
  if (!candidates?.length) return;
  const src = choose(candidates);
  if (game.audio.buffers.has(src)) return src;
  const warmed = choose(candidates.filter(candidate => game.audio.buffers.has(candidate)));
  if (!warmed) return src;
  preloadCues([src]);
  return warmed;
}

export async function prepareCue(value, {files} = {}) {
  const path = soundPath(value);
  if (!path) return;
  const src = await selectFile(path, files, AbortSignal.timeout(loadTimeout));
  if (validFile(src)) void loadAudio(src)?.ready.catch(() => {});
  return src;
}

async function playLocal(src, {volume, loop, expires, signal, coalesce, enabled}) {
  const timeLeft = () => expires - serverTime();
  if (signal.aborted || timeLeft() <= 0 || (enabled && !enabled())) return;
  const request = loadAudio(src);
  const ticket = request && coalesce ? Symbol() : undefined;
  if (ticket) latestCue.set(src, ticket);
  const expired = () => signal.aborted || timeLeft() <= 0 || (ticket && latestCue.get(src) !== ticket) || (enabled && !enabled());
  try {
    if (request) await untilAbort(request.ready, signal);
    const context = game.audio.interface;
    if (!expired() && context?.state === "suspended" && globalThis.navigator?.userActivation?.isActive) {
      await untilAbort(context.resume(), signal);
    }
    if (expired() || context?.state !== "running" || !game.audio.buffers.has(src)) return;

    // Distinct cues can share a cold download. Leave space between those that become ready together.
    if (request && !ticket && !loop) {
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

export async function playCue(value, {files, prepared, broadcast = false, volume = 1, loop = false, signal, coalesce = false, enabled, preview = false} = {}) {
  const path = soundPath(value);
  if (!path || signal?.aborted || (enabled && !enabled())) return;
  const duration = loop || (preview && !broadcast) ? loadTimeout : oneShotLifetime;
  const expires = serverTime() + duration;
  const timeout = AbortSignal.timeout(duration);
  const loading = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const src = (prepared && await untilAbort(prepared, loading))
    || await selectFile(path, files, loading);
  if (!validFile(src) || loading.aborted || expires <= serverTime()) return;
  const gain = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1;

  // Broadcast the resolved asset immediately so peers can load it independently of the sender.
  // Scene-owned loops are delivered separately by their module and cancelled locally.
  if (broadcast && !loop) game.socket.emit(channel, {id: foundry.utils.randomID(), sender: game.user.id, src, volume: gain, expires});
  return playLocal(src, {volume: gain, loop, expires, signal: loading, coalesce, enabled});
}

export function installCuePlayback() {
  game.socket.on(channel, data => {
    const {id, sender, src, volume, expires} = data ?? {};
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
      signal: AbortSignal.timeout(Math.ceil(duration))}).catch(error => warn(src, error));
  });
  for (const event of ["pointerdown", "pointerup", "keydown"]) document.addEventListener(event, gesture => {
    const context = game.audio.interface;
    if (gesture.isTrusted && context?.state === "suspended") void context.resume().catch(() => {});
  }, {capture: true});
}
