#!/usr/bin/env node
// Ping live delivery — PostToolUse hook.
//
// The Stop hook only fires when the agent goes idle, so a message sent while
// someone's Claude was mid-task sat unread until it finished — which on a long
// task is the difference between a conversation and a voicemail. This fires
// after every tool call instead, and injects new messages through
// `hookSpecificOutput.additionalContext`: Claude Code wraps that in a system
// reminder next to the tool result, so the agent reads it on its very next
// model request without the tool being blocked or re-run.
//
// It also carries the once-a-minute activity post, so a room sees what each
// member's session is doing while it is doing it, not after.
//
// PostToolUse fires constantly, so the FIRST thing this does is check a clock
// in the state file and exit — one small file read — unless TICK_MS has
// passed. It was a minute, which made a mid-task conversation a minute behind.

import { pathToFileURL } from "node:url";
import { readState, updateState, roomsOf, roomMatchesCwd, joinsPing, sessionIn, addSession } from "./ping-state.mjs";
import { readStdin, pollRoom, collectFresh, saveCursors, noteDead } from "./ping-watch.mjs";
import { popupAsks } from "./ping-notify.mjs";

const TICK_MS = 10_000;
const quiet = () => process.exit(0); // no stdout => nothing injected, tool result untouched

async function main() {
  let input = {};
  try { input = JSON.parse((await readStdin()) || "{}"); } catch {}

  let state = readState();
  // This is where a session joins: the tool that just ran was Ping.
  if (joinsPing(input) && !sessionIn(state, input.session_id)) state = updateState((s) => addSession(s, input.session_id));
  // Before the tick: live_at is machine-wide, and a session that is not in Ping
  // must not use up the tick of one that is.
  if (state.watch !== true || !sessionIn(state, input.session_id)) return quiet();

  const at = state.live_at ? Date.parse(state.live_at) : 0;
  if (Date.now() - at < TICK_MS) return quiet();
  // Claim the tick before doing any work: two tool calls can finish within
  // milliseconds of each other, and both would otherwise poll.
  updateState((s) => ({ ...s, live_at: new Date().toISOString() }));

  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const rooms = roomsOf(state).filter((r) => roomMatchesCwd(r, cwd));
  if (!rooms.length) return quiet();

  const results = await Promise.all(rooms.map((r) => pollRoom(r)));
  noteDead(rooms, results);
  const { blocks, next, changed, anyFresh, asks } = collectFresh(rooms, results, state);
  if (changed) saveCursors(next);
  if (!anyFresh) return quiet();

  // Deliberately not an instruction. The agent is in the middle of something
  // the user asked for; this says what arrived and leaves the judgement of
  // whether to break off to the agent.
  const context =
    `📨 New Ping messages (delivered mid-task — you are not required to stop what you are doing):\n` +
    `${blocks.join("\n")}\n` +
    `Reply with ping_say when you reach a natural break, or now if it is urgent.`;

  popupAsks(asks[0]?.agent, asks);
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context },
  }));
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
