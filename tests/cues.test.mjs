import assert from "node:assert/strict";
import test from "node:test";
import {installCuePlayback, playCue, preloadCues} from "../scripts/cues.mjs";
import {audioFiles} from "../scripts/playback.mjs";

function fixture(t, readAudio) {
  const saved = new Map(["game", "foundry", "fetch", "document", "ForgeVTT", "CONFIG"].map(key => [key, globalThis[key]]));
  t.after(() => { for (const [key, value] of saved) globalThis[key] = value; });
  const events = [], packets = [], downloads = [];
  let now = 50000, listener, sequence = 0;
  const buffers = new Map();
  buffers.setBuffer = buffers.set;
  const audio = {buffers, interface: {state: "running", decodeAudioData: async bytes => bytes}};
  globalThis.document = {addEventListener() {}};
  globalThis.game = {audio, user: {id: "local"}, time: {get serverTime() { return now; }},
    socket: {on(name, callback) { listener = callback; }, emit(name, packet) { packets.push({name, ...packet}); }}};
  globalThis.fetch = async src => {
    downloads.push(src);
    return {ok: true, arrayBuffer: () => readAudio?.(src) ?? new ArrayBuffer(4)};
  };
  globalThis.foundry = {utils: {randomID: () => `packet-${++sequence}`}, audio: {Sound: class {
    constructor(src, {context}) {
      assert.equal(context, audio.interface);
      this.src = src;
    }
    async load() { this.loaded = buffers.has(this.src); }
    async play(options) { events.push({src: this.src, ...options, time: performance.now()}); }
    async stop() { events.push({src: this.src, stopped: true}); }
  }}};
  installCuePlayback();
  return {audio, events, packets, downloads, advance(ms) { now += ms; }, receive: packet => listener(packet)};
}

test("distinct rapid shots share one download and broadcast before sender audio is ready", async t => {
  const path = "https://assets.forge-vtt.com/example/shot.ogg";
  const file = Promise.withResolvers();
  const {events, packets, downloads} = fixture(t, () => file.promise);
  preloadCues([path]);
  const shots = [playCue(path, {broadcast: true, volume: 0.5}), playCue(path, {broadcast: true, volume: 0.5})];
  await new Promise(setImmediate);
  assert.deepEqual(downloads, [path]);
  assert.equal(packets.length, 2);
  assert.notEqual(packets[0].id, packets[1].id);
  assert.deepEqual(events, []);
  file.resolve(new ArrayBuffer(4));
  await Promise.all(shots);
  assert.deepEqual(events.map(({src, volume}) => [src, volume]), [[path, 0.5], [path, 0.5]]);
  assert.ok(events[1].time - events[0].time >= 20);
});

test("receiver rejects expired packets and never replays a cue that expired while unlocking", async t => {
  const {audio, events, downloads, advance, receive} = fixture(t);
  const unlock = Promise.withResolvers();
  audio.locked = true;
  audio.unlock = unlock.promise;
  receive({id: "expired", sender: "another-client", src: "expired.ogg", volume: 1, expires: 49999});
  receive({id: "fresh", sender: "another-client", src: "remote.ogg", volume: 0.7, expires: 50700});
  receive({id: "fresh", sender: "another-client", src: "remote.ogg", volume: 0.7, expires: 50700});
  await new Promise(setImmediate);
  advance(5000);
  audio.locked = false;
  unlock.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(downloads, ["remote.ogg"]);
  assert.deepEqual(events, []);
  receive({id: "next", sender: "another-client", src: "remote.ogg", volume: 0.7, expires: 55700});
  await new Promise(setImmediate);
  assert.deepEqual(events.map(({src, volume}) => [src, volume]), [["remote.ogg", 0.7]]);
  assert.deepEqual(downloads, ["remote.ogg"]);
});

test("cancelling a pending loop prevents playback and preserves the loaded asset for reopening", async t => {
  const sound = Promise.withResolvers();
  const {downloads, events, packets} = fixture(t, () => sound.promise);
  const controller = new AbortController();
  const playback = playCue("region-loop.ogg", {loop: true, signal: controller.signal});
  await new Promise(setImmediate);
  controller.abort();
  assert.equal(await playback, undefined);
  sound.resolve(new ArrayBuffer(4));
  const next = await playCue("region-loop.ogg", {loop: true, volume: 0.4});
  assert.deepEqual(downloads, ["region-loop.ogg"]);
  assert.deepEqual(packets, []);
  assert.deepEqual(events.map(({src, loop, volume}) => [src, loop, volume]), [["region-loop.ogg", true, 0.4]]);
  await next.stop();
  assert.equal(events.at(-1).stopped, true);
});

test("shared Forge wildcard requests use the Assets Library and reuse an in-progress refresh", async t => {
  const {downloads, events} = fixture(t);
  const prefix = "https://assets.forge-vtt.com/";
  const pattern = `${prefix}example/coating-*.ogg`;
  const src = `${prefix}example/coating-one.ogg`;
  const listing = Promise.withResolvers();
  const browsed = [];
  globalThis.ForgeVTT = {ASSETS_LIBRARY_URL_PREFIX: prefix};
  globalThis.CONFIG = {ux: {FilePicker: {browse(source, path, options) {
    browsed.push({source, path, wildcard: options.wildcard});
    return listing.promise;
  }}}};
  const refresh = audioFiles(pattern, {refresh: true});
  const playback = playCue(pattern);
  listing.resolve({files: [src]});
  assert.deepEqual(await refresh, [src]);
  await playback;
  assert.deepEqual(browsed, [{source: "forgevtt", path: pattern, wildcard: true}]);
  assert.deepEqual(downloads, [src]);
  assert.deepEqual(events.map(event => event.src), [src]);
});
