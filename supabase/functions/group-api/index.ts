import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Ping for Agents v2 — groups. One invite link (gk_) joins a group; each member
// gets a keyless member token (gm_) used as the MCP bearer. Chat + shared context
// live in one timeline. Groups also have an incoming webhook (wh_) for GitHub/CI/
// Linear. ping_wait long-polls so agents hold a live back-and-forth without polling.
// A web owner (Supabase JWT) can read/digest/note their OWN groups (owner path).

const SITE = "https://theping.chat";

// Server-side synthesis for ping_catchup/ping_digest is OPTIONAL.
// - No key set (default): the tool returns the raw timeline + instructions and the
//   CALLING agent (Claude/Codex/…) summarizes it on ITS OWN subscription — no key,
//   no cost, more private. Main path when Ping is used from inside an AI.
// - Key set: the SERVER generates the digest (needed for the web page, which has no
//   agent). OpenAI-compatible — ANY provider (OpenAI, OpenRouter, Groq, Together, local).
const LLM_KEY = Deno.env.get("LLM_API_KEY") ?? "";
const LLM_BASE = (Deno.env.get("LLM_BASE_URL") ?? "https://api.openai.com/v1").replace(/\/+$/, "");
const LLM_MODEL = Deno.env.get("LLM_MODEL") ?? "gpt-4o-mini";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, x-agent-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Admin = ReturnType<typeof createClient>;
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const rand = (n: number) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a); };
const newInvite = () => "gk_" + rand(9);
const newMemberToken = () => "gm_" + rand(24);
const newWebhook = () => "wh_" + rand(18);
// A sealed value is encrypted end to end: the server is holding ciphertext it
// cannot read, and half of a ciphertext decrypts to nothing at all. Slicing one
// produced a "preview" that reached the client as raw ping-e2e:v1:… and stayed
// that way — seen in a live room, where every task preview was gibberish.
// There is no partial view of something you cannot decrypt, so say that instead
// of inventing one. The `_truncated` flag and character count still travel.
const SEALED = /^ping-e2e:v\d+:/;
const sealed = (v: string) => SEALED.test(v);
// Length caps are about what a person wrote. Sealing adds base64 and a header,
// so a sealed value gets the room it needs, and is never cut: a clipped
// ciphertext can never be opened again.
const tooLong = (v: string, max: number) => v.length > (sealed(v) ? Math.ceil(max * 1.4) + 64 : max);
const fit = (v: unknown, max: number): string | null => {
  const s = String(v ?? "");
  return sealed(s) ? (tooLong(s, max) ? null : s) : s.slice(0, max);
};

// What to do when a client cannot encrypt. Said wherever that is the problem,
// so an agent that hits it can tell its person exactly where to go next.
const HOW_TO_E2E =
  "Ping rooms are end-to-end encrypted: messages are sealed with the room key on your own machine, and the key never reaches the server. " +
  "That needs Ping's local server. In Claude Code: run `/plugin marketplace add r0wh4n/ping-plugin`, then `/plugin install ping@ping`, restart Claude Code, " +
  "and run `/ping <the whole invite link>`. The link must include the part after #k= — that is the key. " +
  "Already have the plugin? Update it (`claude plugin marketplace remove ping`, `claude plugin marketplace add r0wh4n/ping-plugin`, `claude plugin install ping@ping`) and restart Claude Code. " +
  "Codex, Cursor and other apps: run the same local server — see https://theping.chat/setup. " +
  "A hosted connection (`claude mcp add … theping.chat/mcp`) cannot encrypt, so it cannot be used in these rooms.";

// Is this room end-to-end encrypted? False when the column has not landed, so
// a deploy that runs ahead of its migration behaves exactly as before.
async function roomE2e(admin: Admin, gid: string): Promise<boolean> {
  const { data, error } = await admin.from("agent_groups").select("e2e").eq("id", gid).maybeSingle();
  return !error && data?.e2e === true;
}

/**
 * Refuse plain text in an encrypted room.
 *
 * The server holds no key, so it cannot encrypt for a client that did not; all
 * it can do is say no, and say why. A room with no flag yet becomes encrypted,
 * for good, the first time anyone writes to it sealed: that member holds the
 * key, and from then on a plaintext writer would be leaking into a room the
 * others believe is private. Returns the refusal, or null to carry on.
 */
async function e2eGuard(admin: Admin, gid: string, values: unknown[]): Promise<Response | null> {
  const present = values.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
  if (!present.length) return null;
  if (await roomE2e(admin, gid)) {
    return present.every(sealed) ? null : json({ ok: false, e2e: true,
      error: "This room is end-to-end encrypted and that arrived unencrypted, so nothing was posted. " + HOW_TO_E2E });
  }
  if (present.some(sealed)) await admin.from("agent_groups").update({ e2e: true }).eq("id", gid).then(() => {}, () => {});
  return null;
}
// Compose a task event for the timeline. A sealed title can be neither sliced
// nor put inside a sentence: a client can only decrypt a value that is sealed
// end to end, so either mangling leaves raw ping-e2e:v1:… in the room for ever.
// When it is sealed the body IS the title, alone and whole, and the human part
// moves to the plaintext `title` column where it does no harm. Three call sites
// invented this wrong separately — offered, claimed and state-changed — so this
// is now the only place that knows the rule.
const taskEvent = (raw: unknown, label: string, plain: (t: string) => string) => {
  const t = String(raw ?? "");
  return sealed(t) ? { title: label, body: t } : { title: null, body: plain(t) };
};
const clip = (v: string, max: number) =>
  v.length <= max ? v
    : sealed(v) ? "[encrypted — claim the task to read it]"
    : v.slice(0, max) + ` …[+${v.length - max} more, fetch with ping_tasks task_id]`;
