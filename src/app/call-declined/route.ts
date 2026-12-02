// Decline tapped on the phone's own ringing screen: Android's call
// notification or lock-screen call screen, or the iPhone's call screen. That
// runs without the site, so the app posts { caller, callee } here and this
// tells the caller, the same way the site's own Decline does: an "end"
// broadcast with reason "declined" on calls:<caller> (see useCall).
// ponytail: no sign-in, like calls:<id> itself, a public channel anyone with
// the public key can already broadcast to. Private channels would fix both.

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { caller?: unknown; callee?: unknown } | null;
  const caller = String(body?.caller ?? "");
  const callee = String(body?.callee ?? "");
  if (!ID.test(caller) || !ID.test(callee) || caller === callee) return new Response("bad request", { status: 400 });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return new Response("not configured", { status: 500 });

  const res = await fetch(`${url}/realtime/v1/api/broadcast`, {
    method: "POST",
    headers: { apikey: anon, "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ topic: `calls:${caller}`, event: "end", payload: { from: callee, reason: "declined" } }],
    }),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  return new Response(null, { status: res?.ok ? 204 : 502 });
}
