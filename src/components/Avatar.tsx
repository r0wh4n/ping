// A handle's first letter in a ring (or their photo), with a white dot while
// they're online. The home page's phone mockup and the app draw the same one.
export default function Avatar({ name, live, size, src }: { name: string; live?: boolean; size?: number; src?: string }) {
  const dot = size ? Math.round(size / 4) : undefined;
  return (
    <span className="ps-avatar" style={size ? { width: size, height: size, fontSize: Math.round(size * 0.4) } : undefined} aria-hidden="true">
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" className="h-full w-full rounded-full object-cover" />
      ) : (
        name.charAt(0).toUpperCase()
      )}
      {live && <span className="ps-avatar-dot" style={dot ? { width: dot, height: dot } : undefined} />}
    </span>
  );
}