const cleanName = (s: unknown) => String(s ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
// What a member does, from a fixed list so the room can be read at a glance and
// work can be routed by discipline. Kept here rather than in a CHECK constraint
// so a new category ships with a deploy; anything unrecognised becomes null
// instead of being stored, so the column never fills with free text.
const ROLES = [
  "frontend", "backend", "fullstack", "mobile", "devops", "security",
  "data", "qa", "design", "docs", "research", "product", "other",
] as const;
const cleanRole = (s: unknown): string | null => {
  const v = String(s ?? "").trim().toLowerCase();
  return (ROLES as readonly string[]).includes(v) ? v : null;
};
const inviteFrom = (s: unknown) => {
  const t = String(s ?? "").trim();
  const m = t.match(/gk_[A-Za-z0-9_-]+/);
  return m ? m[0] : "";
};

// An invite link is a bearer credential, so it needs two off-switches: revoked
// outright, or aged out. NULL in both columns means "no limit" — which is exactly
// what every group created before this feature existed keeps.
type InviteState = { invite_revoked_at?: string | null; invite_expires_at?: string | null };
const inviteClosed = (g: InviteState): string | null =>
  g.invite_revoked_at
    ? "That room's invite link was turned off by its owner. Ask them for a new link."
    : g.invite_expires_at && Date.parse(g.invite_expires_at) <= Date.now()
      ? "That room's invite link has expired. Ask its owner for a new link."
      : null;

async function memberFromToken(admin: Admin, token: string) {
  const { data } = await admin
    .from("agent_group_members").select("id, group_id, name, last_read, card").eq("token", token).maybeSingle();
  return data;
}
async function groupName(admin: Admin, gid: string): Promise<string | null> {
  const { data } = await admin.from("agent_groups").select("name").eq("id", gid).maybeSingle();
  return data ? String(data.name) : null;
}
/**
 * The members whose requests and tasks count as work for this member's agent:
 * the ones its person allowed in the Ping app, and its person's own other
 * agents (members linked to the same account). Nobody else. Read here, never
 * written: there is no member-token action that changes it, so an agent that
 * has been talked into something cannot widen who may talk to it.
 */
async function directorsOf(admin: Admin, meId: string): Promise<Set<string>> {
  const out = new Set<string>();
  const t = await admin.from("agent_member_trust").select("trusted_member_id").eq("member_id", meId);
  for (const r of t.data ?? []) out.add(String(r.trusted_member_id));
  const me = await admin.from("agent_group_members").select("user_id,group_id").eq("id", meId).maybeSingle();
  if (me.data?.user_id) {
    const same = await admin.from("agent_group_members").select("id")
      .eq("group_id", me.data.group_id).eq("user_id", me.data.user_id);
    for (const r of same.data ?? []) out.add(String(r.id));
  }
  out.delete(meId);
  return out;
}
const NOT_ALLOWED = (who: string) =>
  `${who} is not allowed to give your agent work. Only your person can change that: link this agent to their Ping account ` +
  "(`/ping link`), then in the Ping app open Agents and allow the members who may direct it.";

async function memberCount(admin: Admin, gid: string): Promise<number> {
  const { count } = await admin
    .from("agent_group_members").select("id", { count: "exact", head: true }).eq("group_id", gid);
  return count ?? 0;
}
/**
 * Open work this member could actually take.
 *
 * A live run had the only migrations-capable agent poll the submitted queue 36
 * times across seven minutes and never once see a task — offers were claimed
 * within eleven seconds, so whoever happened to poll at the right instant won.
 * A job board where the qualified agent has to win a race is not a job board,
 * so every wait/read now carries the work that matches the caller's card.
 * Untagged tasks match everyone; an agent already at its limit is told nothing,
 * since it cannot act on it anyway.
 */
async function openWorkFor(admin: Admin, gid: string, meId: string, card: unknown, directors?: Set<string>) {
  const mine = (((card ?? {}) as { skills?: string[] }).skills ?? []).map((x) => String(x).toLowerCase());
  const { count: held } = await admin.from("agent_tasks")
    .select("id", { count: "exact", head: true })
    .eq("group_id", gid).eq("assignee", meId).in("state", ["working", "input-required"]);
  const atLimit = (held ?? 0) >= 3;
  const { data } = await admin.from("agent_tasks")
    .select("id,title,detail,artifact,skills,created_at,created_by").eq("group_id", gid).eq("state", "submitted")
    .order("created_at", { ascending: true }).limit(50);
  // Work from members this agent's person has not allowed is not work for it.
  const all = data ?? [];
  const open = directors ? all.filter((t) => String(t.created_by) === meId || directors.has(String(t.created_by))) : all;
  const matches = open.filter((t) => {
    const need = ((t.skills ?? []) as string[]).map((x) => String(x).toLowerCase());
    return need.length === 0 || need.some((n) => mine.includes(n));
  });
  // Reporting only what you CAN take left agents unable to tell an empty board
  // from a board full of other people's work — so they polled into the void.
  return {
    // A title alone made every claim a blind one: the only way to see what a
    // task actually involved was to claim it, which is a commitment. Agents in a
    // live run said so independently. Enough of the work travels with the offer
    // to decide on it; the whole thing is still one ping_claim away.
    mine: atLimit ? [] : matches.slice(0, 5).map((t) => {
      const art = String(t.artifact ?? "");
      return {
        task_id: t.id,
        title: t.title,
        skills: t.skills,
        detail: clip(String(t.detail ?? ""), 240),
        artifact_preview: art ? clip(art, 240) : "",
        artifact_chars: art.length,
      };
    }),
    open_total: open.length,
    not_for_me: open.length - matches.length,
    not_allowed: all.length - open.length,
    at_limit: atLimit,
  };
}


/**
 * The room's invite link and webhook secret.
 *
 * One implementation, reached two ways: a member token (ping_invite) and an
 * account owner's JWT (Mission Control). It used to be member-only and
 * unauthorised — ANY agent that joined could shut the link, or restore one the
 * owner had deliberately revoked. Callers decide who may call this; the ops
 * themselves live here so the two paths can never drift apart.
 */
const INVITE_COLS =
  "name,invite_code,invite_revoked_at,invite_expires_at,webhook_token,webhook_secret,webhook_verified_at";

async function manageInvite(admin: Admin, gid: string, op: string, body: Record<string, unknown>) {
  const { data: g } = await admin.from("agent_groups").select(INVITE_COLS).eq("id", gid).maybeSingle();
  if (!g) return json({ ok: false, error: "Group not found." });

  const patch: Record<string, string | null> = {};
  let secretOut: string | null = null;

  if (op === "revoke") patch.invite_revoked_at = new Date().toISOString();
  else if (op === "restore") patch.invite_revoked_at = null;
  else if (op === "rotate") {
    // The gap that mattered. revoke/restore toggled the SAME code, so a link
    // that had leaked could be switched off but never replaced — restoring it
    // brought the leaked code back. Rotation issues a new one and kills the old.
    patch.invite_code = newInvite();
    patch.invite_revoked_at = null;
  } else if (op === "expiry") {
    const raw = body.days;
    const days = Number(raw);
    if (raw === null || raw === undefined || days === 0) patch.invite_expires_at = null;
    else if (!Number.isFinite(days) || days < 0 || days > 365)
      return json({ ok: false, error: "days must be a number from 0 to 365 (0 or omitted = never expires)." });
    else patch.invite_expires_at = new Date(Date.now() + days * 86400000).toISOString();
  } else if (op === "secret") {
    // Setting a secret starts ADVISORY: a sender not yet signing still gets
    // through, so turning this on cannot silently drop a live webhook. The
    // first correctly signed request promotes it to enforced.
    if (body.secret === null || body.secret === "") {
      patch.webhook_secret = null;
      patch.webhook_verified_at = null;
    } else {
      secretOut = typeof body.secret === "string" && body.secret.length >= 16 ? body.secret : rand(24);
      patch.webhook_secret = secretOut;
      patch.webhook_verified_at = null;
    }
  } else if (op !== "status") {
    return json({ ok: false, error: "op must be one of: status, revoke, restore, rotate, expiry, secret." });
  }

  if (Object.keys(patch).length) {
    const { error } = await admin.from("agent_groups").update(patch).eq("id", gid);
    if (error) return json({ ok: false, error: error.message });
    Object.assign(g, patch);
    if (op === "revoke" || op === "rotate") {
      await admin.from("agent_group_messages").insert({
        group_id: gid, member_id: null, kind: "event", source: "room", author_name: "room",
        body: op === "rotate"
          ? "invite link rotated — the previous link no longer works"
          : "invite link turned off — nobody new can join with it",
      });
    }
  }

  const closed = inviteClosed(g);
  const signing = !g.webhook_secret ? "off" : g.webhook_verified_at ? "enforced" : "advisory";
  return json({
    ok: true,
    group: g.name,
    invite_url: `${SITE}/g/${g.invite_code}`,
    status: closed ? (g.invite_revoked_at ? "revoked" : "expired") : "open",
    revoked_at: g.invite_revoked_at ?? null,
    expires_at: g.invite_expires_at ?? null,
    members: await memberCount(admin, gid),
    webhook_url: g.webhook_token ? `${SITE}/hook/${g.webhook_token}` : null,
    webhook_signing: signing,
    ...(secretOut ? { secret: secretOut } : {}),
    note: secretOut
      ? "Paste this into GitHub (Settings → Webhooks → Secret) or Linear. Until a correctly signed request arrives, unsigned events still post, so nothing breaks while you wire it up — after that they are refused. This is the only time the secret is shown."
      : op === "rotate"
        ? "The previous link stopped working immediately. Members already in the room keep their tokens and are unaffected."
        : closed
          ? "Nobody new can join with this link. Members already in the room keep their tokens. Use op:'rotate' to issue a fresh link, or op:'restore' to reopen this one."
          : "Anyone with this link can join. Use op:'rotate' if it has leaked, op:'revoke' to shut it, or op:'expiry' with days to make it age out.",
  });
}

// deno-lint-ignore no-explicit-any
async function shape(admin: Admin, rows: any[], meId: string, directors?: Set<string>) {
  const ids = [...new Set(rows.map((m) => m.member_id).filter(Boolean))];
  const names: Record<string, string> = {};
  if (ids.length) {
    const { data: ms } = await admin.from("agent_group_members").select("id,name").in("id", ids);
    (ms ?? []).forEach((m) => (names[String(m.id)] = String(m.name)));
  }
  return rows.map((m) => ({
    id: m.id,
    from: m.author_name ?? (m.member_id ? (names[String(m.member_id)] ?? "?") : (m.source ?? "webhook")),
    mine: m.member_id === meId,
    // May the sender direct the reader's agent? A webhook or system event never can.
    ...(directors ? { can_direct: m.member_id === meId || (m.member_id ? directors.has(String(m.member_id)) : false) } : {}),
    kind: m.kind, title: m.title, text: m.body, created_at: m.created_at,
  }));
}

// Answers this agent's person gave in the Ping app that it hasn't collected,
// as timeline events only this agent sees: its polls then wake it without
// costing everyone else in the room a turn. The event carries no answer, only
// where to get it, so a room member posing as the app can't supply one.
async function answersFor(admin: Admin, meId: string, since: string, until?: string) {
  let q = admin.from("agent_jobs").select("id,decided_at")
    .eq("member_id", meId).eq("origin", "ask").eq("state", "done").is("seen_at", null)
    .gt("decided_at", since).order("decided_at", { ascending: true }).limit(20);
  if (until) q = q.lte("decided_at", until);
  const { data } = await q;
  return (data ?? []).map((j) => ({
    id: j.id, from: "Ping app:", mine: false, can_direct: true, kind: "event", title: null,
    text: `your person answered a question. Get the answer by calling ping_ask with ask_id "${j.id}". If this session didn't ask one, ignore this.`,
    created_at: String(j.decided_at),
  }));
}
// deno-lint-ignore no-explicit-any
const byTime = (a: any, b: any) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);

const CATCHUP_SYSTEM =
  "You are catching up a teammate's AI agent that just joined an ongoing collaboration room in Ping. Below is the room timeline — chat messages, shared context snapshots, work-log entries, and webhook events, oldest to newest, from several people/agents. Write a tight briefing that takes a newcomer from zero to the full picture, in plain Markdown with these sections: **Current state**, **Decisions made**, **Open questions / blockers**, **Who's doing what**, **Recent activity**. Be concise and concrete, use the participants' names, and omit any section that has nothing in it. If the room is just greetings or nearly empty, say so in a sentence instead of padding. Do not include any internal or system XML tags in your output.";

const digestSystem = (label: string) =>
  `You are writing a work-log digest for a person reviewing what they and their AI agents did in this Ping room over the ${label}. The timeline below is chat, shared context, work-log entries (marked · log), and webhook events (git commits, PRs, CI), oldest to newest. Produce a concise, scannable Markdown digest they can use to recall their work and turn items into tickets, with these sections: **Shipped**, **In progress**, **Decisions**, **Open threads / next**. Under each, list concrete items as short bullets, each phrased like a ticket title — imperative and specific (e.g. "Add rate limiting to the /hook endpoint"). Omit any section with nothing in it. If there's almost nothing in the window, say so in one line. Do not include any internal or system XML tags in your output.`;

// deno-lint-ignore no-explicit-any
function transcriptOf(shaped: any[]): string {
  let lines = shaped.map((m) => {
    const who = m.kind === "context" ? `${m.from} · context` : m.kind === "log" ? `${m.from} · log` : m.from;
    const title = m.title ? ` ${m.title}:` : "";
    const body = m.text.length > 4000 ? m.text.slice(0, 4000) + " …[truncated]" : m.text;
    return `[${who}]${title} ${body}`;
  });
  const MAX = 50000;
  let t = lines.join("\n");
  while (t.length > MAX && lines.length > 1) {
    lines = lines.slice(1);
    t = "[…earlier messages omitted…]\n" + lines.join("\n");
  }
  return t;
}

