"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { cleanText } from "@/lib/profanity";
import { receiptsOn, type Profile } from "@/hooks/useProfile";
import type { Reaction } from "@/hooks/useDM";
import { encryptGroup, decryptGroup, epochOf } from "@/lib/crypto";
import { ensureGroupKeys, PING_HQ, type GroupKeys } from "@/lib/groupKeys";

export type GMsg = {
  id: string;
  mine: boolean;
  senderName: string; // @handle of the author (for labels on group bubbles)
  body: string;
  created_at: string;
  reply?: { author: string; snippet: string } | null;
  reactions: Reaction[];
  pollId?: string | null;
  edited?: boolean; // the sender changed the text after sending
};
type Status = "loading" | "ready" | "denied";

const setReaction = (list: Reaction[], mine: boolean, emoji: string | null): Reaction[] => {
  const others = list.filter((r) => r.mine !== mine);
  return emoji ? [...others, { emoji, mine }] : others;
};

/**
 * A group thread. History from `messages` (group_id set, members-only via RLS);
 * live delivery + typing + presence ride a shared `group:<id>` broadcast channel.
 * Text + reactions + replies only (media/voice are 1:1-only for now).
 *
 * Bodies are end-to-end encrypted with the group key (see lib/groupKeys). A
 * group that predates E2E gets a key minted the next time its creator opens it,
 * so everything sent from then on is encrypted while the old plaintext history
 * still renders. Ping HQ is the deliberate exception — it is joined server-side
 * with no member present to seal a key, so it stays a plaintext room.
 */
