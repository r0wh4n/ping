import Link from "next/link";
import { createContext, useContext, useState, type ReactNode } from "react";

/** Sign out, after a second tap that says so: one stray tap shouldn't drop the session. */
export function SignOut({ onSignOut, className }: { onSignOut: () => void; className: string }) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button onClick={() => setAsking(true)} className={className}>
        Sign out
      </button>
    );
  return (
    <div className="flex flex-col gap-2 px-3 py-2">
      <span className="text-muted">Sign out of Ping on this device?</span>
      <div className="flex gap-2">
        <button onClick={onSignOut} className="btn-ghost flex-1 justify-center whitespace-nowrap px-3 py-1.5 text-sm !border-red-500/40 text-[color:var(--danger)]">
          Sign out
        </button>
        <button onClick={() => setAsking(false)} className="btn-ghost flex-1 justify-center whitespace-nowrap px-3 py-1.5 text-sm">
          Cancel
        </button>
      </div>
    </div>
  );
}

/** True when Chat and Work show side by side (app/layout.tsx), so each bar names only its own half. */
export const SplitView = createContext(false);

/** The round icon button style the bar's side buttons share. */
export const round =
  "flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border border-border bg-[color:var(--bg-2)] text-text transition hover:border-[color:var(--border-strong)]";

// Ping is two things on a phone: chatting with people, and the agents doing work
// for you. The app opens on one bar that switches between them, like ChatGPT's
// Chat | Work: account menu on the left, the switch in the middle, and the
// screen's main action on the right.
export default function AppTabs({
  active,
  username,
  onSignOut,
  action,
}: {
  active: "chats" | "agents";
  username: string;
  onSignOut: () => void;
  action?: ReactNode;
}) {
  const split = useContext(SplitView);
  const tab = (key: "chats" | "agents", href: string, label: string) => (
    <Link
      href={href}
      aria-current={active === key ? "page" : undefined}
      className={`rounded-full px-5 py-2 text-[15px] font-medium transition ${
        active === key ? "bg-[color:var(--bubble-out-bg)] text-[color:var(--bubble-out-fg)]" : "text-muted hover:text-text"
      }`}
    >
      {label}
    </Link>
  );
  return (
    // Solid black, no backdrop-blur: a blur makes the header the containing block
    // for fixed children, and the menu's full-screen backdrop would shrink to it.
    <header className="app-bar sticky top-0 z-30 flex items-center justify-between gap-3 bg-black px-4 py-3">
      {/* ponytail: <details> instead of a menu component; the backdrop closes it on an outside tap. */}
      {/* Side by side, the account menu lives on the Chat half only. */}
      {split && active === "agents" ? <div className="w-11" /> : <details className="relative">
        <summary aria-label="Account" className={`${round} list-none [&::-webkit-details-marker]:hidden`}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M4 8h16M4 16h10" />
          </svg>
        </summary>
        <div className="fixed inset-0 z-30" onClick={(e) => e.currentTarget.closest("details")?.removeAttribute("open")} />
        <div className="card absolute left-0 top-14 z-40 flex min-w-56 flex-col gap-1 p-2 text-sm">
          <span className="mono px-3 py-2 text-muted">@{username}</span>
          <Link href="/app/settings" className="rounded-lg px-3 py-2 transition hover:bg-white/5">
            Settings
          </Link>
          <SignOut onSignOut={onSignOut} className="rounded-lg px-3 py-2 text-left transition hover:bg-white/5" />
        </div>
      </details>}
      <nav className="flex gap-1 rounded-full border border-border bg-[color:var(--bg-2)] p-1">
        {(!split || active === "chats") && tab("chats", "/app", "Chat")}
        {(!split || active === "agents") && tab("agents", "/app/agents", "Work")}
      </nav>
      <div className="flex w-11 justify-end">{action}</div>
    </header>
  );
}
