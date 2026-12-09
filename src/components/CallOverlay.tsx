"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useCall } from "@/hooks/useCall";
import { primeAudio } from "@/lib/ringtone";
import type { Profile } from "@/hooks/useProfile";

type CallApi = { start: (username: string, video?: boolean) => void; busy: boolean };
const Ctx = createContext<CallApi>({ start: () => {}, busy: false });

/** Call a friend from anywhere under /app. */
export const useCallUI = () => useContext(Ctx);

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

// Always muted: the call's sound plays from <Audio> below. An unmuted remote
// video played it a second time, so every video call had a doubled voice.
const Video = ({ stream, mirror, className }: { stream: MediaStream | null; mirror?: boolean; className?: string }) => {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      className={className}
      style={mirror ? { transform: "scaleX(-1)" } : undefined}
    />
  );
};

// Remote audio needs an element to actually play; on a voice call there is no
// visible video tile to carry it.
const Audio = ({ stream }: { stream: MediaStream | null }) => {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return <audio ref={ref} autoPlay />;
};

const Round = ({
  onClick,
  label,
  danger,
  active,
  children,
}: {
  onClick: () => void;
  label: string;
  danger?: boolean;
  active?: boolean;
  children: React.ReactNode;
}) => (
  <button
    onClick={onClick}
    aria-label={label}
    title={label}
    aria-pressed={active}
    className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-full border backdrop-blur transition ${
      danger
        ? "border-transparent bg-[color:var(--danger)] text-black"
        : active
          ? "border-transparent bg-white text-black"
          : "border-[color:var(--border-strong)] bg-black/50 hover:border-[color:var(--focus)]"
    }`}
  >
    {children}
  </button>
);

const Icon = ({ d, slash }: { d: string; slash?: boolean }) => (
  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
    {slash && <line x1="3" y1="3" x2="21" y2="21" />}
  </svg>
);

const PHONE = "M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.3 1.8.6 2.6a2 2 0 0 1-.4 2.1L8 9.6a16 16 0 0 0 6 6l1.2-1.2a2 2 0 0 1 2.1-.5c.8.3 1.7.5 2.6.6a2 2 0 0 1 1.7 2z";
const MIC = "M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zM5 10a7 7 0 0 0 14 0M12 19v3";
const CAM = "M23 7l-7 5 7 5V7zM14 5H3a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2z";
const SPEAKER = "M11 5 6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14";
const FLIP =
  "M11 19H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5M13 5h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-5M18 22l-3-3 3-3M6 2l3 3-3 3M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z";

export function CallProvider({ profile, children }: { profile: Profile | null; children: React.ReactNode }) {
  const call = useCall(profile);
  const {
    state, peer, withVideo, muted, camOn, peerMuted, peerCamOn, facing, canFlip, speaker,
    error, localStream, remoteStream, startedAt, debug, tracelog,
  } = call;
  // Tick a clock while connected and derive the duration from it, rather than
  // storing elapsed seconds — that would mean a setState in the effect body.
  const [now, setNow] = useState(0);
  // Unlock audio on the first interaction anywhere in the app, so a call that
  // arrives later can actually ring instead of being blocked by autoplay rules.
  useEffect(() => {
    const on = () => primeAudio();
    window.addEventListener("pointerdown", on, { once: true });
    window.addEventListener("keydown", on, { once: true });
    return () => {
      window.removeEventListener("pointerdown", on);
      window.removeEventListener("keydown", on);
    };
  }, []);

  useEffect(() => {
    if (!startedAt) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [startedAt]);
  const secs = startedAt ? Math.max(0, (now - startedAt) / 1000) : 0;

  const open = state !== "idle";
  const line =
    state === "calling" ? "Calling…"
    : state === "ringing" ? `Incoming ${withVideo ? "video" : "voice"} call`
    : state === "connecting" ? "Connecting…"
    : state === "connected" ? mmss(secs)
    : error ?? "Call ended";

  // What fills the screen on a video call: them once connected, unless they
  // turned their camera off; me while it rings out, like a mirror.
  const live = state === "calling" || state === "connecting" || state === "connected";
  const theirs = withVideo && state === "connected" && peerCamOn && !!remoteStream?.getVideoTracks().length;
  const mine = withVideo && camOn && !!localStream && (state === "calling" || state === "connecting");
  const pip = withVideo && camOn && !!localStream && state === "connected";
  const selfie = facing === "user";

  return (
    <Ctx.Provider value={{ start: call.start, busy: open }}>
      {children}
      {open && (
        // The picture sits behind; the header and the controls are pinned to
        // the top and bottom edges over it. Laid out in one column before, a
        // phone's tall camera picture pushed the controls off the screen, so a
        // video call had no visible mute, camera or end button.
        <div className="fixed inset-0 z-[60] overflow-hidden bg-black">
          <Audio stream={remoteStream} />
          {theirs && <Video stream={remoteStream} className="absolute inset-0 h-full w-full object-cover" />}
          {mine && <Video stream={localStream} mirror={selfie} className="absolute inset-0 h-full w-full object-cover" />}
          {(theirs || mine) && (
            <>
              <div className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-black/80 to-transparent" />
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-52 bg-gradient-to-t from-black/90 to-transparent" />
            </>
          )}

          <div className="relative flex h-full flex-col items-center justify-between pb-[max(2rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] pr-[max(1.25rem,env(safe-area-inset-right))] pt-[max(3rem,env(safe-area-inset-top))]">
            <div className="flex flex-col items-center gap-2 text-center">
              <p className="label">{line}</p>
              <p className="mono text-2xl">@{peer?.username ?? ""}</p>
              {state === "connected" && (
                <p className="text-xs text-[color:var(--faint)]">
                  End-to-end encrypted{peerMuted ? " · they're muted" : ""}
                </p>
              )}
              {/* A failed call used to look identical to a ringing one. Say what went wrong. */}
              {error && state !== "connected" && (
                <p className="mono mt-1 max-w-xs text-sm text-[color:var(--danger)]">{error}</p>
              )}
              {debug && tracelog.length > 0 && (
                <pre className="mono mt-3 max-h-40 max-w-full overflow-auto whitespace-pre-wrap rounded-lg border border-[color:var(--border-strong)] bg-[color:var(--panel)] p-2 text-left text-[10px] leading-snug text-[color:var(--faint)]">
                  {tracelog.join("\n")}
                </pre>
              )}
            </div>

            {!theirs && !mine && (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
                <div className="mono text-6xl text-[color:var(--faint)]">@</div>
                {withVideo && state === "connected" && !peerCamOn && (
                  <p className="text-sm text-[color:var(--faint)]">Camera off</p>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-center gap-3">
              {state === "ringing" ? (
                <>
                  <Round onClick={call.decline} label="Decline call" danger>
                    <Icon d={PHONE} slash />
                  </Round>
                  <Round onClick={call.accept} label="Accept call" active>
                    <Icon d={PHONE} />
                  </Round>
                </>
              ) : (
                <>
                  {live && localStream && (
                    <Round onClick={call.toggleMute} label={muted ? "Unmute" : "Mute"} active={muted}>
                      <Icon d={MIC} slash={muted} />
                    </Round>
                  )}
                  {live && speaker !== null && (
                    <Round onClick={() => void call.toggleSpeaker()} label="Speaker" active={speaker}>
                      <Icon d={SPEAKER} />
                    </Round>
                  )}
                  {live && withVideo && localStream && (
                    <Round onClick={call.toggleCam} label={camOn ? "Turn camera off" : "Turn camera on"} active={!camOn}>
                      <Icon d={CAM} slash={!camOn} />
                    </Round>
                  )}
                  {live && withVideo && canFlip && camOn && (
                    <Round onClick={() => void call.flipCam()} label="Switch camera">
                      <Icon d={FLIP} />
                    </Round>
                  )}
                  {state !== "ended" && (
                    <Round onClick={call.hangup} label="End call" danger>
                      <Icon d={PHONE} slash />
                    </Round>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Me, small, in the corner — below the header, clear of the safe area. */}
          {pip && (
            <Video
              stream={localStream}
              mirror={selfie}
              className="absolute right-[max(1rem,env(safe-area-inset-right))] top-[calc(max(3rem,env(safe-area-inset-top))+5.5rem)] h-36 w-24 rounded-xl border border-[color:var(--border-strong)] object-cover sm:h-44 sm:w-32"
            />
          )}
        </div>
      )}
    </Ctx.Provider>
  );
}
