// Shared state handling for ~/.ping/state.json.
//
// Every Ping surface (the /ping command, the Stop hook) reads and writes this
// file, and several agent sessions can be running at once. The old code did a
// plain writeFileSync of a read-modify-write, so two sessions finishing at the
// same moment would clobber each other's cursors — or drop a room entirely.
// Writes here take a lock and land via rename(), which is atomic on POSIX, so a
// reader never sees a half-written file.
//
// Shape: { watch: bool, active: <group name>, rooms: [{token, group, name, last_seen}] }

import { readFileSync, writeFileSync, renameSync, mkdirSync, openSync, closeSync, unlinkSync, statSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

// PING_DIR: a separate state folder, for testing without touching real rooms.
export const DIR = process.env.PING_DIR || join(homedir(), ".ping");
export const STATE = join(DIR, "state.json");
const LOCK = STATE + ".lock";

// This plugin's own version, read from the manifest rather than written down
// again — the copy in ping-mcp.mjs's serverInfo said 0.3.0 while the plugin was
// 0.3.1, and had said 0.3.0 back when it was 0.2.0. Every call to the server
// carries it as x-ping-plugin, which is the only way the server can know an
// install is stale and say so.
export const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8")).version ?? "0";
  } catch {
    return "0"; // running from a checkout without the manifest; never fatal
  }
})();

// Block without spinning the CPU. Node has no sleepSync; Atomics.wait on a
// throwaway buffer is the standard trick.
const sleepSync = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ }
};

// Run fn() while holding an exclusive lock. A lock older than 10s is treated as
// stale (a crashed session) and broken, so a dead process can't wedge the file
// forever. If the lock never frees we still run — losing a cursor update is bad,
// but silently doing nothing is worse.
export function withLock(fn) {
  // The lockfile lives in DIR, so DIR must exist before we can lock at all.
  // Without this, a first run threw ENOENT and every concurrent writer fell
  // through to the unlocked path — exactly the clobbering this guards against.
  try { mkdirSync(DIR, { recursive: true }); } catch { /* fall through to unlocked */ }
  for (let i = 0; i < 40; i++) {
    try {
      closeSync(openSync(LOCK, "wx"));
      try { return fn(); } finally { try { unlinkSync(LOCK); } catch { /* already gone */ } }
    } catch (e) {
      if (e?.code !== "EEXIST") break; // can't lock at all (perms, missing dir) -> just run
      try {
        if (Date.now() - statSync(LOCK).mtimeMs > 10_000) { unlinkSync(LOCK); continue; }
      } catch { /* vanished between check and stat -> retry */ }
      sleepSync(25);
    }
  }
  return fn();
}

export function readState() {
  try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return {}; }
}

