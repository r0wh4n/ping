"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { openMediaUrl } from "@/lib/crypto";
import { isSealed } from "@/hooks/useDM";

// Hands its child a URL the browser can play. A sealed DM file is downloaded
// and opened on this device once it scrolls into view, so opening a long
// thread doesn't pull every video in it. Older files pass straight through.
export default function Sealed({
  src,
  fileKey,
  className,
  children,
}: {
  src: string;
  fileKey: CryptoKey | null;
  className: string; // the placeholder's size, close to what replaces it
  children: (url: string) => ReactNode;
}) {
  const sealed = isSealed(src);
  const box = useRef<HTMLSpanElement>(null);
  const [opened, setOpened] = useState<{ src: string; url: string | null } | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!sealed || !fileKey || !el) return;
    let gone = false;
    let made: string | null = null;
    const io = new IntersectionObserver(async ([e]) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      const blob = await openMediaUrl(src, fileKey);
      if (gone) return;
      made = blob ? URL.createObjectURL(blob) : null;
      setOpened({ src, url: made });
    });
    io.observe(el);
    return () => {
      gone = true;
      io.disconnect();
      if (made) URL.revokeObjectURL(made);
    };
  }, [src, fileKey, sealed]);

  if (!sealed) return <>{children(src)}</>;
  const done = opened?.src === src ? opened : null;
  if (done?.url) return <>{children(done.url)}</>;
  const failed = !fileKey || (done && !done.url);
  return (
    <span
      ref={box}
      className={`grid place-items-center rounded-2xl border border-border bg-[color:var(--panel)] text-xs text-[color:var(--faint)] ${className}`}
    >
      {failed ? "🔒 Can't open on this device" : "Decrypting…"}
    </span>
  );
}
