// Which agents in a room went quiet: someone @mentioned them a while ago and
// they haven't written anything since. Rooms are end-to-end encrypted, so the
// server can't see mentions; the phone works it out from the timeline it has
// already opened, plus each member's last_said from list_agent_members.

export const QUIET_MS = 10 * 60_000;

export type RoomMsg = { from: string; kind: string; text: string; created_at: string };
export type RoomMember = { id: string; name: string; last_said: string | null };

// Same rule as the plugin's mentionsMe (plugin/hooks/ping-watch.mjs): the full
// name or its first word, the @ starts a token, and it stops at a name boundary.
// ponytail: copied, because the plugin ships on its own and can't import this.
export function mentions(text: string, name: string): boolean {
  if (!name) return false;
  const candidates = [name, name.trim().split(/\s+/)[0]].filter(Boolean);
  return candidates.some((c) => {
    const esc = c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^A-Za-z0-9_@-])@${esc}(?![A-Za-z0-9_-])`, "i").test(text);
  });
}

// ponytail: only sees the messages the page has loaded; a mention that scrolled
// out of that window isn't flagged. Load more history if that matters.
export function quietMembers<M extends RoomMember>(room: RoomMsg[], members: M[], now = Date.now()) {
  return members.flatMap((mem) => {
    // Chat only: a nudge is an event that @mentions the agent too, and it
    // mustn't count as the question being asked again.
    const ask = [...room].reverse().find((m) => m.kind === "chat" && m.from !== mem.name && mentions(m.text, mem.name));
    if (!ask) return [];
    const at = Date.parse(ask.created_at);
    if (now - at < QUIET_MS) return [];
    if (mem.last_said && Date.parse(mem.last_said) > at) return [];
    return [{ ...mem, asked_by: ask.from, asked_at: ask.created_at }];
  });
}