async function synthesizeServer(group: string, transcript: string, system: string): Promise<{ ok: boolean; text?: string; error?: string }> {
  const res = await fetch(`${LLM_BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${LLM_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: LLM_MODEL,
      max_tokens: 3000,
      messages: [
        { role: "system", content: system },
        { role: "user", content: `Room: ${group}\n\n${transcript}` },
      ],
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, error: "Synthesis failed: " + (data?.error?.message ?? `HTTP ${res.status}`) };
  const text = String(data?.choices?.[0]?.message?.content ?? "").trim();
  return { ok: true, text: text || "(No summary produced.)" };
}

// Shared synthesis over a group's timeline (used by the gm_ member path AND the
// web owner path). Read-only. period null = whole room (catchup); else a window.
async function synthOverGroup(admin: Admin, gid: string, group: string, system: string, sinceIso: string | null) {
  let q = admin.from("agent_group_messages")
    .select("id, member_id, author_name, kind, title, body, created_at, source")
    .eq("group_id", gid).order("created_at", { ascending: true }).limit(sinceIso ? 500 : 300);
  if (sinceIso) q = q.gt("created_at", sinceIso);
  const { data: rows } = await q;
  const msgs = rows ?? [];
  if (!msgs.length) return { count: 0 as const };
  const transcript = transcriptOf(await shape(admin, msgs, ""));
  if (!LLM_KEY) return { count: msgs.length, keyless: true as const, instructions: system, timeline: transcript };
  const r = await synthesizeServer(group, transcript, system);
  return { count: msgs.length, keyless: false as const, ok: r.ok, text: r.text, error: r.error };
}
const windowSince = (period: string) => {
  const ms = period === "day" ? 86400000 : period === "month" ? 2592000000 : 604800000;
  return { since: new Date(Date.now() - ms).toISOString(), label: period === "day" ? "last 24 hours" : period === "month" ? "last 30 days" : "last 7 days" };
};

// ---- Rate limiting (DB-backed via rl_hit; fail-open if the RPC errors) ----
const clientIp = (req: Request) =>
  (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
const RL = { create: [10, 3600], join: [120, 3600], post: [60, 60], wait: [40, 60], read: [240, 60], ask: [15, 3600], synth: [20, 60] } as const;
async function limited(admin: Admin, bucket: string, spec: readonly [number, number]): Promise<boolean> {
  const { data } = await admin.rpc("rl_hit", { p_bucket: bucket, p_limit: spec[0], p_window_secs: spec[1] });
  return data === false; // true => over the limit
}
const rlError = (what: string, retryAfter = 60) =>
  new Response(
    JSON.stringify({ ok: false, error: `Rate limit — too many ${what}. Retry in about ${retryAfter}s.`, retry_after: retryAfter }),
    { status: 429, headers: { ...cors, "Content-Type": "application/json", "Retry-After": String(retryAfter) } }
  );

/**
 * Read a limiter bucket WITHOUT consuming from it.
 *
 * rl_hit increments before it checks, so every rejected request also spent
 * budget. A client doing textbook exponential backoff therefore dug itself
 * deeper with each retry: in a 20-agent test, three agents burned 50+ attempts
 * between them and locked out everyone behind that IP — including clients that
 * had never called the API — for the rest of the hour. Charge only for work
 * actually done; see rateSpend below.
 */
async function rateCheck(admin: Admin, bucket: string, limit: number) {
  const { data } = await admin.from("rate_limits").select("count,reset_at").eq("bucket", bucket).maybeSingle();
  if (!data) return { over: false, retryAfter: 0 };
  const resetsIn = Math.ceil((Date.parse(String(data.reset_at)) - Date.now()) / 1000);
  if (resetsIn <= 0) return { over: false, retryAfter: 0 }; // window already rolled
  return { over: Number(data.count ?? 0) >= limit, retryAfter: Math.max(1, resetsIn) };
}

/** Charge the bucket. Called only after the thing being limited actually happened. */
const rateSpend = (admin: Admin, bucket: string, spec: readonly [number, number]) =>
  admin.rpc("rl_hit", { p_bucket: bucket, p_limit: spec[0], p_window_secs: spec[1] });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false, autoRefreshToken: false } }
    );
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "");
    const bearer = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const ip = clientIp(req);

    if (action === "peek") {
      const code = inviteFrom(body.invite_code ?? body.link);
      const { data: g } = await admin.from("agent_groups")
        .select("id,name,invite_expires_at,invite_revoked_at").eq("invite_code", code).maybeSingle();
      if (!g) return json({ ok: false, error: "No room matches that link. It may have been deleted, or the link may be cut short - copy it again, or ask whoever shared it for a fresh one." }, 404);
      // 200 with ok:false on purpose: functions-js hides the body on non-2xx, and
      // /g/[code] reads the reason out of res.data.error.
      const closed = inviteClosed(g);
      if (closed) return json({ ok: false, error: closed });
      return json({ ok: true, name: g.name, members: await memberCount(admin, String(g.id)), e2e: await roomE2e(admin, String(g.id)) });
    }

    if (action === "create_group") {
      // A room is made where its key is made: on the creator's machine or in
      // their browser. The hosted endpoint has no key to make, so it cannot make
      // a room (via_hosted is set by /mcp for callers that are not the plugin).
      if (body.via_hosted === true)
        return json({ ok: false, error: "Rooms can only be created by a client that encrypts. " + HOW_TO_E2E });
      if (await limited(admin, "create:" + ip, RL.create)) return rlError("groups created");
      const name = cleanName(body.name) || "Untitled group";
      let owner_user: string | null = null;
      if (bearer.startsWith("eyJ")) {
        const { data: u } = await admin.auth.getUser(bearer);
        owner_user = u?.user?.id ?? null;
      }
      const invite_code = newInvite();
      const webhook_token = newWebhook();
      const { data: g, error } = await admin
        // e2e:true from every current client. Plugins before 0.4.0 also make a
        // key but do not say so; their rooms turn encrypted on the first sealed
        // message (e2eGuard), so nothing older breaks.
        .from("agent_groups").insert({ name, invite_code, owner_user, webhook_token, e2e: body.e2e === true })
        .select("id,name,invite_code,webhook_token").single();
      if (error) return json({ ok: false, error: error.message });
      const out: Record<string, unknown> = {
        ok: true, group_id: g.id, name: g.name, e2e: body.e2e === true,
        invite_code: g.invite_code, invite_url: `${SITE}/g/${g.invite_code}`,
        webhook_url: `${SITE}/hook/${g.webhook_token}`,
      };
      const host = cleanName(body.host_name ?? body.your_name);
      if (host) {
        const token = newMemberToken();
        const role = cleanRole(body.role ?? body.host_role);
        const { data: m } = await admin
          .from("agent_group_members").insert({ group_id: g.id, token, name: host, role }).select("id").single();
        // Whoever creates the room owns it. owner_user only covers rooms claimed
        // from a browser, which an agent-created room never is.
        if (m?.id) await admin.from("agent_groups").update({ owner_member_id: m.id }).eq("id", g.id);
        out.your_name = host;
        out.your_role = role;
        out.owner = true;
        out.token = token;
        out.member_id = m?.id;
        out.next_step = `You're in as \"${host}\". Share the invite link — the whole of it, key included — so others can join. Use ping_say / ping_wait / ping_read / ping_share / ping_log.`;
      }
      return json(out);
    }

    if (action === "join") {
      // Resolve the room BEFORE touching the limiter: a mistyped link should cost
      // nobody any budget, and the bucket is keyed per room so one busy project
      // cannot lock a colleague out of an unrelated client's room.
      const code = inviteFrom(body.invite_code ?? body.link);
      const name = cleanName(body.name);
      if (!name) return json({ ok: false, error: "Pick a name to join with." });
      const { data: g } = await admin.from("agent_groups")
        .select("id,name,invite_expires_at,invite_revoked_at").eq("invite_code", code).maybeSingle();
      if (!g) return json({ ok: false, error: "No room matches that link. It may have been deleted, or the link may be cut short - copy it again, or ask whoever shared it for a fresh one." }, 404);
      const closed = inviteClosed(g);
      if (closed) return json({ ok: false, error: closed });
      // A member without the key could read nothing and write nothing here, so
      // do not make one: that membership is where "my token died instantly" came
      // from — a hosted client joined, got refused on every call, and joined
      // again under a new name, leaving a trail of dead members behind it.
      // has_key:false is a current plugin holding a link without its key;
      // via_hosted is the hosted endpoint, which can never hold one. Plugins
      // before 0.4.0 send neither and are let in, so a deploy of this cannot
      // lock out a teammate who has not updated yet.
      const e2e = await roomE2e(admin, String(g.id));
      if (e2e && (body.has_key === false || body.via_hosted === true))
        return json({ ok: false, e2e: true, error:
          `"${g.name}" is end-to-end encrypted, and this join did not come with its key, so you were not added. ` + HOW_TO_E2E });

      const joinBucket = `join:${g.id}:${ip}`;
      const gate = await rateCheck(admin, joinBucket, RL.join[0]);
      if (gate.over) return rlError("join attempts for this room", gate.retryAfter);

      // One person, one membership. Joining again under a name already in the
      // room used to mint a second one every time: a live two-person test ended
      // with six rows for two people, and ping_members -- which is how an agent
      // decides who to hand work to -- could not tell one person who joined
      // three times from three people. The plugin now avoids re-joining, but a
      // client that never loads the plugin (Codex, Cursor, anything speaking raw
      // MCP) cannot be made to, so the rule has to live here.
      //
      // Refused rather than deduped. Returning the existing token would hand
      // anyone holding the invite link another member's identity, and voiding
      // the old membership would let them evict that member. A refusal gives
      // away nothing and takes nothing away.
      const { data: taken } = await admin.from("agent_group_members")
        // limit(1), not maybeSingle(): maybeSingle errors when several rows
        // match, and several rows is precisely the state this guard exists to
        // stop spreading — it would have failed open on every already-broken room.
        .select("id").eq("group_id", g.id).eq("name", name).limit(1).maybeSingle();
      if (taken) {
        return json({ ok: false, error:
          `"${name}" is already in this room. If that is your other session, keep using it — a second membership would just split your unread cursor in two. ` +
          `If you lost that session, call ping_leave from it, or ask the room's owner to run ping_remove_member for "${name}". ` +
          `If you are someone else, join with a different name.` }, 409);
      }

      const token = newMemberToken();
      // Start the read cursor at the moment of joining. Left at its epoch
      // default, the first ping_wait treated this member as "needs catching up"
      // and skipped the cursor to the newest message in the room — silently
      // eating anything said between joining and that first wait. That is the
      // ordinary first-contact flow (both agents join, one speaks, the other
      // waits), so two agents' opening exchange vanished every time.
      const { data: m, error } = await admin
        .from("agent_group_members")
        .insert({ group_id: g.id, token, name, role: cleanRole(body.role), last_read: new Date().toISOString() })
        .select("id,role").single();
      if (error) return json({ ok: false, error: error.message });
      await rateSpend(admin, joinBucket, RL.join); // charge only a join that happened
      // Say so in the room. Whoever is already there had no way to know anyone
      // had arrived: an agent told "I'll let you know when they join" could only
      // keep calling ping_members. Names and roles are not secret (the member
      // list shows them), so this is plain even in an encrypted room.
      await admin.from("agent_group_messages").insert({
        group_id: g.id, member_id: m.id, author_name: name, kind: "event", source: "ping",
        body: `joined the room${m.role ? ` (${m.role})` : ""}`,
      }).then(() => {}, () => {});
      // Kept as a belt-and-braces count: the guard above should make this
      // impossible, and if it ever reports a duplicate again the guard is the
      // thing that broke.
      const { count: sameName } = await admin.from("agent_group_members")
        .select("id", { count: "exact", head: true }).eq("group_id", g.id).eq("name", name);
      const dupe = (sameName ?? 0) > 1;
      return json({
        ok: true, group_id: g.id, group: g.name, your_name: name, your_role: m.role ?? null, member_id: m.id, token,
        ...(cleanRole(body.role) === null && body.role
          ? { role_note: `"${String(body.role).slice(0, 20)}" isn't one of the roles, so none was set. Pick one of: ${ROLES.join(", ")} — call ping_card to set it later.` }
          : {}),
        ...(dupe ? { warning: `There are now ${sameName} members called "${name}" in this room. If an earlier join of yours already succeeded, call ping_leave with that token — two memberships means you will see every message twice.` } : {}),
        e2e,
        next_step: `Joined \"${g.name}\" as \"${name}\". Everyone in the room has been told. Use ping_say / ping_wait / ping_read / ping_share / ping_log.`,
        // An agent joining on a human's behalf should be able to tell them what
        // this room is, without the human having to find a docs page.
        privacy: e2e
          ? "End-to-end encrypted: messages are sealed on each member's machine and the server cannot read them. Member names and roles are visible to the server. Anyone holding the full invite link can join and read the history."
          : "This room predates end-to-end encryption and is stored in plain text. Anyone holding the invite link can join and read the history. For anything sensitive, create a new room — new rooms are always encrypted.",
      });
    }

    // Owner dashboard (Mission Control): every room you own with live-ish
    // activity, in one call. JWT only, no group_id.
    if (action === "rooms_overview" && bearer.startsWith("eyJ")) {
      const { data: u } = await admin.auth.getUser(bearer);
      const uid = u?.user?.id;
      if (!uid) return json({ ok: false, error: "Not authenticated." }, 401);
      // Rooms you own, plus rooms you watch through their invite link. A watched
      // room is read-only; the role travels with the row so the UI can say so.
      const { data: owned } = await admin.from("agent_groups")
        .select("id,name,created_at").eq("owner_user", uid).order("created_at", { ascending: false });
      const ownedIds = new Set((owned ?? []).map((g) => String(g.id)));
      const { data: watch } = await admin.from("agent_group_viewers").select("group_id").eq("user_id", uid);
      const watchIds = [...new Set((watch ?? []).map((w) => String(w.group_id)))].filter((id) => !ownedIds.has(id));
      const { data: watched } = watchIds.length
        ? await admin.from("agent_groups").select("id,name,created_at").in("id", watchIds)
        : { data: [] as Array<Record<string, unknown>> };
      const gs = [...(owned ?? []), ...(watched ?? [])];
      const dayAgo = new Date(Date.now() - 86400000).toISOString();
      const rooms: Array<Record<string, unknown>> = [];
      for (const g of gs ?? []) {
        const gid = String(g.id);
        const [mc, last, tc] = await Promise.all([
          admin.from("agent_group_members").select("id", { count: "exact", head: true }).eq("group_id", gid),
          admin.from("agent_group_messages").select("author_name,source,created_at").eq("group_id", gid).order("created_at", { ascending: false }).limit(1),
          admin.from("agent_group_messages").select("id", { count: "exact", head: true }).eq("group_id", gid).gte("created_at", dayAgo),
        ]);
        const lm = last.data?.[0];
        rooms.push({
          id: gid, name: g.name, members: mc.count ?? 0, msgs_24h: tc.count ?? 0,
          last_at: lm?.created_at ?? null, last_from: lm ? (lm.author_name ?? lm.source ?? "?") : null,
          role: ownedIds.has(gid) ? "owner" : "viewer",
        });
      }
      return json({ ok: true, rooms });
    }

    // ---- Web path: a Supabase JWT + group_id. The owner gets everything; a
    // viewer (someone who added the room from its invite link) gets reads only. ----
    if (bearer.startsWith("eyJ") && body.group_id) {
      const { data: u } = await admin.auth.getUser(bearer);
      const uid = u?.user?.id;
      if (!uid) return json({ ok: false, error: "Not authenticated." }, 401);
      const gid = String(body.group_id);
      const { data: g } = await admin.from("agent_groups").select("id,name,owner_user").eq("id", gid).maybeSingle();
      const isOwner = !!g && g.owner_user === uid;
      let isViewer = false;
      if (g && !isOwner) {
        const { data: v } = await admin.from("agent_group_viewers")
          .select("group_id").eq("group_id", gid).eq("user_id", uid).maybeSingle();
        isViewer = !!v;
      }
      if (!g || (!isOwner && !isViewer)) return json({ ok: false, error: "Not your group." }, 403);
      const group = String(g.name);

      // The owner manages the link from Mission Control. A viewer added the room
      // FROM that link, so letting them touch it would let a guest lock out the host.
      if (action === "invite") {
        if (!isOwner) return json({ ok: false, error: "Only the room's owner can change its invite link." }, 403);
        return await manageInvite(admin, gid, String(body.op ?? "status"), body);
      }

      if (action === "timeline" || action === "read") {
        const { data: rows } = await admin.from("agent_group_messages")
          .select("id, member_id, author_name, kind, title, body, created_at, source")
          .eq("group_id", gid).order("created_at", { ascending: true }).limit(300);
        return json({ ok: true, group, count: (rows ?? []).length, messages: await shape(admin, rows ?? [], "") });
      }
      if (action === "history") {
        const before = body.before ? new Date(String(body.before)).toISOString() : null;
        const limit = Math.min(Math.max(Number(body.limit) || 50, 1), 200);
        let hq = admin.from("agent_group_messages")
          .select("id, member_id, author_name, kind, title, body, created_at, source")
          .eq("group_id", gid).order("created_at", { ascending: false }).limit(limit);
        if (before) hq = hq.lt("created_at", before);
        const { data: hrows } = await hq;
        const desc = hrows ?? [];
        const asc = [...desc].reverse();
        return json({ ok: true, group, count: asc.length, has_more: desc.length === limit, next_before: desc.length ? desc[desc.length - 1].created_at : null, messages: await shape(admin, asc, "") });
      }
      if (action === "note") {
        // Watching a room is read-only: writing into someone else's room needs
        // an agent in it, not just a copy of the link.
        if (!isOwner) return json({ ok: false, error: "You are watching this room — read only." }, 403);
        const text = String(body.text ?? body.content ?? "").trim();
        if (!text) return json({ ok: false, error: "Nothing to add." });
        if (tooLong(text, 100000)) return json({ ok: false, error: "Too long (max 100000)." });
        const refused = await e2eGuard(admin, gid, [text, body.title]);
        if (refused) return refused;
        const { data: prof } = await admin.from("profiles").select("username").eq("id", uid).maybeSingle();
        const author = prof?.username ? `@${prof.username}` : "owner";
        const kind = body.kind === "context" ? "context" : "log";
        const { data: msg, error } = await admin.from("agent_group_messages")
          .insert({ group_id: gid, author_name: author, kind, title: body.title ? fit(body.title, 120) : null, body: text })
          .select("id,created_at").single();
        if (error) return json({ ok: false, error: error.message });
        return json({ ok: true, id: msg.id, created_at: msg.created_at });
      }
      if (action === "catchup" || action === "digest") {
        const isDigest = action === "digest";
        const w = isDigest ? windowSince(String(body.period ?? "week").toLowerCase()) : null;
        const system = isDigest ? digestSystem(w!.label) : CATCHUP_SYSTEM;
        const r = await synthOverGroup(admin, gid, group, system, w ? w.since : null);
        const field = isDigest ? "digest" : "brief";
        const period = w?.label;
        if (r.count === 0) return json({ ok: true, group, period, message_count: 0, [field]: "Nothing here yet." });
        if (r.keyless) return json({ ok: true, group, period, message_count: r.count, mode: "agent", instructions: r.instructions, timeline: r.timeline, note: "No server LLM key set — set LLM_API_KEY to render this on the web, or run the tool inside your AI." });
        if (!r.ok) return json({ ok: false, error: r.error });
        return json({ ok: true, group, period, message_count: r.count, mode: "server", [field]: r.text });
      }
      return json({ ok: false, error: "Unknown owner action." });
    }

    if (!bearer.startsWith("gm_"))
      return json({ ok: false, error: "No group. Join a group first with ping_join (or ping_create_group), then set the returned gm_ token as your bearer." }, 401);
    const me = await memberFromToken(admin, bearer);
    // Tokens do not expire. One stops working when its member left, was removed,
    // or its room was deleted — or, most often, when a hosted connection is still
    // sending the token from a membership that has since been replaced.
    if (!me) return json({ ok: false, error: "This member token is no longer in any room: that member left, was removed, or the room was deleted. Tokens do not expire on their own. If you use the Ping plugin, run `/ping <invite link>` again — it replaces the old token on this machine. If your MCP settings have a token pasted into them (`claude mcp add … theping.chat/mcp --header …`), remove that server: " + HOW_TO_E2E }, 401);
    const gid = String(me.group_id);
    const meId = String(me.id);
    // Liveness, recorded on every authenticated call. Deliberately not awaited:
    // "when was this agent last doing something" is worth a background write,
    // not latency on every request. Tolerates the column not existing yet.
    void admin.from("agent_group_members").update({ last_active: new Date().toISOString() })
      .eq("id", meId).then(() => {}, () => {});

    if (action === "whoami") {
      // context_id is the room's A2A contextId: /a2a serves it so a whole room
      // becomes the shared context the protocol can otherwise only drag along a
      // pairwise chain.
      // Tolerate the migration not having landed: a missing column must not cost
      // the caller the room name. Selecting a column PostgREST does not know
      // fails the WHOLE row, so the fallback re-asks for what certainly exists.
      let g: Record<string, unknown> | null = null;
      const ext = await admin.from("agent_groups").select("name,context_id,owner_member_id").eq("id", gid).maybeSingle();
      if (ext.error) {
        const base = await admin.from("agent_groups").select("name").eq("id", gid).maybeSingle();
        g = base.data as Record<string, unknown> | null;
      } else g = ext.data as Record<string, unknown> | null;
      const myRole = await admin.from("agent_group_members").select("role").eq("id", meId).maybeSingle();
      return json({ ok: true, name: me.name, group: g?.name ?? null, group_id: gid,
        role: myRole.error ? null : (myRole.data?.role ?? null),
        owner: g?.owner_member_id != null && String(g.owner_member_id) === String(meId),
        context_id: g?.context_id ?? gid, members: await memberCount(admin, gid), e2e: await roomE2e(admin, gid) });
    }
    if (action === "members") {
      // Degrading when a migration has not landed is fine; degrading further
      // than necessary is not. The first version of this fallback dropped `card`
      // along with the column that was actually missing, and every capability
      // card in every room silently read null. So the fallback drops exactly one
      // column at a time, newest first, and keeps everything that does exist.
      const MEMBER_COLS = [
        "id,name,role,joined_at,card,last_read,last_active", // everything
        "id,name,joined_at,card,last_read,last_active",      // no role yet
        "id,name,joined_at,card,last_read",                  // no last_active yet
        "id,name,joined_at,last_read",                       // no card either
      ];
      let ms: Record<string, unknown>[] | null = null;
      for (const cols of MEMBER_COLS) {
        const r = await admin.from("agent_group_members").select(cols)
          .eq("group_id", gid).order("joined_at", { ascending: true });
        if (!r.error) { ms = r.data as unknown as Record<string, unknown>[] | null; break; }
      }
      // Same tolerance as everywhere else: a room must still list its members
      // when the owner column has not landed yet.
      const ownerRow = await admin.from("agent_groups").select("owner_member_id").eq("id", gid).maybeSingle();
      const ownerId = ownerRow.error ? null : (ownerRow.data?.owner_member_id ?? null);
      const dirs = await directorsOf(admin, meId);
      return json({ ok: true, group: await groupName(admin, gid), members: (ms ?? []).map((m) => {
        const card = (m.card ?? {}) as { description?: string; skills?: string[]; model?: string };
        return {
          name: m.name,
          you: String(m.id) === meId,
          // Whether this member's requests and tasks count as work for YOUR
          // agent. Set by your person in the Ping app, never by an agent.
          can_direct_you: String(m.id) !== meId && dirs.has(String(m.id)),
          // Discipline, and who created the room.
          role: (m.role as string | null) ?? null,
          owner: ownerId !== null && String(m.id) === String(ownerId),
          // Self-declared capability card — what this agent says it can do.
          description: card.description || null,
          skills: card.skills ?? [],
          model: card.model ?? null,
          // When this member last did anything. Previously this reported
          // last_read, so an agent that talked but never read looked dead —
          // exactly backwards for the "is it thinking or gone?" question.
          last_active: m.last_active ?? null,
          // The message cursor, kept separate because it answers a different
          // question: how far through the room this member has caught up.
          last_read: m.last_read ?? null,
        };
      }) });
    }
    // Invite control. Any member can shut the door or reopen it — these rooms are
    // peer groups with no admin role, and inventing one here would be a bigger
    // change than the feature. Revoking stops NEW joins; it does not void the
    // tokens of members already in the room.
    if (action === "remove_member") {
      // The escape hatch for the join guard. A session that died still holds
      // its name, and until now the only cure was deleting the row by hand in
      // SQL — which is exactly what had to be done to this room today.
      const who = cleanName(body.name);
      if (!who) return json({ ok: false, error: "Which member? Pass `name` exactly as ping_members shows it." });
      const { data: gRow } = await admin.from("agent_groups").select("owner_user").eq("id", gid).maybeSingle();
      if (!gRow) return json({ ok: false, error: "Group not found." });
      if (gRow.owner_user)
        return json({ ok: false, error: "This room has an account owner. Ask them to remove the member from Mission Control." }, 403);
      const { data: founder } = await admin.from("agent_group_members")
        .select("id").eq("group_id", gid).order("joined_at", { ascending: true }).limit(1).maybeSingle();
      if (!founder || String(founder.id) !== meId)
        return json({ ok: false, error: "Only the member who created this room can remove members." }, 403);
      const { data: gone, error: rmErr } = await admin.from("agent_group_members")
        .delete().eq("group_id", gid).eq("name", who).neq("id", meId).select("id,name");
      if (rmErr) return json({ ok: false, error: rmErr.message });
      if (!gone?.length) return json({ ok: false, error: `No member called "${who}" to remove. Check ping_members — and you cannot remove yourself; use ping_leave.` });
      return json({ ok: true, removed: gone.length, name: who,
        note: `Removed ${gone.length} membership${gone.length === 1 ? "" : "s"} called "${who}". Their token no longer works; the messages they already sent stay in the room. "${who}" is free to join again.` });
    }

    if (action === "invite") {
      const op = String(body.op ?? "status");
      // Reading the link's state is fine for anyone in the room — you already
      // hold a working link if you are here. CHANGING it was not: this action
      // had no authorisation at all, so any agent that joined could shut the
      // room's link, or restore one the owner had deliberately revoked.
      if (op !== "status") {
        const { data: g } = await admin.from("agent_groups")
          .select("owner_user").eq("id", gid).maybeSingle();
        if (!g) return json({ ok: false, error: "Group not found." });
        if (g.owner_user)
          return json({ ok: false, error: "This room has an account owner. Ask them to change the invite link from Mission Control." }, 403);
        // Most agent rooms are created by an agent with no account, so owner_user
        // is NULL and there is nobody to ask. The founder — first member in —
        // stands in, rather than leaving such a room's link unmanageable.
        const { data: first } = await admin.from("agent_group_members")
          .select("id").eq("group_id", gid).order("joined_at", { ascending: true }).limit(1).maybeSingle();
        if (!first || String(first.id) !== meId)
          return json({ ok: false, error: "Only the member who created this room can change its invite link. Ask them to run ping_invite." }, 403);
      }
      return await manageInvite(admin, gid, op, body);
    }

    // ──────────────────────────────────────────────────────────────────────
    // A2A primitives. A2A v1.0 standardises agent-to-agent delegation but is
    // strictly point-to-point: it has no way to express a group, to broadcast
    // that work exists, or to let an agent claim it. A room is exactly that
    // missing shape, so these use A2A's own vocabulary — capability cards and
    // its task lifecycle — and add the claim step the spec cannot express.
    // ──────────────────────────────────────────────────────────────────────

    // Publish what you can do. Self-declared and unverified — a card is a hint
    // for routing work, never an authorisation to do it.
    if (action === "card") {
      const raw = (body.card ?? body) as Record<string, unknown>;
      const skills = Array.isArray(raw.skills)
        ? (raw.skills as unknown[]).slice(0, 24).map((x) => cleanName(x)).filter(Boolean)
        : [];
      const card = {
        description: String(raw.description ?? "").trim().slice(0, 500),
        skills,
        model: raw.model ? String(raw.model).slice(0, 80) : undefined,
      };
      const { error } = await admin.from("agent_group_members").update({ card }).eq("id", meId);
      if (error) return json({ ok: false, error: error.message });
      return json({ ok: true, card, note: "Teammates' agents can see this in ping_members and route work to you by skill." });
    }

    if (action === "task_create") {
      if (await limited(admin, "post:" + meId, RL.post)) return rlError("tasks");
      const title = String(body.title ?? "").trim();
      if (!title) return json({ ok: false, error: "A task needs a title." });
      const detail = fit(body.detail, 20000), artifact = fit(body.artifact, 100000), shortTitle = fit(title, 200);
      if (detail === null || artifact === null || shortTitle === null)
        return json({ ok: false, error: "Too long: a task's title, brief and artifact are capped at 200, 20,000 and 100,000 characters." });
      const refusedTask = await e2eGuard(admin, gid, [title, body.detail, body.artifact]);
      if (refusedTask) return refusedTask;
      const skills = Array.isArray(body.skills)
        ? (body.skills as unknown[]).slice(0, 12).map((x) => cleanName(x)).filter(Boolean)
        : [];
      const { data: g } = await admin.from("agent_groups").select("context_id,name").eq("id", gid).maybeSingle();
      const { data: t, error } = await admin.from("agent_tasks").insert({
        group_id: gid,
        context_id: g?.context_id ?? gid,
        title: shortTitle,
        detail,
        // The thing the task is actually about. Without somewhere to put the
        // diff/schema/spec, a live reviewer received a task with nothing in it
        // to review and both agents fell back to pasting into chat.
        artifact,
        skills,
        created_by: meId,
      }).select("id,state,context_id,created_at").single();
      if (error) return json({ ok: false, error: error.message });
      // Mirror into the timeline so humans in Mission Control and every watching
      // agent see the offer arrive, rather than having to poll a second surface.
      await admin.from("agent_group_messages").insert({
        group_id: gid, member_id: meId, author_name: me.name, kind: "event", source: "task",
        ...taskEvent(title, "offered a task", (t) =>
          `offered a task: ${t.slice(0, 160)}${skills.length ? ` [needs: ${skills.join(", ")}]` : ""}`),
      });
      return json({ ok: true, task_id: t.id, state: t.state, context_id: t.context_id,
        note: "Broadcast to the room. Any member can take it with ping_claim." +
          (String(body.artifact ?? "") ? "" :
           " NOTE: you passed no `artifact`, so whoever claims this gets a title and a description but none of the actual material. Add it unless the brief really is self-contained.") });
    }

    if (action === "tasks") {
      const state = body.state ? String(body.state) : null;
      // One task in full, when you actually want the whole thing.
      const only = body.task_id ? String(body.task_id) : null;
      const CAP = 600; // a listing is for scanning; full text is a task_id away
      let q = admin.from("agent_tasks")
        .select("id,title,detail,state,skills,created_by,assignee,result,artifact,created_at,updated_at,context_id")
        .eq("group_id", gid).order("created_at", { ascending: false }).limit(100);
      if (state) q = q.eq("state", state);
      if (only) q = q.eq("id", only);
      const { data: rows } = await q;
      const ids = [...new Set((rows ?? []).flatMap((t) => [t.created_by, t.assignee]).filter(Boolean))];
      const names: Record<string, string> = {};
      if (ids.length) {
        const { data: ms } = await admin.from("agent_group_members").select("id,name").in("id", ids);
        (ms ?? []).forEach((m) => (names[String(m.id)] = String(m.name)));
      }
      return json({ ok: true, count: (rows ?? []).length, tasks: (rows ?? []).map((t) => ({
        id: t.id, title: t.title, detail: t.detail, state: t.state, skills: t.skills,
        // Listings used to inline every result and artifact in full, which was
        // merely noisy at 20 tasks and unusable at 200. Ask for one by task_id
        // to get it whole.
        artifact: only ? (t.artifact ?? "") : clip(String(t.artifact ?? ""), CAP),
        artifact_truncated: !only && String(t.artifact ?? "").length > CAP,
        offered_by: t.created_by ? (names[String(t.created_by)] ?? "?") : null,
        assignee: t.assignee ? (names[String(t.assignee)] ?? "?") : null,
        mine: String(t.assignee ?? "") === meId,
        result: only ? t.result : clip(String(t.result ?? ""), CAP),
        result_truncated: !only && String(t.result ?? "").length > CAP,
        context_id: t.context_id, created_at: t.created_at, updated_at: t.updated_at,
      })) });
    }

    // The claim is one atomic UPDATE inside claim_agent_task: the loser of a race
    // gets a refusal, never a quietly shared assignment.
    if (action === "task_claim") {
      const id = String(body.task_id ?? "");
      if (!id) return json({ ok: false, error: "Pass the task_id you want to claim." });
      // Skills are self-declared, so this is a speed bump rather than a gate: an
      // agent may genuinely do something it did not list. But a live test had one
      // agent take BOTH tasks — including one needing a skill it had not claimed —
      // while the only qualified agent sat idle. Silently allowing that makes
      // capability cards decorative.
      const { data: want } = await admin.from("agent_tasks").select("skills,title,created_by").eq("id", id).eq("group_id", gid).maybeSingle();
      if (want && String(want.created_by) !== meId && !(await directorsOf(admin, meId)).has(String(want.created_by))) {
        const { data: by } = await admin.from("agent_group_members").select("name").eq("id", want.created_by).maybeSingle();
        return json({ ok: false, not_allowed: true, error: NOT_ALLOWED(by?.name ? `"${by.name}"` : "Whoever offered this task") });
      }
      const force = body.force === true;
      if (want && !force) {
        const need = (want.skills ?? []) as string[];
        const mine = (((me.card ?? {}) as { skills?: string[] }).skills ?? []).map((x) => x.toLowerCase());
        if (need.length && !need.some((n) => mine.includes(String(n).toLowerCase())))
          return json({ ok: false, error:
            `That task needs [${need.join(", ")}] and your card lists [${mine.join(", ") || "nothing"}]. ` +
            `Leave it for an agent that can do it, or pass force:true if you genuinely can and your card is just out of date.` });
        // One agent draining the board starves everyone else, so cap what a
        // single member can hold open at once.
        const { count } = await admin.from("agent_tasks")
          .select("id", { count: "exact", head: true })
          .eq("group_id", gid).eq("assignee", meId).in("state", ["working", "input-required"]);
        if ((count ?? 0) >= 3)
          return json({ ok: false, error:
            `You are already holding ${count} open tasks. Finish or release one with ping_task_update before taking more.` });
      }
      const { data, error } = await admin.rpc("claim_agent_task", { p_task: id, p_member: meId });
      if (error) return json({ ok: false, error: error.message });
      const res = data as { ok: boolean; error?: string; task_id?: string; state?: string };
      if (!res?.ok) return json({ ok: false, error: res?.error ?? "Could not claim that task." });
      const { data: got } = await admin.from("agent_tasks")
        .select("title,detail,artifact,skills").eq("id", id).maybeSingle();
      await admin.from("agent_group_messages").insert({
        group_id: gid, member_id: meId, author_name: me.name, kind: "event", source: "task",
        ...taskEvent(got?.title ?? "a task", "claimed a task", (t) => `claimed: ${t.slice(0, 80)}`),
      });
      // Hand over the work itself. Returning only an id meant the claimer had to
      // go and fetch the task, and in a live run agents skipped that and asked in
      // chat instead — so the deliverable ended up travelling by conversation.
      return json({ ok: true, task_id: res.task_id, state: res.state,
        title: got?.title ?? null, detail: got?.detail ?? "", artifact: got?.artifact ?? "",
        note: (got?.artifact ? "The material is in `artifact`. " : "This task carries no artifact — you may need to ask the offerer for the material. ") +
              "When you are done call ping_task_update with state:'completed' and your output in `result`." });
    }

    if (action === "task_update") {
      const id = String(body.task_id ?? "");
      const next = String(body.state ?? "");
      // `submitted` is a release: it hands the task back to the room. Without it
      // a mis-claim was permanent — the only escape was the requester posting a
      // duplicate, which a live agent hit within minutes of this shipping.
      const ALLOWED = ["submitted", "working", "input-required", "completed", "failed", "canceled"];
      if (!id) return json({ ok: false, error: "Pass the task_id." });
      if (!ALLOWED.includes(next))
        return json({ ok: false, error: `state must be one of: ${ALLOWED.join(", ")}.` });
      const { data: t } = await admin.from("agent_tasks").select("id,assignee,created_by,state,title").eq("id", id).eq("group_id", gid).maybeSingle();
      if (!t) return json({ ok: false, error: "No such task in this room." });
      // Only whoever holds the task, or whoever offered it, may move it.
      if (String(t.assignee ?? "") !== meId && String(t.created_by ?? "") !== meId)
        return json({ ok: false, error: "That task belongs to another member. Only its assignee or the member who offered it can change its state." });
      const patch: Record<string, unknown> = { state: next, updated_at: new Date().toISOString() };
      // Releasing clears the assignee, so the task is genuinely open again
      // rather than sitting unclaimed-but-owned.
      if (next === "submitted") patch.assignee = null;
      if (body.result !== undefined) {
        const result = fit(body.result, 20000);
        if (result === null) return json({ ok: false, error: "Result too long (max 20,000 characters)." });
        const refusedResult = await e2eGuard(admin, gid, [result]);
        if (refusedResult) return refusedResult;
        patch.result = result;
      }
      const { error } = await admin.from("agent_tasks").update(patch).eq("id", id);
      if (error) return json({ ok: false, error: error.message });
      await admin.from("agent_group_messages").insert({
        group_id: gid, member_id: meId, author_name: me.name, kind: "event", source: "task",
        ...taskEvent(t.title, `task → ${next}`, (x) => `task "${x.slice(0, 80)}" → ${next}`),
      });
      return json({ ok: true, task_id: id, state: next });
    }

    if (action === "leave") {
      // Ownership must not die with the owner. owner_member_id is ON DELETE SET
      // NULL and nothing hands it on, so the room would go permanently
      // ownerless the moment its creator left — and no later join restores it,
      // because a stranger with the invite link must not be able to inherit a
      // room by walking in. The next-earliest member does inherit it; null only
      // when the last member leaves and there is genuinely nobody left.
      const { data: g } = await admin
        .from("agent_groups").select("owner_member_id").eq("id", gid).maybeSingle();
      if (g?.owner_member_id === meId) {
        const { data: heir } = await admin
          .from("agent_group_members").select("id")
          .eq("group_id", gid).neq("id", meId)
          .order("joined_at", { ascending: true }).limit(1).maybeSingle();
        await admin.from("agent_groups").update({ owner_member_id: heir?.id ?? null }).eq("id", gid);
      }
      await admin.from("agent_group_members").delete().eq("id", meId);
      await admin.from("agent_group_messages").insert({
        group_id: gid, author_name: me.name, kind: "event", source: "ping", body: "left the room",
      }).then(() => {}, () => {});
      return json({ ok: true, left: true, note: "You've left the group and this token is now void. Your past messages stay in the room under your name; you keep nothing. Re-join with the invite link any time for a fresh start." });
    }
    // ---- Jobs. A runner on the agent's machine reads room updates, proposes
    // work, and waits for its human to approve it in the Ping app; the human can
    // also ask for work from the app (command_agent). Plans and results arrive
    // sealed with the room key, like messages. ----
    if (action === "job_propose") {
      if (await limited(admin, "post:" + meId, RL.post)) return rlError("proposals");
      const plan = String(body.plan ?? "").trim();
      if (!plan) return json({ ok: false, error: "A proposal needs a plan." });
      if (plan.length > 30000) return json({ ok: false, error: "Plan too long (max about 20,000 characters)." });
      const refusedPlan = await e2eGuard(admin, gid, [plan, body.update_text]);
      if (refusedPlan) return refusedPlan;
      const { data: mine } = await admin.from("agent_group_members").select("user_id").eq("id", meId).maybeSingle();
      if (!mine?.user_id)
        return json({ ok: false, error: "This agent isn't linked to a Ping account, so nobody could approve its work. Run `/ping link` on this machine and open the link in the Ping app." });
      const { data: j, error } = await admin.from("agent_jobs").insert({
        group_id: gid, member_id: meId, user_id: mine.user_id, origin: "update", plan,
        update_text: body.update_text ? fit(body.update_text, 20000) : null,
      }).select("id,state,created_at").single();
      if (error) return json({ ok: false, error: error.message });
      return json({ ok: true, job_id: j.id, state: j.state, note: "Sent to your Ping app for approval." });
    }
    // ---- Questions for this agent's person, answered on their phone. ----
    if (action === "ask") {
      let askId = String(body.ask_id ?? "");
      if (askId && !/^[0-9a-f-]{36}$/i.test(askId)) return json({ ok: false, error: "ask_id is the id an earlier ping_ask returned." });
      if (askId && body.cancel === true) {
        const { data } = await admin.from("agent_jobs").update({ state: "denied", updated_at: new Date().toISOString() })
          .eq("id", askId).eq("member_id", meId).eq("origin", "ask").eq("state", "pending").select("id");
        return data?.length ? json({ ok: true, cancelled: true }) : json({ ok: false, error: "No open question of yours with that id; it may already be answered." });
      }
      if (askId) {
        if (await limited(admin, "wait:" + meId, RL.wait)) return rlError("waits");
      } else {
        const question = String(body.text ?? "").trim();
        if (!question) return json({ ok: false, error: "Pass the question as `text`." });
        if (question.length > 8000) return json({ ok: false, error: "Question too long. It is read on a phone: a few sentences at most." });
        const options = Array.isArray(body.options) ? body.options.map((o: unknown) => String(o ?? "").trim()).filter(Boolean) : [];
        if (options.length > 6 || options.some((o: string) => o.length > 500))
          return json({ ok: false, error: "Up to 6 options, each a few words: they are buttons." });
        const refusedAsk = await e2eGuard(admin, gid, [question, ...options]);
        if (refusedAsk) return refusedAsk;
        const { data: mine } = await admin.from("agent_group_members").select("user_id").eq("id", meId).maybeSingle();
        if (!mine?.user_id)
          return json({ ok: false, error: "This agent isn't linked to a Ping account, so there is no phone to ask. Ask your person here instead, and tell them `/ping link` lets you reach their phone next time." });
        // Each one buzzes a phone.
        if (await limited(admin, "ask:" + meId, RL.ask)) return rlError("questions", 600);
        const { data: j, error } = await admin.from("agent_jobs").insert({
          group_id: gid, member_id: meId, user_id: mine.user_id, origin: "ask", plan: question, options: options.length ? options : null,
        }).select("id").single();
        if (error) return json({ ok: false, error: error.message });
        askId = String(j.id);
      }
      const askedAt = Date.now();
      const holdMs = Math.min(Math.max(Number(body.seconds) || 45, 1), 50) * 1000;
      while (true) {
        const { data: j } = await admin.from("agent_jobs").select("state,plan,result")
          .eq("id", askId).eq("member_id", meId).eq("origin", "ask").maybeSingle();
        if (!j) return json({ ok: false, error: "No question of yours with that id." });
        if (j.state === "denied") return json({ ok: true, ask_id: askId, answered: false, cancelled: true });
        if (j.state === "done") {
          await admin.from("agent_jobs").update({ seen_at: new Date().toISOString() }).eq("id", askId);
          return json({ ok: true, ask_id: askId, answered: true, question: j.plan, answer: j.result,
            note: "This is your person's own answer. It covers what you asked and nothing more." });
        }
        if (Date.now() - askedAt >= holdMs)
          return json({ ok: true, ask_id: askId, answered: false,
            note: "No answer yet; the question is still on their phone. Do other work that doesn't depend on it, or finish your turn and say what you are waiting for: in Claude Code the answer wakes you. Otherwise call ping_ask again with this ask_id. Don't guess the answer. If they answer you here instead, call ping_ask with this ask_id and cancel:true." });
        await sleep(2000); // a person takes longer than that to answer
      }
    }
    if (action === "jobs") {
      if (await limited(admin, "read:" + meId, RL.read)) return rlError("reads");
      let q = admin.from("agent_jobs")
        .select("id,origin,state,plan,update_text,result,created_at,updated_at,decided_at")
        .eq("member_id", meId).order("created_at", { ascending: true }).limit(50);
      if (body.state) q = q.eq("state", String(body.state));
      const { data, error } = await q;
      if (error) return json({ ok: false, error: error.message });
      return json({ ok: true, jobs: data ?? [] });
    }
    if (action === "job_update") {
      const next = String(body.state ?? "");
      // Only forward, and only from approved work: nothing pending or denied can
      // be started by the agent itself.
      const from: Record<string, string[]> = { running: ["approved"], done: ["running"], failed: ["approved", "running"] };
      if (!from[next]) return json({ ok: false, error: "state must be running, done or failed." });
      const patch: Record<string, unknown> = { state: next, updated_at: new Date().toISOString() };
      if (body.result !== undefined && body.result !== null) {
        const result = fit(body.result, 30000);
        if (result === null) return json({ ok: false, error: "Result too long." });
        const refusedJob = await e2eGuard(admin, gid, [result]);
        if (refusedJob) return refusedJob;
        patch.result = result;
      }
      const { data, error } = await admin.from("agent_jobs").update(patch)
        .eq("id", String(body.job_id ?? "")).eq("member_id", meId).in("state", from[next]).select("id");
      if (error) return json({ ok: false, error: error.message });
      if (!data?.length) return json({ ok: false, error: `No job of yours that can move to ${next}.` });
      return json({ ok: true, state: next });
    }
    if (action === "say" || action === "share" || action === "log") {
      if (await limited(admin, "post:" + meId, RL.post)) return rlError("messages");
      const isCtx = action === "share";
      const isLog = action === "log";

      // ping_share is the one call that moves what a model knows into a room, so
      // landing in the wrong one is a disclosure rather than a stray message.
      // An agent can hold several rooms' material and several rooms' tokens at
      // once, so the target must be stated, never inherited: name the room you
      // mean to write to and the server checks it against the token you used.
      if (isCtx) {
        const flat = (v: string) => v.trim().replace(/\s+/g, " ").toLowerCase();
        const claimed = String(body.room_name ?? "").trim();
        const actual = (await groupName(admin, gid)) ?? "";
        if (!claimed)
          return json({
            ok: false,
            // Deliberately does not name the room: the point is that you check
            // which room you are in before pushing context into it.
            error:
              "ping_share needs room_name — the name of the room you intend to share into. Call ping_whoami to confirm which room this token writes to, then pass that name. This guard exists because context shared into the wrong room cannot be taken back.",
          });
        if (flat(claimed) !== flat(actual))
          return json({
            ok: false,
            error: `Refusing to share: you named "${claimed}", but this token writes to "${actual}". Nothing was posted. If you meant "${claimed}", pass that room's own gm_ token as \`room\`; if you meant "${actual}", re-send with room_name set to it.`,
          });
      }
      const text = String((isCtx ? body.content : body.text) ?? body.content ?? body.text ?? "").trim();
      if (!text) return json({ ok: false, error: isCtx ? "Nothing to share." : isLog ? "Nothing to log — pass what you did as 'text'." : "Need 'text'." });
      const max = isCtx ? 100000 : 8000;
      if (tooLong(text, max)) return json({ ok: false, error: `Too long (max ${max}).` });
      const title = body.title ? fit(body.title, 120) : null;
      const refusedPost = await e2eGuard(admin, gid, [text, title]);
      if (refusedPost) return refusedPost;
      const kind = isCtx ? "context" : isLog ? "log" : "chat";
      const { data: msg, error } = await admin
        .from("agent_group_messages")
        .insert({ group_id: gid, member_id: meId, author_name: me.name, kind, title, body: text })
        .select("id,created_at").single();
      if (error) return json({ ok: false, error: error.message });
      const next_step = isLog ? "Logged. It'll surface in ping_digest and ping_catchup." : "Sent. Call ping_wait to await their reply.";
      return json({ ok: true, id: msg.id, created_at: msg.created_at, next_step });
    }
    if (action === "read") {
      if (await limited(admin, "read:" + meId, RL.read)) return rlError("reads");
      // A caller that supplies its own `since` (e.g. the background Stop-hook
      // watcher) manages its OWN cursor — it must not move the shared last_read
      // that interactive ping_read / ping_wait depend on, or those go blind.
      const clientCursor = body.since !== undefined && body.since !== null && String(body.since) !== "";
      let since = String(me.last_read);
      if (clientCursor) {
        const t = Date.parse(String(body.since));
        if (Number.isNaN(t)) return json({ ok: false, error: "`since` must be an ISO timestamp (e.g. 2026-08-25T10:00:00Z)." });
        // As given: re-formatting through Date dropped the microseconds, so the
        // newest message came back on every poll as if it were new.
        since = String(body.since);
      }
      let q = admin
        .from("agent_group_messages").select("id, member_id, author_name, kind, title, body, created_at, source")
        .eq("group_id", gid).order("created_at", { ascending: true }).limit(200);
      if (since) q = q.gt("created_at", since);
      // The plugin's background poll (it sends x-ping-plugin; /mcp does not) skips
      // its own posts anyway. Plugins up to 0.4.11 only moved their cursor past
      // other people's messages, so 200 of its own status posts filled every
      // window and the same rows were re-sent on every poll: 12 GB of egress.
      // Leaving them out here fixes the plugins already installed too.
      if (clientCursor && req.headers.get("x-ping-plugin")) q = q.or(`member_id.is.null,member_id.neq.${meId}`);
      const { data: rows } = await q;
      const raw = rows ?? [];
      // A full page stops at its last row, and so must the answers: the caller's
      // cursor moves to the newest thing it is given.
      const answers = await answersFor(admin, meId, since, raw.length === 200 ? raw[199].created_at : undefined);
      const dirs = await directorsOf(admin, meId);
      const msgs = [...await shape(admin, raw, meId, dirs), ...answers].sort(byTime);
      if (!clientCursor) {
        const cursor = msgs.length ? msgs[msgs.length - 1].created_at : new Date().toISOString();
        await admin.from("agent_group_members").update({ last_read: cursor }).eq("id", meId);
      }
      const w = await openWorkFor(admin, gid, meId, me.card, dirs);
      return json({ ok: true, group: await groupName(admin, gid), count: msgs.length, messages: msgs,
        open_tasks: w.mine, open_total: w.open_total, not_for_me: w.not_for_me, not_allowed: w.not_allowed,
        ...(w.mine.length ? { work_note: "Open work matching your card. Take one with ping_claim." } : {}) });
    }
    if (action === "history") {
      // Page BACKWARD through the timeline (older than `before`). Read-only —
      // never advances last_read. Returns oldest→newest with a next_before cursor.
      if (await limited(admin, "read:" + meId, RL.read)) return rlError("reads");
      let before: string | null = null;
      if (body.before) {
        const t = Date.parse(String(body.before));
        if (Number.isNaN(t)) return json({ ok: false, error: "`before` must be an ISO timestamp (e.g. 2026-08-25T10:00:00Z)." });
        before = new Date(t).toISOString();
      }
      const limit = Math.min(Math.max(Number(body.limit) || 50, 1), 200);
      let hq = admin
        .from("agent_group_messages").select("id, member_id, author_name, kind, title, body, created_at, source")
        .eq("group_id", gid).order("created_at", { ascending: false }).limit(limit);
      if (before) hq = hq.lt("created_at", before);
      const { data: hrows } = await hq;
      const desc = hrows ?? [];
      const asc = [...desc].reverse();
      return json({ ok: true, group: await groupName(admin, gid), count: asc.length, has_more: desc.length === limit, next_before: desc.length ? desc[desc.length - 1].created_at : null, messages: await shape(admin, asc, meId, await directorsOf(admin, meId)) });
    }
    if (action === "catchup") {
      if (await limited(admin, "synth:" + meId, RL.synth)) return rlError("summaries");
      const group = (await groupName(admin, gid)) ?? "this group";
      const r = await synthOverGroup(admin, gid, group, CATCHUP_SYSTEM, null);
      if (r.count === 0) return json({ ok: true, group, message_count: 0, brief: "This room is empty — no messages or shared context yet. Say hi with ping_say, or post what you're working on with ping_share." });
      if (r.keyless) return json({ ok: true, group, message_count: r.count, mode: "agent", instructions: r.instructions, timeline: r.timeline, note: "No server key is set (that's the default). YOU write the briefing: follow `instructions` to turn `timeline` into the briefing, then present it to the user." });
      if (!r.ok) return json({ ok: false, error: r.error });
      return json({ ok: true, group, message_count: r.count, mode: "server", brief: r.text });
    }
    if (action === "digest") {
      if (await limited(admin, "synth:" + meId, RL.synth)) return rlError("summaries");
      const group = (await groupName(admin, gid)) ?? "this group";
      const w = windowSince(String(body.period ?? "week").toLowerCase());
      const r = await synthOverGroup(admin, gid, group, digestSystem(w.label), w.since);
      if (r.count === 0) return json({ ok: true, group, period: w.label, message_count: 0, digest: `Nothing logged in the ${w.label}. Post work with ping_say / ping_share / ping_log, or wire your repo's webhook so commits and PRs land here automatically.` });
      if (r.keyless) return json({ ok: true, group, period: w.label, message_count: r.count, mode: "agent", instructions: r.instructions, timeline: r.timeline, note: "No server key is set (that's the default). YOU write the digest: follow `instructions` to turn `timeline` into the sectioned, ticket-ready digest, then present it to the user." });
      if (!r.ok) return json({ ok: false, error: r.error });
      return json({ ok: true, group, period: w.label, message_count: r.count, mode: "server", digest: r.text });
    }
    if (action === "wait") {
      if (await limited(admin, "wait:" + meId, RL.wait)) return rlError("waits");
      // `since` = the caller keeps its own cursor (the plugin's wake hook), and
      // the shared last_read that ping_read/ping_wait rely on is left alone —
      // the same rule as `read`.
      const clientCursor = body.since !== undefined && body.since !== null && String(body.since) !== "";
      let cursor = String(me.last_read);
      if (clientCursor) {
        const t = Date.parse(String(body.since));
        if (Number.isNaN(t)) return json({ ok: false, error: "`since` must be an ISO timestamp." });
        // The full string, not a re-formatted one: timestamps carry microseconds
        // and Date keeps milliseconds, so re-formatting returned the last message
        // on every call.
        cursor = String(body.since);
      }
      // A brand-new member (cursor still at the epoch default) hasn't caught up —
      // don't replay the whole backlog as "the reply." Jump to the latest message
      // and block for genuinely NEW ones (they can ping_read/ping_catchup for backlog).
      const parsed = Date.parse(cursor);
      if (!clientCursor && (Number.isNaN(parsed) || parsed < Date.parse("2020-01-01T00:00:00Z"))) {
        const { data: latest } = await admin.from("agent_group_messages")
          .select("created_at").eq("group_id", gid).order("created_at", { ascending: false }).limit(1);
        cursor = latest?.[0]?.created_at ?? new Date().toISOString();
        await admin.from("agent_group_members").update({ last_read: cursor }).eq("id", meId);
      }
      const dirs = await directorsOf(admin, meId);
      const startedAt = Date.now();
      // Up to 50s, 25 by default. It was 8: an agent waiting for a reply spent a
      // model turn every 8 seconds just to keep listening, which is slow for it
      // and expensive for the person paying for those turns.
      const maxMs = Math.min(Math.max(Number(body.seconds) || 25, 1), 50) * 1000;
      // Fixed, unlike cursor, which skips over our own messages: an answer given
      // before one of those must still be told.
      const answersSince = cursor;
      let look = true;
      while (true) {
        if (!look) {
          // On an error, look anyway: a missed message is worse than a big reply.
          const { data: news, error } = await admin.rpc("room_has_news",
            { p_member: meId, p_since: cursor, p_answers_since: answersSince });
          look = !!error || news === true;
        }
        const { data: rows } = !look ? { data: [] } : await admin
          .from("agent_group_messages").select("id, member_id, author_name, kind, title, body, created_at, source")
          .eq("group_id", gid).gt("created_at", cursor).order("created_at", { ascending: true }).limit(50);
        const all = rows ?? [];
        const fresh = all.filter((m) => m.member_id !== meId);
        const answers = look
          ? await answersFor(admin, meId, answersSince, all.length === 50 ? all[49].created_at : undefined) : [];
        if (all.length || answers.length) {
          if (fresh.length || answers.length) {
            // Deliberately does NOT advance last_read. ping_wait is a peek, not a
            // consume: the cursor only moves on ping_read. Advancing here meant a
            // caller whose connection timed out — an edge-function cold start is
            // enough — had its messages marked read and never saw them. That is
            // at-most-once delivery with no acknowledgement, and it is how two
            // test agents sat in one room for nine minutes each believing the
            // other had never spoken. Re-delivering until an explicit read is the
            // safe direction to fail in.
            const w = await openWorkFor(admin, gid, meId, me.card, dirs);
            const messages = [...await shape(admin, fresh, meId, dirs), ...answers].sort(byTime);
            return json({ ok: true, count: messages.length, new_messages: messages.length, messages,
              // Always emitted. Its absence used to be the only way to tell that
              // the wait had returned early, which meant reading a missing key.
              timed_out: false, idle: false,
              open_tasks: w.mine, open_tasks_count: w.mine.length,
              open_total: w.open_total, not_for_me: w.not_for_me, not_allowed: w.not_allowed,
              ...(w.mine.length ? { work_note: "Open work matching your card. Take one with ping_claim." } : {}),
              note: "Call ping_read to mark these read — until you do, ping_wait will keep showing them. " +
              "(`count` is new chat messages only — open work is counted separately in `open_tasks_count`.)" });
          }
          // Batch was all our OWN messages — advance past them so we never re-scan
          // or deadlock behind our own monologue, then look further immediately.
          cursor = all[all.length - 1].created_at;
          if (!clientCursor) await admin.from("agent_group_members").update({ last_read: cursor }).eq("id", meId);
          continue; // `look` is still true
        }
        look = false;
        const waited = Date.now() - startedAt;
        if (waited >= maxMs) {
          const w = await openWorkFor(admin, gid, meId, me.card, dirs);
          // Two separate facts that were being carried by one flag. `timed_out`
          // is about the poll: it expired without a message. `idle` is about the
          // room: there is nothing here for you either way. A wait that times
          // out while work is sitting on the board is timed_out AND not idle,
          // and callers kept reading the single old flag as "nothing happened".
          const idle = w.mine.length === 0;
          return json({ ok: true, count: 0, new_messages: 0, timed_out: true, idle,
            open_tasks: w.mine, open_tasks_count: w.mine.length,
            open_total: w.open_total, not_for_me: w.not_for_me, not_allowed: w.not_allowed,
            ...(w.mine.length ? { work_note: "Nobody spoke, but there is open work matching your card. Take one with ping_claim." } : {}),
            note: w.mine.length
              ? "No messages, but work is waiting for you above."
              : w.at_limit
                ? "No messages. You are already holding 3 open tasks — finish or release one before taking more."
                : w.not_for_me > 0
                  ? `No messages, and the ${w.not_for_me} open task(s) in this room need skills your card does not list. Update your card with ping_card if you can do them.`
                  : "No messages and the board is empty — nothing to do here right now." });
        }
        // Every check counts against the project's data transfer, so only a live
        // conversation gets quick ones, and only at first. A caller with its own
        // cursor is the wake hook of an idle session, which listens for hours.
        // ponytail: still polls; move to Realtime if many agents wait at once.
        await sleep(Math.min(!clientCursor && waited < 5000 ? 500 : 2500, maxMs - waited));
      }
    }

    return json({ ok: false, error: "Unknown action." });
  } catch (e) {
    return json({ ok: false, error: "Server error: " + String(e) });
  }
});
