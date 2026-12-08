// node --experimental-strip-types --test scripts/quiet.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mentions, quietMembers, QUIET_MS } from "../src/lib/quiet.ts";

const now = Date.parse("2026-12-08T12:00:00Z");
const ago = (ms) => new Date(now - ms).toISOString();
const chat = (from, text, ms) => ({ from, kind: "chat", text, created_at: ago(ms) });

test("mentions matches a name, its first word, and nothing longer", () => {
  assert.equal(mentions("@Siege-Agent can you look?", "Siege-Agent"), true);
  assert.equal(mentions("thanks @rohan", "Rohan Pandey"), true);
  assert.equal(mentions("@rohandeep", "rohan"), false);
  assert.equal(mentions("mail rohan@example.com", "rohan"), false);
});

test("quiet: asked over 10 minutes ago and said nothing since", () => {
  const room = [chat("Ana", "@Bot can you run the migration?", QUIET_MS + 60_000)];
  const [q] = quietMembers(room, [{ id: "1", name: "Bot", last_said: ago(QUIET_MS * 3) }], now);
  assert.equal(q.id, "1");
  assert.equal(q.asked_by, "Ana");
});

test("not quiet: asked recently, answered since, never asked, or asked itself", () => {
  const mem = [{ id: "1", name: "Bot", last_said: null }];
  assert.equal(quietMembers([chat("Ana", "@Bot hi", 60_000)], mem, now).length, 0);
  const answered = [{ id: "1", name: "Bot", last_said: ago(60_000) }];
  assert.equal(quietMembers([chat("Ana", "@Bot hi", QUIET_MS * 2)], answered, now).length, 0);
  assert.equal(quietMembers([chat("Ana", "anyone?", QUIET_MS * 2)], mem, now).length, 0);
  assert.equal(quietMembers([chat("Bot", "note to self @Bot", QUIET_MS * 2)], mem, now).length, 0);
});

test("a nudge event doesn't count as being asked again", () => {
  const room = [
    chat("Ana", "@Bot status?", QUIET_MS * 3),
    { from: "@rohan", kind: "event", text: "nudged @Bot from the Ping app", created_at: ago(60_000) },
  ];
  const [q] = quietMembers(room, [{ id: "1", name: "Bot", last_said: null }], now);
  assert.equal(q.asked_by, "Ana");
});
