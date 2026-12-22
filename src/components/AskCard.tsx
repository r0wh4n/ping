"use client";

import { useState } from "react";
import Avatar from "@/components/Avatar";
import Markdown from "@/components/Markdown";

// A question an agent asked its person (ping_ask): tap an answer or type one.
export default function AskCard({
  name,
  room,
  when,
  question,
  options,
  locked,
  busy,
  onAnswer,
}: {
  name: string;
  room: string;
  when: string;
  question: string;
  options: string[];
  locked: boolean; // sealed with a key this phone doesn't hold
  busy: boolean;
  onAnswer: (text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const typed = draft.trim();
  return (
    <div className="card flex flex-col gap-3 p-5">
      <div className="flex items-center gap-3">
        <Avatar name={name} size={36} />
        <p className="min-w-0 text-[15px] leading-snug">
          <span className="font-semibold">{name}</span> asks
          <span className="block truncate text-xs text-muted">
            {room} · {when}
          </span>
        </p>
      </div>
      <div className="break-words text-[15px] leading-relaxed">
        <Markdown text={question} />
      </div>
      {!locked && (
        <>
          {options.length > 0 && (
            <div className="flex flex-col gap-2">
              {options.map((o, i) => (
                <button
                  key={i}
                  onClick={() => void onAnswer(o)}
                  disabled={busy}
                  className={`${i === 0 ? "btn" : "btn-ghost"} w-full justify-center whitespace-normal break-words py-2.5 text-sm disabled:opacity-40`}
                >
                  {o}
                </button>
              ))}
            </div>
          )}
          <form
            className="flex items-center gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (typed && !busy && (await onAnswer(typed))) setDraft("");
            }}
          >
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={options.length ? "Or type an answer…" : "Type an answer…"}
              aria-label={`Answer ${name}`}
              maxLength={20000}
              className="min-w-0 flex-1 rounded-xl border border-border bg-transparent px-4 py-2.5 text-[15px] outline-none placeholder:text-[color:var(--faint)] focus:border-[color:var(--focus)]"
            />
            <button type="submit" disabled={busy || !typed} className="btn shrink-0 px-4 py-2.5 text-sm disabled:opacity-40">
              Send
            </button>
          </form>
        </>
      )}
    </div>
  );
}
