"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ChangeEvent } from "react";
import QRCode from "qrcode";
import { useProfile, type Profile } from "@/hooks/useProfile";
import { supabase } from "@/lib/supabase";
import { avatarUrl, squarePhoto } from "@/lib/avatar";
import { cleanText } from "@/lib/profanity";
import { enablePush, inNativeApp, pushActive, pushPermission, pushSupported, turnOffPush } from "@/lib/push";
import Avatar from "@/components/Avatar";
import { SignOut, round } from "@/components/AppTabs";

// Profile (name, photo, status, handle) and app settings, opened from the
// account menu on the Chat | Work bar. The same page runs in the iOS and
// Android apps, which load the site.
export default function SettingsPage() {
  const router = useRouter();
  const { profile, ready, signOut, deleteAccount } = useProfile();
  // Signed out (here or elsewhere) → back to the login screen.
  useEffect(() => {
    if (ready && !profile) router.replace("/app");
  }, [ready, profile, router]);
  if (!profile) return <main className="min-h-dvh" />;
  return <Settings profile={profile} onSignOut={signOut} onDeleteAccount={deleteAccount} />;
}

type Push = "loading" | "on" | "off" | "busy" | "denied" | "unsupported";

function Settings({
  profile,
  onSignOut,
  onDeleteAccount,
}: {
  profile: Profile;
  onSignOut: () => void;
  onDeleteAccount: () => Promise<{ ok: boolean; error?: string }>;
}) {
  // ---- profile ----
  const [saved, setSaved] = useState({ name: "", status: "" });
  const [name, setName] = useState("");
  const [status, setStatus] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [profileNote, setProfileNote] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoErr, setPhotoErr] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<boolean | null>(null); // null while loading
  const [receiptsErr, setReceiptsErr] = useState<string | null>(null);

  useEffect(() => {
    supabase
      .from("profiles")
      .select("display_name,status,avatar,read_receipts")
      .eq("id", profile.id)
      .maybeSingle()
      .then(({ data }) => {
        setReceipts(data?.read_receipts !== false);
        const n = data?.display_name ? String(data.display_name) : "";
        const s = data?.status ? String(data.status) : "";
        setSaved({ name: n, status: s });
        setName(n);
        setStatus(s);
        setAvatar(data?.avatar ? String(data.avatar) : null);
      });
  }, [profile.id]);

  // Account-wide, so it follows you to every device. Off works both ways.
  const toggleReceipts = async () => {
    if (receipts === null) return;
    const next = !receipts;
    setReceipts(next);
    setReceiptsErr(null);
    const { error } = await supabase.from("profiles").update({ read_receipts: next }).eq("id", profile.id);
    if (error) {
      setReceipts(!next);
      setReceiptsErr("Couldn't save. Try again.");
    }
  };

  const dirty = name.trim() !== saved.name || status.trim() !== saved.status;
  const saveProfile = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setProfileNote(null);
    const next = { name: cleanText(name.trim()).slice(0, 40), status: cleanText(status.trim()).slice(0, 60) };
    const { error } = await supabase
      .from("profiles")
      .update({ display_name: next.name, status: next.status })
      .eq("id", profile.id);
    setSaving(false);
    if (error) return setProfileNote("Couldn't save. Try again.");
    setSaved(next);
    setName(next.name);
    setStatus(next.status);
    setProfileNote("Saved");
  };

  // A new photo gets a new file name, so friends never see a cached old one;
  // the old file goes once the profile points at the new one.
  const setPhoto = async (path: string | null) => {
    const { error } = await supabase.from("profiles").update({ avatar: path }).eq("id", profile.id);
    if (error) throw error;
    if (avatar) void supabase.storage.from("avatars").remove([avatar]);
    setAvatar(path);
  };
  const pickPhoto = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || photoBusy) return;
    setPhotoBusy(true);
    setPhotoErr(null);
    const path = `${profile.id}/${Date.now()}.jpg`;
    try {
      const blob = await squarePhoto(file);
      // Storage's default 1 h cache: the CDN keeps serving a removed photo until
      // it expires, so a long one would outlive "Remove" and account deletion.
      const up = await supabase.storage.from("avatars").upload(path, blob, { contentType: "image/jpeg" });
      if (up.error) throw up.error;
      await setPhoto(path).catch((err) => {
        void supabase.storage.from("avatars").remove([path]);
        throw err;
      });
    } catch {
      setPhotoErr("Couldn't use that photo. Try another one.");
    }
    setPhotoBusy(false);
  };
  const removePhoto = async () => {
    setPhotoBusy(true);
    setPhotoErr(null);
    await setPhoto(null).catch(() => setPhotoErr("Couldn't remove the photo."));
    setPhotoBusy(false);
  };

  // ---- invite link ----
  // Settings renders only in the browser (after the session loads), so window is there.
  const link = `${window.location.origin}/u/${profile.username}`;
  const [qr, setQr] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    QRCode.toDataURL(link, { margin: 1, width: 200, color: { dark: "#08080a", light: "#f5f5f6" } })
      .then(setQr)
      .catch(() => {});
  }, [link]);
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked */
    }
  };
  const share = async () => {
    if (!navigator.share) return copyLink();
    try {
      await navigator.share({ title: "Add me on Ping", text: `Add me on Ping — @${profile.username}`, url: link });
    } catch {
      /* dismissed */
    }
  };

  // ---- notifications on this device ----
  const [push, setPush] = useState<Push>("loading");
  const [pushErr, setPushErr] = useState<string | null>(null);
  useEffect(() => {
    (async () => {
      if (!pushSupported()) return setPush("unsupported");
      if ((await pushPermission()) === "denied") return setPush("denied");
      setPush((await pushActive()) ? "on" : "off");
    })();
  }, []);
  const togglePush = async () => {
    setPushErr(null);
    if (push === "on") {
      setPush("busy");
      await turnOffPush();
      return setPush("off");
    }
    setPush("busy");
    const res = await enablePush(profile.id);
    if (res.ok) setPush("on");
    else if (res.error === "denied") setPush("denied");
    else if (res.error === "unsupported") setPush("unsupported");
    else {
      setPush("off");
      setPushErr(res.error ?? "Couldn't turn on notifications.");
    }
  };

  // ---- blocked people ----
  const [blocked, setBlocked] = useState<{ id: string; username: string }[] | null>(null);
  useEffect(() => {
    (async () => {
      const { data: rows } = await supabase.from("blocks").select("blocked").eq("blocker", profile.id);
      const ids = (rows ?? []).map((r) => String(r.blocked));
      if (!ids.length) return setBlocked([]);
      const { data: people } = await supabase.from("profiles").select("id,username").in("id", ids);
      setBlocked((people ?? []).map((p) => ({ id: String(p.id), username: String(p.username) })));
    })();
  }, [profile.id]);
  const unblock = async (id: string) => {
    const { error } = await supabase.from("blocks").delete().eq("blocker", profile.id).eq("blocked", id);
    if (!error) setBlocked((b) => (b ?? []).filter((p) => p.id !== id));
  };

  // ---- delete account ----
  const [showDelete, setShowDelete] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [deleteErr, setDeleteErr] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const canDelete = deleteConfirm.trim().replace(/^@/, "").toLowerCase() === profile.username;
  const removeAccount = async () => {
    if (deleting || !canDelete) return;
    setDeleting(true);
    setDeleteErr(null);
    const res = await onDeleteAccount();
    if (!res.ok) {
      setDeleteErr(res.error ?? "Couldn't delete your account.");
      setDeleting(false);
    }
    // on success the auth state flips and the page goes back to the login screen
  };

  const build = process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA?.slice(0, 7);
  const input =
    "w-full rounded-lg border border-[color:var(--border-strong)] bg-[color:var(--bg)] px-3 py-2.5 outline-none placeholder:text-[color:var(--faint)] focus:border-[color:var(--focus)]";

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col">
      <header className="app-bar sticky top-0 z-30 flex items-center gap-3 bg-black px-4 py-3">
        <Link href="/app" aria-label="Back" className={round}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </Link>
        <h1 className="text-lg font-semibold tracking-tight">Settings</h1>
      </header>

      <div className="pb-safe flex flex-col gap-5 px-5 py-6">
        {/* profile */}
        <section className="idcard">
          <p className="label">PROFILE</p>
          <div className="mt-5 flex items-center gap-4">
            <Avatar name={name || profile.username} src={avatarUrl(avatar)} size={72} />
            <div className="flex flex-wrap gap-2">
              <label className={`btn-ghost cursor-pointer px-3 py-1.5 text-sm ${photoBusy ? "pointer-events-none opacity-40" : ""}`}>
                {photoBusy ? "…" : avatar ? "Change photo" : "Add photo"}
                <input type="file" accept="image/*" onChange={pickPhoto} className="hidden" />
              </label>
              {avatar && (
                <button onClick={removePhoto} disabled={photoBusy} className="btn-ghost px-3 py-1.5 text-sm disabled:opacity-40">
                  Remove
                </button>
              )}
            </div>
          </div>
          {photoErr && <p className="mt-2 text-sm text-[color:var(--danger)]">{photoErr}</p>}

          <label className="mt-5 block text-sm text-muted" htmlFor="set-name">
            Name
          </label>
          <input
            id="set-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setProfileNote(null);
            }}
            onKeyDown={(e) => e.key === "Enter" && saveProfile()}
            maxLength={40}
            placeholder="How friends see you"
            className={`mt-1.5 ${input}`}
          />
          <label className="mt-4 block text-sm text-muted" htmlFor="set-status">
            Status
          </label>
          <input
            id="set-status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setProfileNote(null);
            }}
            onKeyDown={(e) => e.key === "Enter" && saveProfile()}
            maxLength={60}
            placeholder="what's up?"
            className={`mt-1.5 ${input}`}
          />
          <div className="mt-4 flex items-center gap-3">
            <button onClick={saveProfile} disabled={saving || !dirty} className="btn px-5 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-40">
              {saving ? "Saving…" : "Save"}
            </button>
            {profileNote && <span className="text-sm text-muted">{profileNote}</span>}
          </div>
          <p className="mt-4 text-xs text-[color:var(--faint)]">
            Your name, photo and status are public: anyone with your link can see them.
          </p>

          <div className="my-5 hair" />
          <dl className="kv">
            <dt>handle</dt>
            <dd className="mono">@{profile.username}</dd>
          </dl>
          <p className="mt-2 text-xs text-[color:var(--faint)]">Your handle is how you sign in, so it can&apos;t be changed.</p>
          <div className="mt-4 flex items-center gap-4">
            {qr && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={qr} alt="Your Ping QR code" width={88} height={88} className="shrink-0 rounded-lg" />
            )}
            <div className="min-w-0 flex-1">
              <div className="mono truncate rounded-lg border border-[color:var(--border-strong)] bg-[color:var(--bg)] px-3 py-2 text-sm text-muted">
                {link}
              </div>
              <div className="mt-2 flex gap-2">
                <button onClick={share} className="btn flex-1 justify-center py-2 text-sm">
                  Share
                </button>
                <button onClick={copyLink} className="btn-ghost justify-center px-4 py-2 text-sm">
                  {copied ? "Copied ✓" : "Copy"}
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* notifications */}
        <section className="card p-5">
          <p className="label">NOTIFICATIONS</p>
          <div className="mt-4 flex items-center justify-between gap-4">
            <span className="min-w-0">
              <span className="block">On this device</span>
              <span className="block text-sm text-muted">Messages and calls from friends</span>
            </span>
            {(push === "on" || push === "off" || push === "busy") && (
              <button
                role="switch"
                aria-checked={push === "on"}
                aria-label="Notifications on this device"
                onClick={togglePush}
                disabled={push === "busy"}
                className={`relative h-7 w-12 shrink-0 rounded-full border transition disabled:opacity-60 ${
                  push === "on" ? "border-white bg-white" : "border-[color:var(--border-strong)] bg-[color:var(--bg-2)]"
                }`}
              >
                <span
                  className={`absolute top-0.5 h-[22px] w-[22px] rounded-full transition-all ${
                    push === "on" ? "left-[22px] bg-black" : "left-0.5 bg-[color:var(--muted)]"
                  }`}
                />
              </button>
            )}
          </div>
          {push === "denied" && (
            <p className="mt-3 text-sm text-muted">
              {inNativeApp()
                ? "Notifications are off for Ping in your phone's Settings. Turn them on there, then come back."
                : "Notifications are blocked for this site. Allow them in your browser's site settings, then reload."}
            </p>
          )}
          {push === "unsupported" && (
            <p className="mt-3 text-sm text-muted">
              This browser can&apos;t show Ping notifications. On iPhone, add Ping to your Home Screen (Safari → Share → Add to Home
              Screen) and open it from there, or get the Ping app.
            </p>
          )}
          {pushErr && <p className="mt-3 text-sm text-[color:var(--danger)]">{pushErr}</p>}
        </section>

        {/* privacy */}
        <section className="card p-5">
          <p className="label">PRIVACY</p>
          <p className="mt-4 text-sm text-muted">
            Only friends can message or call you, and your messages are end-to-end encrypted.
          </p>
          <div className="mt-5 flex items-center justify-between gap-4">
            <span className="min-w-0">
              <span className="block">Read receipts</span>
              <span className="block text-sm text-muted">
                Show &quot;Seen&quot; when you&apos;ve read a message. Turn off and you won&apos;t see anyone else&apos;s either.
              </span>
            </span>
            {receipts !== null && (
              <button
                role="switch"
                aria-checked={receipts}
                aria-label="Read receipts"
                onClick={toggleReceipts}
                className={`relative h-7 w-12 shrink-0 rounded-full border transition ${
                  receipts ? "border-white bg-white" : "border-[color:var(--border-strong)] bg-[color:var(--bg-2)]"
                }`}
              >
                <span
                  className={`absolute top-0.5 h-[22px] w-[22px] rounded-full transition-all ${
                    receipts ? "left-[22px] bg-black" : "left-0.5 bg-[color:var(--muted)]"
                  }`}
                />
              </button>
            )}
          </div>
          {receiptsErr && <p className="mt-2 text-sm text-[color:var(--danger)]">{receiptsErr}</p>}
          <p className="mt-5 text-sm">Blocked</p>
          {blocked === null ? (
            <p className="mt-2 text-sm text-[color:var(--faint)]">…</p>
          ) : blocked.length === 0 ? (
            <p className="mt-2 text-sm text-[color:var(--faint)]">You haven&apos;t blocked anyone.</p>
          ) : (
            <>
              <ul className="mt-2 flex flex-col divide-y divide-[color:var(--border)]">
                {blocked.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-3 py-2.5">
                    <span className="mono truncate">@{p.username}</span>
                    <button onClick={() => unblock(p.id)} className="btn-ghost shrink-0 px-3 py-1.5 text-sm">
                      Unblock
                    </button>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-[color:var(--faint)]">Unblocking doesn&apos;t make you friends again; add them if you want to talk.</p>
            </>
          )}
        </section>

        {/* account */}
        <section className="card flex flex-col gap-1 p-3 text-sm">
          <Link href="/privacy" className="rounded-lg px-3 py-2.5 transition hover:bg-white/5">
            Privacy policy
          </Link>
          <SignOut onSignOut={onSignOut} className="rounded-lg px-3 py-2.5 text-left transition hover:bg-white/5" />
          {!showDelete && (
            <button
              onClick={() => setShowDelete(true)}
              className="rounded-lg px-3 py-2.5 text-left text-[color:var(--danger)] transition hover:bg-white/5"
            >
              Delete account
            </button>
          )}
        </section>

        {showDelete && (
          <section className="card p-5 !border-red-500/20">
            <p className="label text-[color:var(--danger)]">DELETE ACCOUNT</p>
            <p className="mt-3 text-sm text-muted">
              This permanently deletes your account, your profile photo, your friends, and every message, photo, video and voice note
              you&apos;ve sent or received. Groups you started stay, without your name. Agent rooms you own aren&apos;t removed, so delete
              those first. It can&apos;t be undone.
            </p>
            <p className="mt-3 text-sm text-muted">
              Type <span className="mono text-text">@{profile.username}</span> to confirm.
            </p>
            <input
              value={deleteConfirm}
              onChange={(e) => {
                setDeleteConfirm(e.target.value);
                setDeleteErr(null);
              }}
              onKeyDown={(e) => e.key === "Enter" && removeAccount()}
              placeholder={`@${profile.username}`}
              autoCapitalize="none"
              autoCorrect="off"
              className={`mono mt-3 ${input} focus:border-red-400`}
            />
            {deleteErr && <p className="mt-2 text-sm text-[color:var(--danger)]">{deleteErr}</p>}
            <div className="mt-4 flex items-center gap-2">
              <button
                onClick={removeAccount}
                disabled={deleting || !canDelete}
                className="btn-ghost justify-center !border-red-500/50 text-[color:var(--danger)] hover:!border-red-400 hover:!bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {deleting ? "Deleting…" : "Delete everything"}
              </button>
              <button
                onClick={() => {
                  setShowDelete(false);
                  setDeleteConfirm("");
                  setDeleteErr(null);
                }}
                className="btn-ghost"
              >
                Cancel
              </button>
            </div>
          </section>
        )}

        {build && <p className="mono text-center text-xs text-[color:var(--faint)]">build {build}</p>}
      </div>
    </main>
  );
}