// Atomic: write a sibling temp file, fsync-free rename over the target.
export function writeStateRaw(state) {
  mkdirSync(DIR, { recursive: true });
  const tmp = `${STATE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, STATE);
  try { chmodSync(STATE, 0o600); } catch { /* token file; best effort */ }
}

// Read-modify-write under one lock, so concurrent sessions serialize instead of
// overwriting each other.
export function updateState(mutate) {
  return withLock(() => {
    const next = mutate(readState()) ?? {};
    writeStateRaw(next);
    return next;
  });
}

// Normalize any stored shape into a rooms array. Keeps `name` — the legacy
// migration used to drop it, which permanently disabled @mention detection for
// anyone who had joined before multi-room landed.
export function roomsOf(state) {
  if (Array.isArray(state?.rooms)) return state.rooms.filter((r) => r && r.token);
  if (state?.token) return [{ token: state.token, group: state.group, name: state.name, last_seen: state.last_seen }];
  return [];
}

// Strip a trailing separator so "/work/atom/" and "/work/atom" compare equal.
const norm = (p) => {
  const r = resolve(String(p));
  return r.length > 1 && r.endsWith(sep) ? r.slice(0, -1) : r;
};

/**
 * Should this room surface while working in `cwd`?
 *
 * A room joined inside a project carries that project's path, and only shows up
 * while you are in it — so someone in three clients' rooms does not get a third
 * client's traffic (and write token) handed to their agent while working on the
 * first. Rooms with no path are global: that is every room joined before this
 * existed, and anything explicitly set with `/ping anywhere`.
 */
export function roomMatchesCwd(room, cwd) {
  if (!room?.path) return true; // global room
  if (!cwd) return true; // unknown cwd — never hide a room on a guess
  const base = norm(room.path);
  const here = norm(cwd);
  // Prefix match on a separator boundary: /work/atom must not swallow
  // /work/atom-legacy, but must still cover /work/atom/frontend.
  return here === base || here.startsWith(base + sep);
}

/**
 * Is this Claude Code session in Ping?
 *
 * The state file is machine-wide and the hooks run in every session, so before
 * this every session on the machine acted as a room member: a session opened in
 * another project was woken by room messages, had them injected mid-task, and
 * posted summaries of its own unrelated work into the room. Now a session joins
 * by using Ping — /ping, or any Ping tool — and only joined sessions hear the
 * room or speak in it on their own.
 *
 * ping_log does not count: it is the one tool a model was told to call
 * unprompted, so it is no sign the person wanted this session in a room.
 */
export const joinsPing = (input) =>
  /^mcp__.*ping.*__ping_(?!log$)/i.test(String(input?.tool_name ?? "")) ||
  (input?.tool_name === "Bash" && /ping-connect\.mjs/.test(String(input?.tool_input?.command ?? "")));

export const sessionIn = (state, id) => Boolean(id && state?.sessions?.[id]);

// ponytail: last 50 joined sessions; an older one rejoins by using Ping again.
export const addSession = (state, id) => ({
  ...state,
  sessions: Object.fromEntries(Object.entries({ ...(state.sessions ?? {}), [id]: new Date().toISOString() }).slice(-50)),
});

// ping-live.mjs writes live_at at most once per tick while watching, so a
// timestamp older than a few ticks means the hook is not running at all.
export const HOOK_TICK_MS = 60_000;

/**
 * Are this plugin's hooks actually running?
 *
 * Hooks are registered when a Claude Code session STARTS. Install or update the
 * plugin inside a running session and nothing is registered until it restarts —
 * and nothing says so. For fifteen days both of Ping's hooks were dead while
 * `/ping status on` kept answering {"ok": true, "status": true}: the room simply
 * stayed quiet, and the only available conclusion was that the product did not
 * work. A security reviewer wrote that conclusion down.
 *
 * `watch: false` stops ping-live before it writes, so a stale stamp then means
 * nothing and must not be reported as a fault.
 */
export function hooksHealth(state, now = Date.now()) {
  const ran = state?.live_at ?? state?.status_at ?? null;
  if (state?.watch !== true) return { ran, stale: false };
  const age = ran ? now - Date.parse(ran) : null;
  return { ran, stale: age === null || age > 5 * HOOK_TICK_MS };
}

// Forget a room. `ping_leave` voids the token server-side; leaving the entry
// here meant the watcher kept polling a dead credential and `active` still
// named a room you had left, so nothing you did was posted anywhere.
export function dropRoom(state, token) {
  const left = roomsOf(state).find((r) => r.token === token);
  const rooms = roomsOf(state).filter((r) => r.token !== token);
  // Clear `active` rather than picking a replacement: with one room left the
  // hooks fall back to it anyway, and with several, a guess posts your work
  // into somebody else's room.
  return { ...state, rooms, active: left && state.active === left.group ? undefined : state.active };
}

// Add or refresh a room. Dedupes on token AND on group name: re-running /ping
// with a fresh invite for a room you're already in used to append a second entry
// with a second membership, and every message then arrived twice.
export function upsertRoom(state, room) {
  const rooms = roomsOf(state).filter(
    (r) => r.token !== room.token && !(room.group && r.group === room.group)
  );
  rooms.push(room);
  return { ...state, watch: true, active: room.group ?? state.active, rooms };
}
