"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { getIdentity, encryptFor, decryptFrom } from "@/lib/crypto";
import type { Profile } from "@/hooks/useProfile";
import { keepsOutgoingCall, callSlotFree, callAnswered, type CallState } from "@/lib/call";
import { playRing, startVibrate, notifyIncoming } from "@/lib/ringtone";
import { pingCalls, pingSpeaker } from "@/lib/push";

// Chromium's names for an Android phone's call outputs (CommunicationDeviceSelector).
const SPEAKER = "Speakerphone";
const EARPIECE = "Headset earpiece";

export type { CallState } from "@/lib/call";
export type CallPeer = { id: string; username: string; pub: string | null };

// Signalling rides one broadcast channel per user — the same shape the unread
// badge already uses (`unread:<uid>`), so a call rings anywhere in /app rather
// than only inside an open thread.
const chanFor = (uid: string) => `calls:${uid}`;
const RING_MS = 35_000;
const CONNECT_MS = 25_000; // answered, but media never arrived
const REACH_MS = 10_000; // how long to wait for the signalling channel before giving up

/**
 * Call tracing, off unless asked for: `?calldebug=1` once, or
 * localStorage.ping_call_debug = "1". Every signalling step and connection
 * state change is logged, because a call that fails silently is impossible to
 * report usefully — "connecting but not ringing" has four different causes.
 */
function debugOn(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.location.search.includes("calldebug")) {
      localStorage.setItem("ping_call_debug", "1");
      return true;
    }
    return localStorage.getItem("ping_call_debug") === "1";
  } catch {
    return false;
  }
}


// Media itself is always DTLS-SRTP encrypted by WebRTC. A TURN relay only ever
// forwards those encrypted packets, so pointing this at a third-party TURN does
// not expose call content — without one, calls fail behind symmetric NAT.
//
// NEXT_PUBLIC_TURN_URL takes a comma-separated list, because one URL is rarely
// enough: udp/3478 is fastest, and turns/443 is what gets out of networks that
// only allow what looks like HTTPS. Set all of them and the browser picks.
const turnUrls = (process.env.NEXT_PUBLIC_TURN_URL ?? "")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);

const STUN: RTCIceServer = { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] };

const STATIC_TURN: RTCIceServer[] = turnUrls.length
  ? [
      {
        urls: turnUrls,
        username: process.env.NEXT_PUBLIC_TURN_USER,
        credential: process.env.NEXT_PUBLIC_TURN_CRED,
      } as RTCIceServer,
    ]
  : [];

/**
 * Ask the server to mint short-lived relay credentials, falling back to any
 * static ones in the environment and finally to STUN alone. Called per call so
 * the credentials are always fresh.
 */
async function iceServers(): Promise<RTCIceServer[]> {
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (token) {
      const res = await fetch("/turn", { headers: { Authorization: `Bearer ${token}` } });
      if (res.ok) {
        const json = (await res.json()) as { iceServers?: RTCIceServer[] };
        if (json.iceServers?.length) return [STUN, ...json.iceServers];
      }
    }
  } catch {
    // Offline or the route is not deployed — STUN still covers most networks.
  }
  return [STUN, ...STATIC_TURN];
}

/**
 * 1:1 audio/video calling.
 *
 * The offer/answer/ICE payloads are sealed to the peer's box public key, so the
 * realtime server relays bytes it cannot read — same trust story as a DM. When
 * either side has no public key yet the payloads go in the clear; the media
 * stream stays end-to-end encrypted by WebRTC either way.
 */