export function useGroup(profile: Profile | null, groupId: string) {
  const me = profile?.id ?? null;
  const [status, setStatus] = useState<Status>("loading");
  const [name, setName] = useState("");
  const [memberCount, setMemberCount] = useState(0);
  const [onlineCount, setOnlineCount] = useState(1);
  const [typingName, setTypingName] = useState<string | null>(null);
  const [messages, setMessages] = useState<GMsg[]>([]);
  const [groupKeys, setGroupKeys] = useState<GroupKeys | null>(null); // exposed for <Poll>

  const channel = useRef<RealtimeChannel | null>(null);
  const names = useRef<Record<string, string>>({}); // id -> @handle
  const msgsRef = useRef<GMsg[]>([]);
  const typingSent = useRef(0);
  const typingClear = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gkeys = useRef<GroupKeys | null>(null); // per-epoch group keys, null = plaintext group
  // Who has read up to when, by member id, with their handle. Only filled
  // while my own read receipts are on, and never in Ping HQ, where a "seen by"
  // list would show every account in the app who is active. Someone who has
  // left the group has no handle here and is not counted.
  const [reads, setReads] = useState<Record<string, { at: string; name?: string }>>({});
  const receipts = useRef(true);
  const shareReads = groupId !== PING_HQ;
  useEffect(() => {
    msgsRef.current = messages;
  }, [messages]);

  const label = useCallback((id: string) => names.current[id] ?? "someone", []);

  // Encrypted rows need the group key; without it we show a lock rather than
  // leaking the ciphertext into the bubble.
  const plain = useCallback((raw: string, enc: boolean) => {
    if (!enc) return raw;
    return decryptGroup(raw, gkeys.current?.keys.get(epochOf(raw))) || "\u{1F512} Encrypted";
  }, []);

  // Seal a body with the current group key; plaintext only in an unkeyed group.
  const seal = useCallback((body: string): { stored: string; enc: boolean } => {
    const ep = gkeys.current?.current ?? null;
    const k = ep === null ? null : gkeys.current!.keys.get(ep);
    return k ? { stored: encryptGroup(body, k, ep!), enc: true } : { stored: body, enc: false };
  }, []);

  // Record that I've read the group up to now, and tell the room live. The
  // row is kept even with receipts off (unread badges can use it); the policy
  // on group_reads hides it from everyone else then, and nothing is broadcast.
  // ponytail: one upsert per message that arrives while the group is open;
  // throttle it if busy rooms make that noticeable.
  const markRead = useCallback(async () => {
    if (!me || !shareReads) return;
    const at = new Date().toISOString();
    await supabase.from("group_reads").upsert({ group_id: groupId, user_id: me, last_read: at }, { onConflict: "group_id,user_id" });
    if (receipts.current) channel.current?.send({ type: "broadcast", event: "seen", payload: { sender: me, at } });
  }, [me, groupId, shareReads]);

  useEffect(() => {
    if (!me || !groupId) return;
    let cancelled = false;

    (async () => {
      const { data: g } = await supabase.from("groups").select("name,created_by").eq("id", groupId).maybeSingle();
      if (cancelled) return;
      if (!g) {
        setStatus("denied"); // not a member (RLS) or missing
        return;
      }
      setName(String(g.name));

      const { data: gm } = await supabase.from("group_members").select("user_id").eq("group_id", groupId);
      const ids = (gm ?? []).map((r) => String(r.user_id));
      setMemberCount(ids.length);
      const { data: profs } = await supabase.from("profiles").select("id,username").in("id", ids.length ? ids : [me]);
      const map: Record<string, string> = {};
      (profs ?? []).forEach((p) => (map[String(p.id)] = String(p.username)));
      names.current = map;

      // Must land before history is decoded — `plain` needs it.
      gkeys.current = await ensureGroupKeys(groupId, me, g.created_by ? String(g.created_by) : null, ids);
      if (cancelled) return;
      setGroupKeys(gkeys.current);

      const { data: hist } = await supabase
        .from("messages")
        .select("id,sender,body,reply_to,created_at,poll_id,enc,edited_at")
        .eq("group_id", groupId)
        .order("created_at", { ascending: true })
        .limit(300);
      if (cancelled) return;
      const rows = hist ?? [];
      const byId = new Map(rows.map((r) => [String(r.id), r]));

      const ids2 = rows.map((r) => String(r.id));
      const reactMap = new Map<string, Reaction[]>();
      if (ids2.length) {
        const { data: reacts } = await supabase
          .from("message_reactions")
          .select("message_id,user_id,emoji")
          .in("message_id", ids2);
        (reacts ?? []).forEach((r) => {
          const k = String(r.message_id);
          const l = reactMap.get(k) ?? [];
          l.push({ emoji: String(r.emoji), mine: String(r.user_id) === me });
          reactMap.set(k, l);
        });
      }

      setMessages(
        rows.map((m) => {
          const parent = m.reply_to ? byId.get(String(m.reply_to)) : null;
          return {
            id: String(m.id),
            mine: m.sender === me,
            senderName: label(String(m.sender)),
            body: cleanText(plain(String(m.body ?? ""), Boolean(m.enc))),
            created_at: String(m.created_at),
            reply: parent
              ? {
                  author: parent.sender === me ? "You" : `@${label(String(parent.sender))}`,
                  snippet: cleanText(plain(String(parent.body ?? ""), Boolean(parent.enc))).slice(0, 80),
                }
              : null,
            reactions: reactMap.get(String(m.id)) ?? [],
            pollId: m.poll_id ? String(m.poll_id) : null,
            edited: Boolean(m.edited_at),
          };
        })
      );
      setStatus("ready");

      receipts.current = await receiptsOn(me);
      if (shareReads && receipts.current) {
        const { data: rr } = await supabase.from("group_reads").select("user_id,last_read").eq("group_id", groupId);
        if (cancelled) return;
        setReads(
          Object.fromEntries((rr ?? []).map((r) => [String(r.user_id), { at: String(r.last_read), name: names.current[String(r.user_id)] }]))
        );
      }

      const ch = supabase.channel(`group:${groupId}`, { config: { presence: { key: me } } });
      ch.on("broadcast", { event: "msg" }, ({ payload }) => {
        if (payload?.sender === me) return;
        setTypingName(null);
        setMessages((m) => [
          ...m,
          {
            id: String(payload.id),
            mine: false,
            senderName: label(String(payload.sender)),
            body: cleanText(plain(String(payload.body ?? ""), Boolean(payload.enc))),
            created_at: String(payload.created_at),
            reply: payload?.reply ?? null,
            reactions: [],
            pollId: payload?.pollId ?? null,
          },
        ]);
        if (document.visibilityState === "visible") markRead();
      })
        .on("broadcast", { event: "seen" }, ({ payload }) => {
          if (payload?.sender === me || !payload?.at || !receipts.current) return;
          const id = String(payload.sender);
          setReads((r) => ({ ...r, [id]: { at: String(payload.at), name: names.current[id] } }));
        })
        // Someone fixed a message. The new text comes from the database, where
        // only its sender could change it, not from the broadcast.
        .on("broadcast", { event: "edit" }, async ({ payload }) => {
          const id = String(payload?.id ?? "");
          if (!id || payload?.sender === me) return;
          const { data: row } = await supabase.from("messages").select("body,enc,edited_at").eq("id", id).maybeSingle();
          if (!row?.edited_at) return;
          const text = cleanText(plain(String(row.body ?? ""), Boolean(row.enc)));
          setMessages((list) => list.map((m) => (m.id === id ? { ...m, body: text, edited: true } : m)));
        })
        .on("broadcast", { event: "react" }, ({ payload }) => {
          if (payload?.sender === me) return;
          const emoji = payload?.emoji ? String(payload.emoji) : null;
          setMessages((list) =>
            list.map((m) => (m.id === String(payload?.messageId) ? { ...m, reactions: setReaction(m.reactions, false, emoji) } : m))
          );
        })
        .on("broadcast", { event: "typing" }, ({ payload }) => {
          if (payload?.sender === me) return;
          setTypingName(payload?.typing ? String(payload?.name ?? "someone") : null);
        })
        .on("broadcast", { event: "del" }, ({ payload }) => {
          const id = String(payload?.id ?? "");
          setMessages((m) => m.filter((x) => x.id !== id));
        })
        .on("presence", { event: "sync" }, () => setOnlineCount(Object.keys(ch.presenceState()).length))
        .subscribe((s) => {
          if (s === "SUBSCRIBED") {
            ch.track({ id: me });
            markRead();
          }
        });
      channel.current = ch;
    })();

    return () => {
      cancelled = true;
      if (channel.current) {
        supabase.removeChannel(channel.current);
        channel.current = null;
      }
    };
  }, [me, groupId, label, plain, markRead, shareReads]);

  // Coming back to the tab counts as reading what arrived meanwhile.
  useEffect(() => {
    const onVisible = () => document.visibilityState === "visible" && markRead();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [markRead]);

  // The members, other than me, who have read up to my latest message.
  const seenBy = useMemo(() => {
    const last = messages[messages.length - 1];
    if (!last?.mine) return [];
    const at = new Date(last.created_at).getTime();
    return Object.entries(reads)
      .filter(([id, r]) => id !== me && r.name && new Date(r.at).getTime() >= at)
      .map(([, r]) => r.name as string);
  }, [messages, reads, me]);

  const send = useCallback(
    async (text: string, replyToId?: string | null) => {
      const body = text.trim();
      if (!body || !me) return;
      const parent = replyToId ? msgsRef.current.find((m) => m.id === replyToId) : null;
      const reply = parent
        ? { author: parent.mine ? "You" : `@${parent.senderName}`, snippet: parent.body.slice(0, 80) }
        : null;
      const { stored, enc } = seal(body); // ciphertext once the group is keyed
      const { data, error } = await supabase
        .from("messages")
        .insert({ sender: me, group_id: groupId, body: stored, enc, reply_to: replyToId ?? null })
        .select()
        .single();
      if (error || !data) return;
      const myName = names.current[me] ?? "you";
      setMessages((m) => [
        ...m,
        {
          id: String(data.id),
          mine: true,
          senderName: myName,
          body: cleanText(body),
          created_at: String(data.created_at),
          reply,
          reactions: [],
        },
      ]);
      channel.current?.send({
        type: "broadcast",
        event: "msg",
        // The broadcast carries the same ciphertext — Realtime relays it, it
        // does not get to read it.
        payload: { id: data.id, sender: me, body: stored, enc, created_at: data.created_at, reply },
      });
    },
    [me, groupId, seal]
  );

  const createPoll = useCallback(
    async (question: string, options: string[]) => {
      const q = question.trim();
      const opts = options.map((o) => o.trim()).filter(Boolean);
      if (!me || !q || opts.length < 2) return { ok: false, error: "Add a question and at least 2 options." };
      const ep = gkeys.current?.current ?? null;
      const k = ep === null ? null : gkeys.current!.keys.get(ep);
      const { data: poll, error: pErr } = await supabase
        .from("polls")
        .insert({
          group_id: groupId,
          creator: me,
          question: k ? encryptGroup(q, k, ep!) : q,
          options: k ? opts.map((o) => encryptGroup(o, k, ep!)) : opts,
          enc: Boolean(k),
        })
        .select("id")
        .single();
      if (pErr || !poll) return { ok: false, error: "Couldn't create the poll." };
      const body = "📊 " + q;
      const stored = k ? encryptGroup(body, k, ep!) : body;
      const { data, error } = await supabase
        .from("messages")
        .insert({ sender: me, group_id: groupId, body: stored, enc: Boolean(k), poll_id: poll.id })
        .select()
        .single();
      if (error || !data) return { ok: false, error: "Couldn't post the poll." };
      const myName = names.current[me] ?? "you";
      setMessages((m) => [
        ...m,
        { id: String(data.id), mine: true, senderName: myName, body: cleanText(body), created_at: String(data.created_at), reply: null, reactions: [], pollId: String(poll.id) },
      ]);
      channel.current?.send({
        type: "broadcast",
        event: "msg",
        payload: { id: data.id, sender: me, body: stored, enc: Boolean(k), created_at: data.created_at, reply: null, pollId: poll.id },
      });
      return { ok: true };
    },
    [me, groupId]
  );

  const react = useCallback(
    async (messageId: string, emoji: string) => {
      if (!me) return;
      const msg = msgsRef.current.find((m) => m.id === messageId);
      const current = msg?.reactions.find((r) => r.mine)?.emoji ?? null;
      const removed = current === emoji;
      setMessages((list) =>
        list.map((m) => (m.id === messageId ? { ...m, reactions: setReaction(m.reactions, true, removed ? null : emoji) } : m))
      );
      if (removed) {
        await supabase.from("message_reactions").delete().eq("message_id", messageId).eq("user_id", me);
      } else {
        await supabase
          .from("message_reactions")
          .upsert({ message_id: messageId, user_id: me, emoji }, { onConflict: "message_id,user_id" });
      }
      channel.current?.send({ type: "broadcast", event: "react", payload: { messageId, sender: me, emoji: removed ? null : emoji } });
    },
    [me]
  );

  const setTyping = useCallback(
    (typing: boolean) => {
      if (!channel.current || !me) return;
      const now = Date.now();
      if (typing && now - typingSent.current > 700) {
        typingSent.current = now;
        channel.current.send({ type: "broadcast", event: "typing", payload: { sender: me, name: names.current[me], typing: true } });
        if (typingClear.current) clearTimeout(typingClear.current);
        typingClear.current = setTimeout(
          () => channel.current?.send({ type: "broadcast", event: "typing", payload: { sender: me, typing: false } }),
          1500
        );
      }
    },
    [me]
  );

  const leave = useCallback(async (): Promise<boolean> => {
    if (!me) return false;
    const { error } = await supabase.from("group_members").delete().eq("group_id", groupId).eq("user_id", me);
    return !error;
  }, [me, groupId]);

  // Fix one of your own texts, sealed with the current group key. The database
  // allows it for 15 minutes and stamps edited_at, so everyone sees "edited".
  const editMessage = useCallback(
    async (id: string, text: string): Promise<{ ok: boolean; error?: string }> => {
      const body = text.trim();
      if (!body || !me) return { ok: false, error: "Not ready." };
      const { stored, enc } = seal(body);
      const { data, error } = await supabase
        .from("messages")
        .update({ body: stored, enc })
        .eq("id", id)
        .select("edited_at")
        .maybeSingle();
      if (error || !data) return { ok: false, error: error?.message ?? "Couldn't edit that message." };
      setMessages((list) => list.map((m) => (m.id === id ? { ...m, body: cleanText(body), edited: true } : m)));
      channel.current?.send({ type: "broadcast", event: "edit", payload: { id, sender: me } });
      return { ok: true };
    },
    [me, seal]
  );

  // Delete one of your own group messages for everyone (RLS: sender only).
  const deleteMessage = useCallback(
    async (id: string) => {
      if (!me) return;
      await supabase.from("messages").delete().eq("id", id);
      setMessages((m) => m.filter((x) => x.id !== id));
      channel.current?.send({ type: "broadcast", event: "del", payload: { id } });
    },
    [me]
  );

  return { status, name, memberCount, onlineCount, typingName, messages, groupKeys, seenBy, send, createPoll, react, setTyping, leave, deleteMessage, editMessage };
}
