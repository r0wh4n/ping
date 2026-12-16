"use client";

import { unlessSelecting } from "@/lib/select";
import { sendsMessage, grow } from "@/lib/compose";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent } from "react";
import Avatar from "@/components/Avatar";
import { avatarUrl } from "@/lib/avatar";
import { useProfile } from "@/hooks/useProfile";
import { useDM, type DMsg } from "@/hooks/useDM";
import { fmtTime, stillEditable } from "@/lib/time";
import Markdown from "@/components/Markdown";
import { isSaved, toggleSave } from "@/lib/saved";
import { useCallUI } from "@/components/CallOverlay";
import VoicePlayer from "@/components/VoicePlayer";
import Sealed from "@/components/Sealed";

const QUICK = ["❤️", "😂", "👍", "😮", "😢", "🔥"];

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.max(0, Math.floor(s % 60))).padStart(2, "0")}`;

// Monochrome line icons (inherit currentColor) to match the OLED theme.
const CameraIcon = ({ className = "h-5 w-5" }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
    <circle cx="12" cy="13" r="3.5" />
  </svg>
);
const MicIcon = ({ className = "h-5 w-5" }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="9" y="2" width="6" height="12" rx="3" />
    <path d="M5 10a7 7 0 0 0 14 0" />
    <line x1="12" y1="19" x2="12" y2="22" />
  </svg>
);
const ClockIcon = ({ className = "h-5 w-5" }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </svg>
);
const PhoneIcon = ({ className = "h-[18px] w-[18px]" }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.3 1.8.6 2.6a2 2 0 0 1-.4 2.1L8 9.6a16 16 0 0 0 6 6l1.2-1.2a2 2 0 0 1 2.1-.5c.8.3 1.7.5 2.6.6a2 2 0 0 1 1.7 2z" />
  </svg>
);
const VideoIcon = ({ className = "h-[18px] w-[18px]" }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M23 7l-7 5 7 5V7z" />
    <rect x="1" y="5" width="15" height="14" rx="2" />
  </svg>
);
const SendIcon = ({ className = "h-5 w-5" }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M22 2 11 13" />
    <path d="M22 2 15 22l-4-9-9-4 20-7z" />
  </svg>
);
// View-once "snap" — a capture ring, distinct from the plain camera.
const PlusIcon = ({ className = "h-5 w-5" }: { className?: string }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className={className} aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
);
const SnapIcon = ({ className = "h-5 w-5" }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none" />
  </svg>
);

export default function DMPage() {
  const params = useParams();
  const router = useRouter();
  const handle = String(params.handle ?? "");
  const { profile, ready } = useProfile();
  const {
    status,
    messages,
    friendActive,
    friendTyping,
    friendSeenAt,
    friendStatus,
    friendName,
    friendAvatar,
    fileKey,
    clearAfter,
    pinnedId,
    scheduled,
    send,
    sendMedia,
    sendVoice,
    sendSnap,
    openSnap,
    saveSnap,
    react,
    setTyping,
    setTimer,
    setPin,
    schedule,
    cancelScheduled,
    loadScheduled,
    clearChat,
    deleteMessage,
    editMessage,
    blockUser,
    reportUser,
  } = useDM(profile, handle);
  const call = useCallUI();

  const [draft, setDraft] = useState("");
  // Phone composer: photo, snap and schedule live behind one + so the text box keeps its width.
  const [trayOpen, setTrayOpen] = useState(false);
  const [activeMsg, setActiveMsg] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<DMsg | null>(null);
  const [editing, setEditing] = useState<DMsg | null>(null); // my text being fixed in the composer
  const [uploading, setUploading] = useState(false);
  const [prep, setPrep] = useState<number | null>(null); // video compression, 0-100
  const [imgErr, setImgErr] = useState<string | null>(null);
  // Snap (view-once media) viewer overlay + hidden picker.
  const [snapView, setSnapView] = useState<{ url: string; kind: "image" | "video" } | null>(null);
  const snapRef = useRef<HTMLInputElement>(null);

  // safety: overflow menu, block, report
  const [menuOpen, setMenuOpen] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [reportReason, setReportReason] = useState("");
  const [reportBusy, setReportBusy] = useState(false);
  const [reportNote, setReportNote] = useState<string | null>(null);

  // typing indicator is opt-in (privacy default: off)
  const [showTyping, setShowTyping] = useState(false);
  useEffect(() => {
    setShowTyping(localStorage.getItem("ping.showTyping") === "1");
  }, []);
  const toggleTyping = () => {
    const next = !showTyping;
    setShowTyping(next);
    try {
      localStorage.setItem("ping.showTyping", next ? "1" : "0");
    } catch {
      /* storage blocked */
    }
    setMenuOpen(false);
  };

  // scheduled messages
  const [schedOpen, setSchedOpen] = useState(false);
  const [schedAt, setSchedAt] = useState("");
  const [schedErr, setSchedErr] = useState<string | null>(null);
  const [schedListOpen, setSchedListOpen] = useState(false);
  const doSchedule = async () => {
    if (!draft.trim() || !schedAt) return;
    setSchedErr(null);
    const res = await schedule(draft, new Date(schedAt).toISOString());
    if (res.ok) {
      setDraft("");
      setSchedOpen(false);
      setSchedAt("");
    } else {
      setSchedErr(res.error ?? "Couldn't schedule.");
    }
  };

  // Size the composer from the draft rather than from keystrokes: it has to
  // shrink again when the draft is cleared by something that is not typing —
  // the send button, a scheduled send, a failed send being reset. Resetting it
  // only on the Enter path left a half-screen-tall empty box after every send
  // made with the button.
  const boxRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (boxRef.current) grow(boxRef.current);
  }, [draft]);

  const onBlock = async () => {
    if (!window.confirm(`Block @${handle}? They won't be able to message you, and you'll be unfriended.`)) return;
    const res = await blockUser();
    if (res.ok) router.replace("/app");
    else setImgErr(res.error ?? "Couldn't block.");
  };
  const submitReport = async () => {
    if (reportBusy || !reportReason.trim()) return;
    setReportBusy(true);
    setReportNote(null);
    const res = await reportUser(reportReason);
    setReportBusy(false);
    if (res.ok) {
      setReportNote("Reported. Thanks — our team will review it.");
      setReportReason("");
      setTimeout(() => setShowReport(false), 1400);
    } else {
      setReportNote(res.error ?? "Couldn't submit the report.");
    }
  };
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // voice recording
  const [recording, setRecording] = useState(false);
  const [recSecs, setRecSecs] = useState(0);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAt = useRef(0);
  const cancelledRec = useRef(false);

  const pickMime = () => {
    // AAC-in-MP4 first: WebKit (every iOS browser, Brave included) cannot
    // decode WebM/Opus, so a webm note is silent on every iPhone — the player
    // flips to "playing" and nothing comes out. Chrome and Safari both record
    // AAC, which plays everywhere. Name the codec: bare audio/mp4 can hand
    // back Opus-in-MP4, which iOS can't decode either. webm stays as the
    // Firefox fallback.
    const cands = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg"];
    for (const c of cands) if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c)) return c;
    return "";
  };

  const startRec = async () => {
    setImgErr(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickMime();
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunksRef.current = [];
      cancelledRec.current = false;
      mr.ondataavailable = (e) => e.data.size && chunksRef.current.push(e.data);
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (recTimer.current) clearInterval(recTimer.current);
        const secs = (Date.now() - startedAt.current) / 1000;
        setRecording(false);
        setRecSecs(0);
        if (cancelledRec.current) return;
        const type = mr.mimeType || mime || "audio/webm";
        const blob = new Blob(chunksRef.current, { type });
        if (blob.size === 0 || secs < 0.4) return;
        setUploading(true);
        const res = await sendVoice(blob, secs, type);
        if (!res.ok) setImgErr(res.error ?? "Couldn't send voice note.");
        setUploading(false);
      };
      mr.start();
      mediaRef.current = mr;
      startedAt.current = Date.now();
      setRecording(true);
      setRecSecs(0);
      recTimer.current = setInterval(() => setRecSecs((s) => s + 1), 1000);
    } catch {
      setImgErr("Microphone access denied.");
    }
  };
  const stopRec = (cancel: boolean) => {
    cancelledRec.current = cancel;
    mediaRef.current?.stop();
  };

  useEffect(() => {
    if (ready && !profile) router.replace("/app");
  }, [ready, profile, router]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, friendTyping]);

  const onSend = async () => {
    if (!draft.trim()) return;
    if (editing) {
      if (draft.trim() !== editing.body) {
        const res = await editMessage(editing.id, draft);
        if (!res.ok) return setImgErr(res.error ?? "Couldn't edit that message.");
      }
      setEditing(null);
      setDraft("");
      return;
    }
    send(draft, replyTo?.id);
    setDraft("");
    setReplyTo(null);
  };

  const startEdit = (m: DMsg) => {
    setEditing(m);
    setReplyTo(null);
    setImgErr(null);
    setDraft(m.body);
    boxRef.current?.focus();
  };
  const cancelEdit = () => {
    setEditing(null);
    setDraft("");
  };

  const onPickMedia = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) sendFile(file);
  };

  // Cmd/Ctrl-V in the message field. A screenshot arrives as a File on the
  // clipboard, so it takes the same road as a picked one; a text paste has no
  // files and is left to the input.
  const onPasteMedia = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const file = e.clipboardData?.files?.[0];
    if (!file || uploading) return;
    e.preventDefault();
    sendFile(file);
  };

  const sendFile = async (file: File) => {
    setUploading(true);
    setImgErr(null);
    // Compression runs in real time, so a long clip sits here a while — show
    // the percentage rather than an ellipsis that looks stuck.
    const res = await sendMedia(file, replyTo?.id, (f) => setPrep(Math.round(f * 100)));
    setPrep(null);
    if (!res.ok) setImgErr(res.error ?? "Couldn't send that.");
    else setReplyTo(null);
    setUploading(false);
  };

  const onPickSnap = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    setImgErr(null);
    const res = await sendSnap(file);
    if (!res.ok) setImgErr(res.error ?? "Couldn't send snap.");
    setUploading(false);
  };

  // Open a received snap in the fullscreen viewer (records the view).
  const openViewer = async (m: DMsg) => {
    const r = await openSnap(m.id);
    if (r) setSnapView(r);
  };

  // Photos auto-close after 10s (Snapchat-style); videos close when they end.
  useEffect(() => {
    if (!snapView || snapView.kind !== "image") return;
    const t = setTimeout(() => setSnapView(null), 10000);
    return () => clearTimeout(t);
  }, [snapView]);

  // A sealed snap is shown from memory: let it go when the viewer closes.
  useEffect(() => {
    const url = snapView?.url;
    return () => {
      if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
    };
  }, [snapView]);

  if (!ready || !profile) return <main className="min-h-dvh" />;

  return (
    <main className="chat-shell mx-auto flex h-dvh w-full max-w-2xl flex-col overflow-hidden">
      {/* header */}
      <header className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-2 sm:px-3">
        <Link href="/app" aria-label="Back to friends" className="chat-icon-btn w-auto gap-1.5 px-3 text-sm">
          ← <span className="hidden sm:inline">Friends</span>
        </Link>
        <div className="min-w-0 flex-1 text-center">
          <div className="flex items-center justify-center gap-2 text-[15px]">
            <Avatar name={friendName || handle} src={avatarUrl(friendAvatar)} live={friendActive} size={26} />
            <span className={`truncate font-medium ${friendName ? "" : "mono"}`}>{friendName || `@${handle}`}</span>
          </div>
          <div className="truncate text-[11.5px] text-muted">
            {friendTyping ? "typing…" : friendActive ? "active now" : friendStatus || ""}
          </div>
        </div>
        <div className="flex shrink-0 items-center">
          <button
            onClick={() => call.start(handle, false)}
            disabled={call.busy}
            title={`Voice call @${handle}`}
            aria-label={`Voice call @${handle}`}
            className="chat-icon-btn"
          >
            <PhoneIcon />
          </button>
          <button
            onClick={() => call.start(handle, true)}
            disabled={call.busy}
            title={`Video call @${handle}`}
            aria-label={`Video call @${handle}`}
            className="chat-icon-btn"
          >
            <VideoIcon />
          </button>
          <Link
            href={`/app/live/${handle}`}
            title="Go Live — a zero-trace conversation"
            aria-label="Go Live"
            className="chat-icon-btn text-lg leading-none"
          >
            ⚡
          </Link>
          <div className="relative">
          <button
            onClick={() => setMenuOpen((o) => !o)}
            aria-label="More options"
            className="chat-icon-btn text-lg leading-none"
          >
            ⋯
          </button>
          {menuOpen && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(false)} />
              <div className="absolute right-0 top-11 z-20 w-52 overflow-hidden rounded-[var(--r)] border border-border bg-[color:var(--panel)] text-sm shadow-xl">
                <button
                  onClick={toggleTyping}
                  className="flex w-full items-center justify-between px-4 py-2.5 text-left transition hover:bg-[color:var(--border)]"
                >
                  <span>Typing indicator</span>
                  <span className={showTyping ? "text-text" : "text-[color:var(--faint)]"}>{showTyping ? "On" : "Off"}</span>
                </button>
                <div className="hair" />
                <Link
                  href="/app/saved"
                  onClick={() => setMenuOpen(false)}
                  className="block w-full px-4 py-2.5 text-left transition hover:bg-[color:var(--border)]"
                >
                  Saved messages
                </Link>
                <div className="hair" />
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    loadScheduled();
                    setSchedListOpen(true);
                  }}
                  className="flex w-full items-center justify-between px-4 py-2.5 text-left transition hover:bg-[color:var(--border)]"
                >
                  <span>Scheduled</span>
                  {scheduled.length > 0 && <span className="text-[color:var(--faint)]">{scheduled.length}</span>}
                </button>
                <div className="hair" />
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    setReportNote(null);
                    setShowReport(true);
                  }}
                  className="block w-full px-4 py-2.5 text-left transition hover:bg-[color:var(--border)]"
                >
                  Report @{handle}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    onBlock();
                  }}
                  className="block w-full px-4 py-2.5 text-left text-[color:var(--danger)] transition hover:bg-red-500/10"
                >
                  Block @{handle}
                </button>
              </div>
            </>
          )}
          </div>
        </div>
      </header>

      {/* report modal */}
      {showReport && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-6 backdrop-blur-sm"
          onClick={() => setShowReport(false)}
        >
          <div className="idcard w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <p className="label">REPORT @{handle}</p>
            <p className="mt-3 text-sm text-muted">
              Tell us what&apos;s wrong. Reports are private and reviewed by our team.
            </p>
            <textarea
              autoFocus
              value={reportReason}
              onChange={(e) => setReportReason(e.target.value)}
              maxLength={500}
              placeholder="What happened?"
              className="mono mt-4 h-28 w-full resize-none rounded-lg border border-[color:var(--border-strong)] bg-[color:var(--bg)] px-3 py-2.5 text-sm outline-none placeholder:text-[color:var(--faint)] focus:border-[color:var(--focus)]"
            />
            {reportNote && <p className="mt-2 text-sm text-[color:var(--ok)]">{reportNote}</p>}
            <div className="mt-4 flex gap-2">
              <button
                onClick={submitReport}
                disabled={reportBusy || !reportReason.trim()}
                className="btn justify-center px-4 py-2.5 text-sm disabled:opacity-40"
              >
                {reportBusy ? "…" : "Submit report"}
              </button>
              <button onClick={() => setShowReport(false)} className="btn-ghost px-4 py-2.5 text-sm">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* scheduled messages list */}
      {schedListOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-6 backdrop-blur-sm"
          onClick={() => setSchedListOpen(false)}
        >
          <div className="w-full max-w-md rounded-lg border border-border bg-[color:var(--panel)] p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <p className="label">Scheduled messages</p>
              <button onClick={() => setSchedListOpen(false)} className="text-muted transition hover:text-text">✕</button>
            </div>
            {scheduled.length === 0 ? (
              <p className="mt-4 text-sm text-muted">No scheduled messages for this chat.</p>
            ) : (
              <ul className="mt-4 flex max-h-80 flex-col gap-2 overflow-y-auto">
                {scheduled.map((s) => (
                  <li key={s.id} className="rounded-lg border border-border bg-[color:var(--bg)] p-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="label">{new Date(s.at).toLocaleString()}</span>
                      <button
                        onClick={() => cancelScheduled(s.id)}
                        className="shrink-0 text-xs text-[color:var(--faint)] transition hover:text-[color:var(--danger)]"
                      >
                        Cancel
                      </button>
                    </div>
                    <p className="mt-1.5 break-words text-sm">{s.text}</p>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-4 text-xs text-[color:var(--faint)]">Encrypted on your device; delivered at the set time, even if you&apos;re offline.</p>
          </div>
        </div>
      )}

      {/* disappearing-message controls */}
      {status === "ready" && (
        <div className="flex items-center justify-between border-b border-border px-4 py-2">
          <label className="flex items-center gap-2 text-xs text-muted">
            <span>⏲ Disappearing</span>
            <select
              value={clearAfter}
              onChange={(e) => setTimer(Number(e.target.value))}
              className="mono rounded border border-border bg-[color:var(--panel)] px-2 py-1 text-xs text-text outline-none focus:border-[color:var(--focus)]"
            >
              <option value={0}>Off</option>
              <option value={300}>5 min</option>
              <option value={3600}>1 hour</option>
              <option value={86400}>1 day</option>
              <option value={604800}>1 week</option>
            </select>
          </label>
          <button
            onClick={() => {
              if (window.confirm("Clear this chat for both of you? This can't be undone.")) clearChat();
            }}
            className="text-xs text-muted transition hover:text-[color:var(--danger)]"
          >
            Clear chat
          </button>
        </div>
      )}

      {/* pinned banner */}
      {pinnedId && (() => {
        const pin = messages.find((x) => x.id === pinnedId);
        const label = pin
          ? pin.body || (pin.image ? "Photo" : pin.video ? "Video" : pin.audio ? "Voice note" : "Message")
          : "Pinned message";
        return (
          <div className="flex shrink-0 items-center gap-3 border-b border-border bg-[color:var(--panel)] px-4 py-2">
            <span className="label shrink-0">📌 Pinned</span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted">{label}</span>
            <button
              onClick={() => setPin(null)}
              className="shrink-0 text-xs text-[color:var(--faint)] transition hover:text-text"
              title="Unpin"
            >
              ✕
            </button>
          </div>
        );
      })()}

      {/* messages */}
      <div ref={listRef} className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-4">
        {status === "loading" && <p className="mt-8 text-center text-sm text-muted">Loading thread…</p>}
        {status === "notfound" && (
          <div className="mt-10 text-center">
            <p className="text-muted">
              No one goes by <span className="mono text-text">@{handle}</span>.
            </p>
            <Link href="/app" className="btn mt-5 inline-flex">
              ← Back to friends
            </Link>
          </div>
        )}
        {status === "ready" && messages.length === 0 && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
            <p className="mono text-muted">This is the start of your thread with @{handle}.</p>
            <p className="text-sm text-[color:var(--faint)]">Say hi 👋</p>
          </div>
        )}

        {messages.map((m) =>
          m.system ? (
            <div key={m.id} className="my-1 flex justify-center">
              <span className="mono rounded-full bg-[color:var(--panel)] px-3 py-1 text-[11px] text-muted">
                ⏲ {m.body}
              </span>
            </div>
          ) : (
          <div key={m.id} className={`flex flex-col ${m.mine ? "items-end" : "items-start"}`}>
            {/* reply preview */}
            {m.reply && (
              <div className="mb-1 max-w-[78%] rounded-lg border-l-2 border-[color:var(--border-strong)] bg-[color:var(--panel)] px-2.5 py-1">
                <span className="mono text-[11px] text-muted">
                  {m.reply.fromMe ? "You" : `@${handle}`}
                </span>
                <span className="block max-w-[16rem] truncate text-xs text-[color:var(--faint)]">
                  {m.reply.snippet}
                </span>
              </div>
            )}

            {/* bubble — tap to open reaction / reply actions */}
            {m.ephemeral && !m.saved ? (
              (() => {
                const canView = !m.mine && (m.views ?? 0) < 2;
                const label = m.snapKind === "video" ? "Video" : "Photo";
                const status = m.mine
                  ? m.openedAt
                    ? "Opened"
                    : "Delivered"
                  : (m.views ?? 0) === 0
                    ? "Tap to view"
                    : (m.views ?? 0) < 2
                      ? "Tap to replay"
                      : "Opened";
                return (
                  <button
                    onClick={() => (canView ? openViewer(m) : setActiveMsg(activeMsg === m.id ? null : m.id))}
                    className={`flex max-w-[78%] items-center gap-3 rounded-2xl border px-4 py-3 text-left transition ${
                      canView
                        ? "border-[color:var(--accent)] bg-[color:var(--panel)] hover:opacity-90"
                        : "border-border bg-[color:var(--panel)] opacity-80"
                    }`}
                  >
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-[color:var(--border-strong)] text-muted">
                      <SnapIcon className="h-5 w-5" />
                    </span>
                    <span className="min-w-0">
                      <span className="mono block text-sm text-text">
                        {m.mine ? `You sent a ${label.toLowerCase()}` : `${label} snap`}
                      </span>
                      <span className="block text-xs text-[color:var(--faint)]">{status}</span>
                    </span>
                  </button>
                );
              })()
            ) : m.video ? (
              <div className="msg-in max-w-[78%]">
                <Sealed src={m.video} fileKey={fileKey} className="h-48 w-64">
                  {(url) => (
                    <video
                      src={url}
                      controls
                      playsInline
                      preload="metadata"
                      className="max-h-72 w-auto rounded-2xl border border-border"
                    />
                  )}
                </Sealed>
              </div>
            ) : m.audio ? (
              <div
                onClick={unlessSelecting(() => setActiveMsg(activeMsg === m.id ? null : m.id))}
                className="msg-in max-w-[78%] cursor-pointer select-text"
              >
                <Sealed src={m.audio} fileKey={fileKey} className="h-11 w-56">
                  {(url) => <VoicePlayer src={url} secs={m.audioSecs} mine={m.mine} />}
                </Sealed>
              </div>
            ) : (
              <button
                onClick={unlessSelecting(() => setActiveMsg(activeMsg === m.id ? null : m.id))}
                className={`msg-in max-w-[78%] select-text text-left ${m.image ? "" : "block"}`}
              >
                {m.image && (
                  <span className="relative block overflow-hidden rounded-2xl">
                    <Sealed src={m.image} fileKey={fileKey} className="h-56 w-56">
                      {(url) => (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={url}
                          alt="Shared photo"
                          className="max-h-72 w-auto rounded-2xl border border-border object-cover"
                        />
                      )}
                    </Sealed>
                  </span>
                )}
                {m.body && (
                  <div
                    className={`break-words rounded-2xl px-4 py-2.5 text-[15px] leading-snug ${
                      m.image ? "mt-1 " : ""
                    }${
                      m.mine
                        ? "bg-[color:var(--bubble-out-bg)] text-[color:var(--bubble-out-fg)]"
                        : "border border-border bg-[color:var(--panel)] text-text"
                    }`}
                  >
                    <Markdown text={m.body} />
                  </div>
                )}
              </button>
            )}

            {/* reaction chips */}
            {m.reactions.length > 0 && (
              <div className={`mt-0.5 flex gap-1 ${m.mine ? "self-end" : "self-start"}`}>
                {m.reactions.map((r, i) => (
                  <button
                    key={i}
                    onClick={() => r.mine && react(m.id, r.emoji)}
                    title={r.mine ? "Tap to remove" : undefined}
                    className={`rounded-full border px-1.5 py-0.5 text-xs ${
                      r.mine
                        ? "border-[color:var(--border-strong)] bg-[color:var(--panel-2)]"
                        : "border-border bg-[color:var(--panel)]"
                    }`}
                  >
                    {r.emoji}
                  </button>
                ))}
              </div>
            )}

            {m.edited && activeMsg !== m.id && (
              <span className={`mono mt-0.5 px-1 text-[10px] text-[color:var(--faint)] ${m.mine ? "self-end" : "self-start"}`}>
                edited
              </span>
            )}

            {/* timestamp — shown when the bubble is tapped */}
            {activeMsg === m.id && (
              <span className={`mono mt-1 text-[10px] text-[color:var(--faint)] ${m.mine ? "self-end" : "self-start"}`}>
                {m.mine ? "Sent" : "Received"} · {fmtTime(m.created_at)}
                {m.edited ? " · edited" : ""}
              </span>
            )}

            {/* action bar */}
            {activeMsg === m.id && (
              <div
                className={`mt-1 flex items-center gap-0.5 rounded-full border border-border bg-[color:var(--panel)] px-1.5 py-1 ${
                  m.mine ? "self-end" : "self-start"
                }`}
              >
                {QUICK.map((e) => (
                  <button
                    key={e}
                    onClick={() => {
                      react(m.id, e);
                      setActiveMsg(null);
                    }}
                    className="rounded-full px-1.5 py-0.5 text-base transition hover:bg-[color:var(--border)]"
                  >
                    {e}
                  </button>
                ))}
                <span className="mx-1 h-4 w-px bg-[color:var(--border-strong)]" />
                <button
                  onClick={() => {
                    if (editing) cancelEdit();
                    setReplyTo(m);
                    setActiveMsg(null);
                  }}
                  className="px-2 text-xs text-muted transition hover:text-text"
                >
                  Reply
                </button>
                {m.ephemeral && !m.saved && (
                  <>
                    <span className="mx-1 h-4 w-px bg-[color:var(--border-strong)]" />
                    <button
                      onClick={() => {
                        saveSnap(m.id);
                        setActiveMsg(null);
                      }}
                      className="px-2 text-xs text-muted transition hover:text-text"
                    >
                      Save to chat
                    </button>
                  </>
                )}
                <span className="mx-1 h-4 w-px bg-[color:var(--border-strong)]" />
                <button
                  onClick={() => {
                    setPin(pinnedId === m.id ? null : m.id);
                    setActiveMsg(null);
                  }}
                  className="px-2 text-xs text-muted transition hover:text-text"
                >
                  {pinnedId === m.id ? "Unpin" : "Pin"}
                </button>
                {m.body && (
                  <>
                    <span className="mx-1 h-4 w-px bg-[color:var(--border-strong)]" />
                    <button
                      onClick={() => {
                        toggleSave({ id: m.id, text: m.body ?? "", from: m.mine ? "you" : `@${handle}`, handle, savedAt: Date.now() });
                        setActiveMsg(null);
                      }}
                      className="px-2 text-xs text-muted transition hover:text-text"
                    >
                      {isSaved(m.id) ? "Saved ✓" : "Save"}
                    </button>
                  </>
                )}
                {m.mine &&
                  m.body &&
                  !m.ephemeral &&
                  !m.image &&
                  !m.video &&
                  !m.audio &&
                  stillEditable(m.created_at) && (
                    <>
                      <span className="mx-1 h-4 w-px bg-[color:var(--border-strong)]" />
                      <button
                        onClick={() => {
                          startEdit(m);
                          setActiveMsg(null);
                        }}
                        className="px-2 text-xs text-muted transition hover:text-text"
                      >
                        Edit
                      </button>
                    </>
                  )}
                {m.mine && (
                  <>
                    <span className="mx-1 h-4 w-px bg-[color:var(--border-strong)]" />
                    <button
                      onClick={() => {
                        deleteMessage(m.id);
                        setActiveMsg(null);
                      }}
                      className="px-2 text-xs text-[color:var(--danger)] transition hover:opacity-80"
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        ))}

        {(() => {
          const last = messages[messages.length - 1];
          const seen =
            last?.mine && friendSeenAt && new Date(friendSeenAt).getTime() >= new Date(last.created_at).getTime();
          return seen ? (
            <span className="mono self-end pr-1 text-[10px] text-[color:var(--faint)]">Seen</span>
          ) : null;
        })()}

        {friendTyping && (
          <div className="msg-in self-start rounded-2xl border border-border bg-[color:var(--panel)] px-4 py-3">
            <span className="typing-dots flex gap-1">
              <i /> <i /> <i />
            </span>
          </div>
        )}
      </div>

      {/* edit chip */}
      {editing && (
        <div className="flex items-center justify-between border-t border-border px-4 py-2 text-xs">
          <span className="min-w-0 truncate text-muted">
            Editing: <span className="text-[color:var(--faint)]">{editing.body}</span>
          </span>
          <button onClick={cancelEdit} aria-label="Cancel editing" className="ml-3 shrink-0 text-muted hover:text-text">
            ✕
          </button>
        </div>
      )}

      {/* reply chip */}
      {replyTo && (
        <div className="flex items-center justify-between border-t border-border px-4 py-2 text-xs">
          <span className="min-w-0 truncate text-muted">
            Replying to {replyTo.mine ? "yourself" : `@${handle}`}:{" "}
            <span className="inline-flex items-center gap-1 text-[color:var(--faint)]">
              {replyTo.image && !replyTo.body ? (<><CameraIcon className="h-3.5 w-3.5" /> Photo</>) : replyTo.body}
            </span>
          </span>
          <button onClick={() => setReplyTo(null)} className="ml-3 shrink-0 text-muted hover:text-text">
            ✕
          </button>
        </div>
      )}
      {imgErr && <p className="border-t border-border px-4 py-2 text-xs text-[color:var(--danger)]">{imgErr}</p>}

      {/* composer */}
      {recording ? (
        <div className="pb-safe flex items-center gap-3 border-t border-border px-4 pt-3">
          <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-red-500" />
          <span className="mono flex-1 text-sm text-[color:var(--danger)]">Recording… {mmss(recSecs)}</span>
          <button onClick={() => stopRec(true)} className="btn-ghost px-4 py-2.5 text-sm">
            Cancel
          </button>
          <button onClick={() => stopRec(false)} className="btn px-4 py-2.5 text-sm">
            Send
          </button>
        </div>
      ) : (
        <div className="pb-safe relative flex items-center gap-2 border-t border-border px-3 pt-3">
          {schedOpen && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setSchedOpen(false)} />
              <div className="absolute bottom-full left-3 z-20 mb-2 w-72 rounded-lg border border-border bg-[color:var(--panel)] p-3 shadow-xl">
                <p className="label">Schedule this message</p>
                <input
                  type="datetime-local"
                  value={schedAt}
                  onChange={(e) => setSchedAt(e.target.value)}
                  className="mono mt-2 w-full rounded-lg border border-[color:var(--border-strong)] bg-[color:var(--bg)] px-3 py-2 text-sm outline-none focus:border-[color:var(--focus)]"
                />
                {schedErr && <p className="mt-2 text-xs text-[color:var(--danger)]">{schedErr}</p>}
                <div className="mt-2 flex justify-end gap-2">
                  <button onClick={() => setSchedOpen(false)} className="btn-ghost px-3 py-1.5 text-xs">Cancel</button>
                  <button onClick={doSchedule} disabled={!draft.trim() || !schedAt || !!editing} className="btn px-3 py-1.5 text-xs disabled:opacity-40">Schedule</button>
                </div>
                <p className="mt-2 text-[11px] text-[color:var(--faint)]">Encrypted now, delivered at the set time — even if you&apos;re offline.</p>
              </div>
            </>
          )}
          <input
            type="file"
            // Photo types stay explicit on purpose: iOS transcodes HEIC to JPEG
            // only when the list names jpeg. video/* is a wildcard so nothing in
            // the library shows up greyed out.
            accept="image/png,image/jpeg,image/webp,image/gif,video/*"
            ref={fileRef}
            className="hidden"
            onChange={onPickMedia}
          />
          <input
            type="file"
            accept="image/*,video/*"
            capture="environment"
            ref={snapRef}
            className="hidden"
            onChange={onPickSnap}
          />
          {trayOpen && (
            <>
              <div className="fixed inset-0 z-10 sm:hidden" onClick={() => setTrayOpen(false)} />
              <div className="absolute bottom-full left-3 z-20 mb-2 flex w-60 flex-col overflow-hidden rounded-[var(--r)] border border-border bg-[color:var(--panel)] py-1 text-sm shadow-xl sm:hidden">
                <button
                  onClick={() => { setTrayOpen(false); fileRef.current?.click(); }}
                  disabled={status !== "ready" || uploading}
                  className="flex items-center gap-3 px-4 py-3 text-left transition hover:bg-[color:var(--border)] disabled:opacity-40"
                >
                  <CameraIcon /> Photo or video
                </button>
                <button
                  onClick={() => { setTrayOpen(false); snapRef.current?.click(); }}
                  disabled={status !== "ready" || uploading}
                  className="flex items-center gap-3 px-4 py-3 text-left transition hover:bg-[color:var(--border)] disabled:opacity-40"
                >
                  <SnapIcon /> View-once snap
                </button>
                <button
                  onClick={() => { setTrayOpen(false); setSchedErr(null); setSchedOpen(true); }}
                  disabled={status !== "ready" || !draft.trim()}
                  className="flex items-center gap-3 px-4 py-3 text-left transition hover:bg-[color:var(--border)] disabled:opacity-40"
                >
                  <ClockIcon /> Schedule this message
                </button>
              </div>
            </>
          )}
          <button
            onClick={() => setTrayOpen((o) => !o)}
            disabled={status !== "ready"}
            aria-label="Attach or schedule"
            aria-expanded={trayOpen}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-border text-muted transition hover:text-text disabled:opacity-40 sm:hidden"
          >
            {prep !== null ? <span className="mono text-[11px] tabular-nums">{prep}%</span> : uploading ? "…" : <PlusIcon className={`h-5 w-5 transition-transform ${trayOpen ? "rotate-45" : ""}`} />}
          </button>
          <button
            onClick={() => {
              setSchedErr(null);
              setSchedOpen((o) => !o);
            }}
            disabled={status !== "ready" || !draft.trim()}
            title="Schedule this message"
            aria-label="Schedule this message"
            className="hidden h-12 w-12 shrink-0 place-items-center rounded-full border border-border text-muted transition hover:border-[color:var(--accent)] hover:text-text disabled:opacity-40 sm:grid"
          >
            <ClockIcon />
          </button>
          <textarea
            ref={boxRef}
            value={draft}
            onChange={(e) => {
            setDraft(e.target.value);
            setTyping(true);
            }}
            onFocus={() => setTrayOpen(false)}
            onKeyDown={(e) => {
            if (!sendsMessage({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) return;
            e.preventDefault(); // or Enter also inserts the newline it just sent on
            onSend();
            }}
            onPaste={onPasteMedia}
            disabled={status !== "ready"}
            maxLength={2000}
            placeholder={status === "ready" ? "Message @" + handle + "…" : "…"}
            rows={1}
            className="min-h-[44px] min-w-0 flex-1 resize-none rounded-3xl border border-border bg-[color:var(--panel)] px-4 py-2.5 text-base leading-6 outline-none placeholder:text-[color:var(--faint)] focus:border-[color:var(--focus)] disabled:opacity-50 sm:min-h-[52px] sm:px-5 sm:py-3.5"
          />
          {/* On a phone: + (photo, snap, schedule), the text box, then the mic until
              there is something to send, when it becomes send. Wider screens show all. */}
          <button
            onClick={() => fileRef.current?.click()}
            disabled={status !== "ready" || uploading}
            title="Send a photo or video"
            aria-label="Send a photo or video"
            className="hidden h-12 w-12 shrink-0 place-items-center rounded-full border border-border text-muted transition hover:border-[color:var(--accent)] hover:text-text disabled:opacity-40 sm:grid"
          >
            {prep !== null ? <span className="mono text-[11px] tabular-nums">{prep}%</span> : uploading ? "…" : <CameraIcon />}
          </button>
          <button
            onClick={startRec}
            disabled={status !== "ready" || uploading}
            title="Record a voice note"
            aria-label="Record a voice note"
            className={`${draft.trim() ? "hidden sm:grid" : "grid"} h-11 w-11 shrink-0 place-items-center rounded-full border border-border text-muted transition hover:border-[color:var(--accent)] hover:text-text disabled:opacity-40 sm:h-12 sm:w-12`}
          >
            <MicIcon />
          </button>
          <button
            onClick={() => snapRef.current?.click()}
            disabled={status !== "ready" || uploading}
            title="Send a view-once snap (photo or video)"
            aria-label="Send a view-once snap"
            className="hidden h-12 w-12 shrink-0 place-items-center rounded-full border border-border text-muted transition hover:border-[color:var(--accent)] hover:text-text disabled:opacity-40 sm:grid"
          >
            {uploading ? "…" : <SnapIcon />}
          </button>
          <button
            onClick={onSend}
            disabled={status !== "ready" || !draft.trim()}
            title="Send"
            aria-label="Send message"
            className={`${draft.trim() ? "grid" : "hidden sm:grid"} h-11 w-11 shrink-0 place-items-center rounded-full bg-[color:var(--bubble-out-bg)] text-[color:var(--bubble-out-fg)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 sm:h-12 sm:w-12`}
          >
            <SendIcon />
          </button>
        </div>
      )}

      {/* Snap viewer — fullscreen, view-once. Tap or timeout to close. */}
      {snapView && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black"
          onClick={() => setSnapView(null)}
        >
          <div className="relative flex max-h-full max-w-full items-center justify-center">
            {snapView.kind === "video" ? (
              <video
                src={snapView.url}
                autoPlay
                playsInline
                onEnded={() => setSnapView(null)}
                className="max-h-[100dvh] max-w-full"
              />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={snapView.url} alt="Snap" className="max-h-[100dvh] max-w-full object-contain" />
            )}
          </div>
          <button
            onClick={(e) => {
              e.stopPropagation();
              setSnapView(null);
            }}
            aria-label="Close"
            className="absolute right-[max(1rem,env(safe-area-inset-right))] top-[max(1rem,env(safe-area-inset-top))] grid h-10 w-10 place-items-center rounded-full bg-white/10 text-lg text-white backdrop-blur transition hover:bg-white/20"
          >
            ✕
          </button>
          <span className="pointer-events-none absolute bottom-6 left-0 right-0 text-center text-xs text-white/50">
            Tap anywhere to close
          </span>
        </div>
      )}
    </main>
  );
}