export function useCall(profile: Profile | null) {
  const me = profile?.id ?? null;
  const myName = profile?.username ?? "";
  const [state, setState] = useState<CallState>("idle");
  const [peer, setPeer] = useState<CallPeer | null>(null);
  const [withVideo, setWithVideo] = useState(false);
  const [muted, setMuted] = useState(false);
  const [camOn, setCamOn] = useState(false);
  // What the other side says about their own mic and camera, so a camera they
  // turned off shows as "camera off" rather than a frozen black frame.
  const [peerMuted, setPeerMuted] = useState(false);
  const [peerCamOn, setPeerCamOn] = useState(true);
  const [facing, setFacing] = useState<"user" | "environment">("user");
  const [canFlip, setCanFlip] = useState(false);
  // Loudspeaker (where phones play calls) or earpiece; null where it can't be
  // switched (a laptop, or an app build without the switch).
  const [speaker, setSpeaker] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const startedAtRef = useRef<number | null>(null);

  const pc = useRef<RTCPeerConnection | null>(null);
  const mine = useRef<RealtimeChannel | null>(null);
  const local = useRef<MediaStream | null>(null);
  const peerRef = useRef<CallPeer | null>(null);
  const pending = useRef<RTCIceCandidateInit[]>([]); // ICE that beat the remote description
  // An offer's ICE that landed while the offer was still looking up the caller:
  // sealed to a key not known yet, so held raw until the lookup finishes.
  const early = useRef<{ from: string; raw: string[] } | null>(null);
  const offer = useRef<RTCSessionDescriptionInit | null>(null); // incoming, awaiting accept
  const ringTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peerCh = useRef<RealtimeChannel | null>(null); // held open for the whole call
  const peerReady = useRef(false);
  const outbox = useRef<{ event: string; payload: Record<string, unknown> }[]>([]);
  const outgoing = useRef(false); // I dialled — so I am the one who logs the call
  const connected = useRef(false);
  const stateRef = useRef<CallState>("idle");
  const reachTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasRelay = useRef(false); // a TURN server was in the ICE config for this call
  const lastOffer = useRef<Record<string, unknown> | null>(null); // my offer, resent when a woken callee says "ready"
  const inboxReady = useRef(false); // my own calls:<me> channel is subscribed
  // A call already answered on the native ringing screen, until its ring would have timed out.
  const autoAnswer = useRef<{ caller: string; until: number } | null>(null);
  const [debug] = useState(debugOn);
  const [tracelog, setTracelog] = useState<string[]>([]);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const trace = useCallback(
    (msg: string) => {
      if (!debug) return;
      console.log("[call]", msg);
      setTracelog((l) => [...l.slice(-11), `${new Date().toISOString().slice(14, 22)} ${msg}`]);
    },
    [debug]
  );

  // ── signalling payloads are sealed to the peer when both sides have keys ──
  const seal = useCallback((obj: unknown): string => {
    const id = getIdentity();
    const pub = peerRef.current?.pub;
    const json = JSON.stringify(obj);
    return id && pub ? encryptFor(json, pub, id.sec) : json;
  }, []);

  const unseal = useCallback(<T,>(raw: string): T | null => {
    const id = getIdentity();
    const pub = peerRef.current?.pub;
    try {
      if (id && pub && raw.includes(":")) {
        const opened = decryptFrom(raw, pub, id.sec);
        if (opened) return JSON.parse(opened) as T;
      }
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }, []);

  /**
   * One channel to the peer, held open for the whole call.
   *
   * This used to open a fresh channel per message. A single offer survived that
   * — which is why a call would ring — but the moment both sides accepted they
   * each trickled a dozen ICE candidates at once, and those rapid joins to the
   * same topic collide instead of queueing. The candidates never arrived, so
   * ICE never completed and the call sat there connecting forever.
   */
  const openPeer = useCallback((peerId: string, onFail?: (why: string) => void) => {
    if (peerCh.current) return;
    const topic = chanFor(peerId);
    // A channel from a previous call may still be tearing down on this topic.
    // Joining the same topic twice collides and never subscribes, which strands
    // the offer in the outbox — the caller spins and the callee never rings.
    supabase.getChannels().forEach((c) => {
      if (c.topic === topic || c.topic === `realtime:${topic}`) supabase.removeChannel(c);
    });

    const ch = supabase.channel(topic);
    peerCh.current = ch;
    peerReady.current = false;
    trace(`opening ${topic}`);
    ch.subscribe((status, err) => {
      trace(`channel ${topic}: ${status}${err ? ` (${err})` : ""}`);
      if (status === "SUBSCRIBED") {
        peerReady.current = true;
        const queued = outbox.current;
        outbox.current = [];
        queued.forEach((m) => {
          trace(`flush ${m.event}`);
          ch.send({ type: "broadcast", ...m });
        });
        return;
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") onFail?.("Couldn't reach them.");
    });
  }, [trace]);

  /** Send to the peer, queueing anything raised before the channel is ready. */
  const signal = useCallback(
    (event: string, payload: Record<string, unknown>) => {
      if (peerCh.current && peerReady.current) {
        trace(`send ${event}`);
        peerCh.current.send({ type: "broadcast", event, payload });
      } else {
        trace(`queue ${event} (channel not ready)`);
        outbox.current.push({ event, payload });
      }
    },
    [trace]
  );

  /** Tell the peer whether my mic and camera are on, so their screen can say so. */
  const sendMedia = useCallback(() => {
    const s = local.current;
    if (!s || !me) return;
    signal("media", {
      from: me,
      muted: !(s.getAudioTracks()[0]?.enabled ?? true),
      cam: s.getVideoTracks()[0]?.enabled ?? false,
    });
  }, [me, signal]);

  /** One-shot send to someone who is not the current peer (turning down a second caller). */
  const signalOnce = useCallback((toUser: string, event: string, payload: Record<string, unknown>) => {
    // A broadcast only reaches listeners of the exact same topic. This used a
    // `calls:<id>:once:<random>` topic that nobody listens on, so "busy" and
    // "ready" were sent into the void. Use calls:<them> itself, through the
    // call's own channel when one to them is already open.
    const topic = chanFor(toUser);
    const open = supabase.getChannels().find((c) => c.topic === `realtime:${topic}` || c.topic === topic);
    if (open) {
      open.send({ type: "broadcast", event, payload });
      return;
    }
    const ch = supabase.channel(topic);
    ch.subscribe((status) => {
      if (status !== "SUBSCRIBED") return;
      ch.send({ type: "broadcast", event, payload });
      setTimeout(() => supabase.removeChannel(ch), 600);
    });
  }, []);

  /**
   * Leave a trace of the call in the thread. Written as a normal message so it
   * gets the DM's own encryption, unread badge and history for free — a dedicated
   * call row would need a schema change and rendering everywhere to earn it.
   * Only the caller writes, so the record never lands twice.
   */
  const logCall = useCallback(
    async (secs: number) => {
      const p = peerRef.current;
      if (!me || !p || !outgoing.current) return;
      const text = secs > 0 ? `\u{1F4DE} Call \u00b7 ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "\u{1F4DE} Missed call";
      const identity = getIdentity();
      const canEnc = Boolean(identity && p.pub);
      await supabase.from("messages").insert({
        sender: me,
        recipient: p.id,
        body: canEnc ? encryptFor(text, p.pub!, identity!.sec) : text,
        enc: canEnc,
      });
    },
    [me]
  );

  // ── teardown ──
  const cleanup = useCallback(() => {
    if (ringTimer.current) clearTimeout(ringTimer.current);
    ringTimer.current = null;
    if (reachTimer.current) clearTimeout(reachTimer.current);
    reachTimer.current = null;
    pc.current?.close();
    pc.current = null;
    local.current?.getTracks().forEach((t) => t.stop());
    local.current = null;
    pending.current = [];
    early.current = null;
    offer.current = null;
    lastOffer.current = null;
    const ch = peerCh.current;
    peerCh.current = null;
    peerReady.current = false;
    outbox.current = [];
    // Removed on a delay so a hang-up sent a moment ago still leaves the socket.
    if (ch) setTimeout(() => supabase.removeChannel(ch), 600);
    setLocalStream(null);
    setRemoteStream(null);
    setStartedAt(null);
    startedAtRef.current = null;
    setMuted(false);
    setCamOn(false);
    setPeerMuted(false);
    setPeerCamOn(true);
    setFacing("user");
    setCanFlip(false);
    setSpeaker(null);
    pingSpeaker()?.set({}).catch(() => {});
  }, []);

  const finish = useCallback(
    (msg?: string) => {
      const secs = startedAtRef.current ? Math.round((Date.now() - startedAtRef.current) / 1000) : 0;
      if (outgoing.current) void logCall(connected.current ? secs : 0);
      // An answered call is also live on the iPhone's call screen (CallKit); end it there.
      const ended = peerRef.current;
      if (ended) pingCalls()?.endCall({ caller: ended.id }).catch(() => {});
      cleanup();
      outgoing.current = false;
      connected.current = false;
      setError(msg ?? null);
      setState("ended");
      peerRef.current = null;
      // Brief "ended" flash, then back to idle so the overlay can dismiss itself.
      setTimeout(() => {
        setState((s) => (s === "ended" ? "idle" : s));
        setPeer(null);
      }, msg ? 2500 : 1200);
    },
    [cleanup, logCall]
  );

  /** Stop their phone ringing natively, or turn "is calling" into "Missed call". */
  const endRing = useCallback((calleeId: string) => {
    supabase.rpc("end_ring", { p_callee: calleeId }).then(() => {}, () => {});
  }, []);

  const hangup = useCallback(() => {
    const p = peerRef.current;
    if (p && me) signal("end", { from: me, reason: "hangup" });
    if (p && stateRef.current === "calling") endRing(p.id);
    finish();
  }, [me, signal, finish, endRing]);

  // ── peer connection ──
  const makePc = useCallback(
    (stream: MediaStream, servers: RTCIceServer[]) => {
      const conn = new RTCPeerConnection({ iceServers: servers });
      stream.getTracks().forEach((t) => conn.addTrack(t, stream));

      const remote = new MediaStream();
      setRemoteStream(remote);
      conn.ontrack = (e) => {
        e.streams[0]?.getTracks().forEach((t) => {
          if (!remote.getTracks().includes(t)) remote.addTrack(t);
        });
        setRemoteStream(new MediaStream(remote.getTracks()));
      };
      conn.onicecandidate = (e) => {
        const p = peerRef.current;
        if (!e.candidate) { trace("ice gathering done"); return; }
        // "host" only means STUN never answered and nothing can leave this LAN;
        // "srflx" with no connection means both sides need a relay. Without the
        // type in the log, a stuck call looks the same in either case.
        if (p && me) {
          trace(`send ice (${e.candidate.type ?? "?"})`);
          signal("ice", { from: me, cand: seal(e.candidate.toJSON()) });
        }
      };
      // connectionState is a summary and can sit on one value while ICE is
      // still working; iceConnectionState is what actually moves.
      conn.oniceconnectionstatechange = () => trace(`ice: ${conn.iceConnectionState}`);
      conn.onconnectionstatechange = () => {
        trace(`peer connection: ${conn.connectionState}`);
        if (conn.connectionState === "connected") {
          if (ringTimer.current) clearTimeout(ringTimer.current);
          connected.current = true;
          startedAtRef.current = startedAtRef.current ?? Date.now();
          setState("connected");
          setStartedAt(startedAtRef.current);
          // A mute pressed while it rang may never have reached a phone that was still waking.
          sendMedia();
        }
        if (conn.connectionState === "failed")
          finish(hasRelay.current ? "Connection failed." : "Connection failed — this network needs a TURN relay.");
      };
      pc.current = conn;
      return conn;
    },
    [me, signal, seal, finish, trace, sendMedia]
  );

  const getMedia = useCallback(async (video: boolean) => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: video ? { facingMode: "user" } : false,
    });
    local.current = stream;
    setLocalStream(stream);
    setCamOn(video);
    // Phones have a front and a back camera; a laptop usually has one, and a
    // flip button there would do nothing. Same for speaker and earpiece.
    navigator.mediaDevices
      .enumerateDevices()
      .then((d) => {
        setCanFlip(video && d.filter((x) => x.kind === "videoinput").length > 1);
        const mics = d.filter((x) => x.kind === "audioinput").map((x) => x.label);
        if (pingSpeaker() || (mics.includes(SPEAKER) && mics.includes(EARPIECE))) setSpeaker(true);
      })
      .catch(() => {});
    return stream;
  }, []);

  /** Drain ICE that arrived before the remote description was set. */
  const drain = useCallback(async (conn: RTCPeerConnection) => {
    const queued = pending.current;
    pending.current = [];
    for (const c of queued) await conn.addIceCandidate(c).catch(() => {});
  }, []);

  // ── outgoing ──
  const start = useCallback(
    async (username: string, video = false) => {
      if (!me || !callSlotFree(stateRef.current)) return;
      setError(null);
      const { data } = await supabase
        .from("profiles")
        .select("id,username,public_key")
        .eq("username", username)
        .maybeSingle();
      if (!data) return finish("Couldn't find that handle.");
      const p: CallPeer = {
        id: String(data.id),
        username: String(data.username),
        pub: data.public_key ? String(data.public_key) : null,
      };
      peerRef.current = p;
      setPeer(p);
      openPeer(p.id, finish); // before any ICE can fire
      setWithVideo(video);
      setState("calling");
      try {
        const [stream, servers] = await Promise.all([getMedia(video), iceServers()]);
        hasRelay.current = servers.some((x) => String(x.urls).includes("turn"));
        trace(`ice servers: ${servers.length}, relay: ${hasRelay.current}`);
        const conn = makePc(stream, servers);
        const sdp = await conn.createOffer();
        await conn.setLocalDescription(sdp);
        const offerMsg = { from: me, fromName: myName, video, sdp: seal(sdp) };
        lastOffer.current = offerMsg;
        signal("offer", offerMsg);
        // Only an open app hears the offer. This pushes "@me is calling" to their
        // devices; opening Ping from it sends "ready" and the offer goes again.
        // (A query builder only runs when awaited or then'd, hence the .then.)
        supabase.rpc("ring_call", { p_callee: p.id, p_video: video }).then(() => {}, () => {});
        // If the channel never subscribes the offer just sits in the outbox and
        // this side spins forever. Say so instead.
        reachTimer.current = setTimeout(() => {
          if (!peerReady.current) finish("Couldn't reach them — check your connection.");
        }, REACH_MS);
        // Set only once the offer is away: a mic/camera failure above must not
        // leave a "missed call" in their thread for a call that never rang.
        outgoing.current = true;
        ringTimer.current = setTimeout(() => {
          endRing(p.id);
          finish("No answer.");
        }, RING_MS);
      } catch {
        finish("Couldn't access your mic or camera.");
      }
    },
    [me, myName, getMedia, makePc, openPeer, signal, seal, finish, trace, endRing]
  );

  // ── incoming ──
  const accept = useCallback(async () => {
    const p = peerRef.current;
    const incoming = offer.current;
    if (!me || !p || !incoming) return;
    try {
      const [stream, servers] = await Promise.all([getMedia(withVideo), iceServers()]);
      hasRelay.current = servers.some((x) => String(x.urls).includes("turn"));
      trace(`ice servers: ${servers.length}, relay: ${hasRelay.current}`);
      const conn = makePc(stream, servers);
      await conn.setRemoteDescription(incoming);
      await drain(conn);
      const answer = await conn.createAnswer();
      await conn.setLocalDescription(answer);
      signal("answer", { from: me, sdp: seal(answer) });
      offer.current = null;
      // Answered. Say so immediately rather than waiting for media: the ring
      // timer is about whether anyone picked up, and somebody just did.
      if (ringTimer.current) clearTimeout(ringTimer.current);
      setState("connecting");
      // Picked up here: stop the iPhone's call screen ringing too (CallKit).
      pingCalls()?.endCall({ caller: p.id, ringing: true }).catch(() => {});
      // ...but do not hang in "connecting" for ever if media never arrives.
      ringTimer.current = setTimeout(
        () => finish(hasRelay.current ? "Couldn't connect." : "Couldn't connect — this network needs a TURN relay."),
        CONNECT_MS
      );
    } catch (e) {
      signal("end", { from: me, reason: "answer-failed" });
      // One catch covered getUserMedia, the ICE fetch, the SDP exchange and the
      // seal, and blamed the microphone for all of them. Only a media error is
      // actually about the microphone.
      const media = e instanceof DOMException &&
        ["NotAllowedError", "NotFoundError", "NotReadableError", "OverconstrainedError", "SecurityError"].includes(e.name);
      finish(media ? "Couldn't access your mic or camera." : "Couldn't answer the call.");
    }
  }, [me, withVideo, getMedia, makePc, drain, signal, seal, finish, trace]);

  const decline = useCallback(() => {
    const p = peerRef.current;
    if (p && me) signal("end", { from: me, reason: "declined" });
    finish();
  }, [me, signal, finish]);

  /**
   * Opened from a call push (/app/dm/<them>?call=<their id>): once my inbox is
   * listening, tell the caller so they resend the offer my closed app missed,
   * then drop the marker so a reload doesn't ask again.
   */
  const answerWake = useCallback(() => {
    if (!me || !inboxReady.current || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const caller = url.searchParams.get("call");
    if (!caller || caller === me || !/^[0-9a-f-]{36}$/i.test(caller)) return;
    url.searchParams.delete("call");
    // Answered on the phone's own ringing screen: pick up as soon as it rings here.
    if (url.searchParams.get("answer") === "1") autoAnswer.current = { caller, until: Date.now() + RING_MS };
    url.searchParams.delete("answer");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    trace(`woken by a call push, sending ready to ${caller.slice(0, 8)}`);
    signalOnce(caller, "ready", { from: me });
  }, [me, signalOnce, trace]);

  // ── my inbox: offers, answers, ICE, hangups ──
  useEffect(() => {
    if (!me) return;
    const ch = supabase.channel(chanFor(me));

    ch.on("broadcast", { event: "offer" }, async ({ payload }) => {
      const from = String(payload?.from ?? "");
      if (!from) return;
      // The same caller again: they resent after our "ready" while this call was
      // already ringing. Keep ringing with the fresh offer instead of "busy".
      if (stateRef.current === "ringing" && peerRef.current?.id === from) {
        const again = unseal<RTCSessionDescriptionInit>(String(payload?.sdp ?? ""));
        if (again) offer.current = again;
        return;
      }
      const busy = !callSlotFree(stateRef.current);
      // Glare: both dialled at once. Deterministic winner — the higher id gives
      // up its outgoing call and answers instead, so exactly one call survives.
      const glare = stateRef.current === "calling" && peerRef.current?.id === from;
      if (glare && keepsOutgoingCall(me, from)) return; // they stand down; keep my offer
      if (busy && !glare) {
        signalOnce(from, "end", { from: me, reason: "busy" });
        return;
      }
      if (glare) {
        cleanup();
        outgoing.current = false;
      }

      // The caller trickles its ICE right behind the offer, while this lookup
      // is still out. Those candidates failed the "from the current peer?"
      // check and were dropped — usually the whole first burst — which left
      // the call slow to connect or never connecting. Hold them instead.
      early.current = { from, raw: [] };
      const { data } = await supabase.from("profiles").select("username,public_key").eq("id", from).maybeSingle();
      const p: CallPeer = {
        id: from,
        username: data?.username ? String(data.username) : String(payload?.fromName ?? "someone"),
        pub: data?.public_key ? String(data.public_key) : null,
      };
      peerRef.current = p;
      setPeer(p);
      openPeer(from, finish);
      const held = early.current?.from === from ? early.current.raw : [];
      early.current = null;
      const sdp = unseal<RTCSessionDescriptionInit>(String(payload?.sdp ?? ""));
      if (!sdp) return;
      offer.current = sdp;
      for (const raw of held) {
        const cand = unseal<RTCIceCandidateInit>(raw);
        if (cand) pending.current.push(cand);
      }
      trace(`offer from ${p.username}, ${held.length} early ice held`);
      setWithVideo(Boolean(payload?.video));
      // Clear how the LAST call ended. Only start() did this, so an incoming
      // call rendered the previous "Call declined." / "Missed call." over a
      // live ringing screen — the call was answerable and looked refused.
      setError(null);
      setState("ringing");
      ringTimer.current = setTimeout(() => finish("Missed call."), RING_MS);
    });

    // They opened Ping from the call push and are listening now: resend the
    // offer their closed app never heard.
    ch.on("broadcast", { event: "ready" }, ({ payload }) => {
      if (stateRef.current !== "calling" || !lastOffer.current) return;
      const p = peerRef.current;
      if (!p || String(payload?.from ?? "") !== p.id) return;
      // The ICE trickled after the first offer went to an app that was closed,
      // so it is gone. The local description has gathered every candidate
      // since, so resend that rather than the bare first offer: without them a
      // woken phone on mobile data often had nothing it could connect to.
      const desc = pc.current?.localDescription;
      const resend = desc ? { ...lastOffer.current, sdp: seal(desc) } : lastOffer.current;
      trace(`recv ready, resending offer${desc ? " with gathered ice" : ""}`);
      signal("offer", resend);
      // They only just woke: give them a whole ring to pick up, not what was
      // left of it while their app was starting.
      if (ringTimer.current) clearTimeout(ringTimer.current);
      ringTimer.current = setTimeout(() => {
        endRing(p.id);
        finish("No answer.");
      }, RING_MS);
    });

    ch.on("broadcast", { event: "answer" }, async ({ payload }) => {
      const conn = pc.current;
      if (!conn || String(payload?.from ?? "") !== peerRef.current?.id) return;
      const sdp = unseal<RTCSessionDescriptionInit>(String(payload?.sdp ?? ""));
      if (!sdp) return;
      trace("recv answer");
      await conn.setRemoteDescription(sdp).catch(() => {});
      await drain(conn);
      // They picked up. The caller kept saying "Calling…" over the ringback
      // until media flowed, and the 35 s ring timer, counted from dialling,
      // could hang up a call that had been answered and was still connecting.
      if (!connected.current && stateRef.current === "calling") {
        if (ringTimer.current) clearTimeout(ringTimer.current);
        setState("connecting");
        ringTimer.current = setTimeout(
          () => finish(hasRelay.current ? "Couldn't connect." : "Couldn't connect — this network needs a TURN relay."),
          CONNECT_MS
        );
      }
    });

    // Their mic and camera, as they report them.
    ch.on("broadcast", { event: "media" }, ({ payload }) => {
      if (String(payload?.from ?? "") !== peerRef.current?.id) return;
      setPeerMuted(Boolean(payload?.muted));
      setPeerCamOn(payload?.cam !== false);
    });

    ch.on("broadcast", { event: "ice" }, async ({ payload }) => {
      const from = String(payload?.from ?? "");
      if (early.current?.from === from) {
        early.current.raw.push(String(payload?.cand ?? ""));
        return;
      }
      if (from !== peerRef.current?.id) return;
      const cand = unseal<RTCIceCandidateInit>(String(payload?.cand ?? ""));
      if (!cand) return;
      // Receives were never logged, so "their candidates never arrived" and
      // "they arrived and nothing connected" were indistinguishable — and they
      // have completely different fixes.
      trace(`recv ice (${String(cand.candidate ?? "").split(" ")[7] ?? "?"})`);
      const conn = pc.current;
      // Before the remote description lands, addIceCandidate throws — queue it.
      if (conn?.remoteDescription) await conn.addIceCandidate(cand).catch(() => {});
      else pending.current.push(cand);
    });

    ch.on("broadcast", { event: "end" }, ({ payload }) => {
      if (String(payload?.from ?? "") !== peerRef.current?.id) return;
      const reason = String(payload?.reason ?? "");
      trace(`recv end (${reason || "no reason given"})`);
      // Every one of these used to read "Call declined.", including the ones
      // that were not a refusal at all. The cause lives on the other person's
      // machine, so without the reason travelling with the signal there is no
      // way to tell a decline from a blocked microphone from an auto-reject —
      // which is exactly the hole this call spent a day in.
      const said =
        reason === "declined" ? "Call declined."
        : reason === "busy" ? "They're already on another call."
        : reason === "answer-failed" ? "They couldn't answer — their mic or camera was blocked."
        : reason === "hangup" ? "They hung up."
        : "Call ended.";
      // Mid-call, a hang-up needs no banner; before that, say what happened.
      finish(callAnswered(stateRef.current) && reason === "hangup" ? undefined : said);
    });

    ch.subscribe((status) => {
      inboxReady.current = status === "SUBSCRIBED";
      if (inboxReady.current) answerWake();
    });
    mine.current = ch;
    return () => {
      inboxReady.current = false;
      supabase.removeChannel(ch);
      mine.current = null;
    };
  }, [me, signal, signalOnce, openPeer, seal, unseal, drain, finish, cleanup, trace, answerWake, endRing]);

  // Navigating into a call link while already running (a push tapped with the
  // app in the background) needs the same "ready".
  const pathname = usePathname();
  useEffect(() => {
    // Deferred a tick: answerWake logs to the trace, which is a state update.
    const t = setTimeout(answerWake, 0);
    return () => clearTimeout(t);
  }, [pathname, answerWake]);

  /**
   * Ring, buzz and raise a notification while a call is pending — keyed on
   * state so every exit (answered, declined, missed, failed) tears all three
   * down without each of those paths having to remember to.
   */
  useEffect(() => {
    if (state !== "ringing" && state !== "calling") return;
    const incoming = state === "ringing";
    const ring = playRing(incoming ? "incoming" : "outgoing", RING_MS / 1000 + 5);
    const unbuzz = incoming ? startVibrate() : () => {};
    const unnotify = incoming ? notifyIncoming(peer?.username ?? "someone", withVideo) : () => {};
    return () => {
      ring.stop();
      unbuzz();
      unnotify();
    };
  }, [state, peer?.username, withVideo]);

  // The resent offer has arrived for a call already answered natively.
  useEffect(() => {
    if (state !== "ringing" || !peer) return;
    const a = autoAnswer.current;
    autoAnswer.current = null;
    // Only the call that was answered: a stale mark must not pick up a later one.
    if (a && a.caller === peer.id && Date.now() < a.until) void accept();
  }, [state, peer, accept]);

  // Hung up on the iPhone's own call screen (CallKit): hang up here too.
  useEffect(() => {
    const calls = pingCalls();
    if (!calls) return;
    let alive = true;
    let handle: { remove: () => Promise<void> } | undefined;
    Promise.resolve(
      calls.addListener("callEnded", ({ caller }) => {
        if (peerRef.current?.id === caller) hangup();
      })
    ).then((h) => {
      if (alive) handle = h;
      else void h.remove();
    });
    return () => {
      alive = false;
      void handle?.remove();
    };
  }, [hangup]);

  // Drop the call if the tab goes away mid-conversation.
  useEffect(() => () => cleanup(), [cleanup]);

  const toggleMute = useCallback(() => {
    const track = local.current?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    setMuted(!track.enabled);
    sendMedia();
  }, [sendMedia]);

  const toggleCam = useCallback(() => {
    const track = local.current?.getVideoTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    setCamOn(track.enabled);
    sendMedia();
  }, [sendMedia]);

  /** Front ↔ back camera, swapped into the call without renegotiating. */
  const flipCam = useCallback(async () => {
    const stream = local.current;
    const old = stream?.getVideoTracks()[0];
    if (!stream || !old) return;
    // iPhones run one camera at a time: asking for the second while the first
    // is live fails or kills the first, so let go of it before asking.
    old.stop();
    const get = (f: "user" | "environment") =>
      navigator.mediaDevices
        .getUserMedia({ video: { facingMode: f } })
        .then((s) => s.getVideoTracks()[0])
        .catch(() => null);
    let to: "user" | "environment" = facing === "user" ? "environment" : "user";
    let track = await get(to);
    if (!track) track = await get((to = facing)); // that camera failed: get the old one back
    stream.removeTrack(old);
    if (track) {
      track.enabled = old.enabled;
      stream.addTrack(track);
      setFacing(to);
    } else setCamOn(false);
    await pc.current?.getSenders().find((s) => s.track === old)?.replaceTrack(track ?? null);
    setLocalStream(new MediaStream(stream.getTracks()));
    sendMedia();
  }, [facing, sendMedia]);

  /**
   * Loudspeaker ↔ earpiece. The iPhone app switches natively. Android's web
   * view lists the two as microphones, and opening one sends the call's sound
   * there too, so the mic is swapped like the camera in flipCam.
   */
  const toggleSpeaker = useCallback(async () => {
    const on = !speaker;
    const native = pingSpeaker();
    if (native) {
      await native.set({ on }).catch(() => {});
      return setSpeaker(on);
    }
    const stream = local.current;
    const old = stream?.getAudioTracks()[0];
    if (!stream || !old) return;
    const want = on ? SPEAKER : EARPIECE;
    const dev = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).find(
      (d) => d.kind === "audioinput" && d.label === want
    );
    const track =
      dev &&
      (await navigator.mediaDevices
        .getUserMedia({ audio: { deviceId: { exact: dev.deviceId } } })
        .then((s) => s.getAudioTracks()[0])
        .catch(() => null));
    if (!track) return;
    // The call may have ended while the new mic opened.
    if (local.current !== stream) return track.stop();
    track.enabled = old.enabled;
    await pc.current?.getSenders().find((s) => s.track === old)?.replaceTrack(track);
    stream.removeTrack(old);
    stream.addTrack(track);
    old.stop(); // after the new one is open, so the call never leaves call mode
    setLocalStream(new MediaStream(stream.getTracks()));
    setSpeaker(on);
  }, [speaker]);

  return {
    debug,
    tracelog,
    state,
    peer,
    withVideo,
    muted,
    camOn,
    peerMuted,
    peerCamOn,
    facing,
    canFlip,
    speaker,
    error,
    localStream,
    remoteStream,
    startedAt,
    start,
    accept,
    decline,
    hangup,
    toggleMute,
    toggleCam,
    flipCam,
    toggleSpeaker,
  };
}
