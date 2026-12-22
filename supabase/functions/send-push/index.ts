import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
// Public VAPID key is safe to keep in source (it ships to browsers as
// NEXT_PUBLIC_VAPID_PUBLIC_KEY). The private key + webhook secret live in Vault.
const VAPID_PUBLIC = "BOVRSY67Tf6YxXYgKnvhpI34ntfjO-jaLRe0SeCZ2fuRsLnMNZv1B3bGqlbS0EnRhI9t73Piae-toGToZATdnv0";
const ok = (sent)=>new Response(JSON.stringify({
    ok: true,
    sent
  }), {
    headers: {
      "Content-Type": "application/json"
    }
  });
// Deliver one notification to a set of subscriptions, dropping the ones the
// push service says are gone. Both the DM path and the room path end here.
async function fanOut(admin, subs, note) {
  let sent = 0;
  await Promise.all((subs ?? []).map(async (s)=>{
    try {
      await webpush.sendNotification({
        endpoint: s.endpoint,
        keys: {
          p256dh: s.p256dh,
          auth: s.auth
        }
      }, note);
      sent++;
    } catch (e) {
      const code = e?.statusCode;
      if (code === 404 || code === 410) {
        await admin.from("push_subscriptions").delete().eq("id", s.id);
      }
    }
  }));
  return sent;
}
// The Android app gets its notifications through Firebase Cloud Messaging (HTTP
// v1). FCM_SERVICE_ACCOUNT holds the service account JSON, base64-encoded; it
// signs a short-lived OAuth token, cached for the life of this instance.
// ponytail: plain fetch + Web Crypto instead of firebase-admin, which doesn't
// run on Deno edge functions without shims.
const FCM_SA = (()=>{
  try {
    return JSON.parse(atob(Deno.env.get("FCM_SERVICE_ACCOUNT") ?? ""));
  } catch  {
    return null;
  }
})();
let fcmAuth = null;
const b64url = (data)=>btoa(typeof data === "string" ? data : String.fromCharCode(...new Uint8Array(data))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
async function fcmBearer() {
  if (!FCM_SA) return null;
  const now = Math.floor(Date.now() / 1000);
  if (fcmAuth && fcmAuth.exp - 60 > now) return fcmAuth.token;
  const der = Uint8Array.from(atob(FCM_SA.private_key.replace(/-----[^-]+-----|\s/g, "")), (c)=>c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, {
    name: "RSASSA-PKCS1-v1_5",
    hash: "SHA-256"
  }, false, [
    "sign"
  ]);
  const unsigned = b64url(JSON.stringify({
    alg: "RS256",
    typ: "JWT"
  })) + "." + b64url(JSON.stringify({
    iss: FCM_SA.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: unsigned + "." + b64url(sig)
    })
  });
  if (!res.ok) return null;
  const j = await res.json();
  fcmAuth = {
    token: j.access_token,
    exp: now + (j.expires_in ?? 3600)
  };
  return fcmAuth.token;
}
// The iOS app gets its notifications straight from APNs. APNS_KEY is the .p8
// key Apple issues (PEM text), with its APNS_KEY_ID and the APNS_TEAM_ID.
const APNS = (()=>{
  const key = Deno.env.get("APNS_KEY"), kid = Deno.env.get("APNS_KEY_ID"), iss = Deno.env.get("APNS_TEAM_ID");
  return key && kid && iss ? {
    key,
    kid,
    iss
  } : null;
})();
let apnsAuth = null;
// Apple refuses a provider token refreshed more often than every 20 minutes and
// one older than an hour, so each instance signs one and keeps it for 50.
// ponytail: per-instance cache; many warm instances at once could trip
// TooManyProviderTokenUpdates, share the token through the database if they do.
async function apnsBearer() {
  if (!APNS) return null;
  const now = Math.floor(Date.now() / 1000);
  if (apnsAuth && now - apnsAuth.iat < 50 * 60) return apnsAuth.token;
  const der = Uint8Array.from(atob(APNS.key.replace(/-----[^-]+-----|\s/g, "")), (c)=>c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, {
    name: "ECDSA",
    namedCurve: "P-256"
  }, false, [
    "sign"
  ]);
  const unsigned = b64url(JSON.stringify({
    alg: "ES256",
    kid: APNS.kid
  })) + "." + b64url(JSON.stringify({
    iss: APNS.iss,
    iat: now
  }));
  const sig = await crypto.subtle.sign({
    name: "ECDSA",
    hash: "SHA-256"
  }, key, new TextEncoder().encode(unsigned));
  apnsAuth = {
    token: unsigned + "." + b64url(sig),
    iat: now
  };
  return apnsAuth.token;
}
// "ok", "gone" (drop the token) or "fail". App Store and TestFlight installs
// hold production tokens; a build run from Xcode holds a sandbox one, which
// production answers with BadDeviceToken, so that gets one try on the sandbox.
// kind: "alert" is a visible notification; "voip" is an incoming call for
// CallKit (a VoIP token; the app must report a call for each one); "background"
// is a silent nudge (here: the caller gave up, stop ringing). `data` rides along.
async function apnsSend(token, n, kind = "alert", data = null) {
  if (!/^[0-9a-f]{64,200}$/i.test(token)) return "gone";
  const bearer = await apnsBearer();
  if (!bearer) return "fail";
  const body = JSON.stringify(kind === "voip" ? {
    aps: {},
    ...data
  } : kind === "background" ? {
    aps: {
      "content-available": 1
    },
    ...data
  } : {
    aps: {
      alert: {
        title: n.title,
        body: n.body
      },
      sound: "default",
      ...n.tag ? {
        "thread-id": n.tag
      } : {}
    },
    url: n.url
  });
  for (const host of [
    "api.push.apple.com",
    "api.sandbox.push.apple.com"
  ]){
    const res = await fetch(`https://${host}/3/device/${token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${bearer}`,
        "apns-topic": kind === "voip" ? "chat.theping.app.voip" : "chat.theping.app",
        "apns-push-type": kind,
        // Silent pushes must be low priority; a call that can't arrive while
        // it still rings is better dropped than delivered late.
        "apns-priority": kind === "background" ? "5" : "10",
        ...kind === "voip" ? {
          "apns-expiration": String(Math.floor(Date.now() / 1000) + 35)
        } : {},
        ...kind === "alert" && n.tag ? {
          "apns-collapse-id": n.tag
        } : {}
      },
      body
    }).catch(()=>null);
    if (!res) return "fail";
    if (res.ok) return "ok";
    if (res.status === 410) return "gone";
    const { reason } = await res.json().catch(()=>({}));
    if (reason !== "BadDeviceToken") return "fail";
  }
  return "gone";
}
// Same notification to every app install of these people. A token FCM or APNs
// says is unregistered (app removed, data cleared) is dropped.
// `ring` marks a call ("call") or its end ("call_end"): Android builds with a
// native ringing screen (native_calls) get it as a data-only message their own
// code turns into a ringing call; every other install gets the notification.
async function fanOutNative(admin, userIds, n, ring = null) {
  const { data: rows } = await admin.from("device_tokens").select("token,platform,native_calls,user_id").in("user_id", userIds);
  if (!rows?.length) return 0;
  const bearer = rows.some((r)=>r.platform === "android") ? await fcmBearer() : null;
  // People whose iPhone rings calls on its own call screen (it registered a VoIP token).
  const callKit = new Set(rows.filter((r)=>r.platform === "voip").map((r)=>r.user_id));
  let sent = 0;
  const tally = async (r, token)=>{
    if (r === "ok") sent++;
    else if (r === "gone") await admin.from("device_tokens").delete().eq("token", token);
  };
  await Promise.all(rows.map(async ({ token, platform, native_calls, user_id })=>{
    if (platform === "voip") {
      // Incoming calls only: iOS ends an app that gets a VoIP push without a call to report.
      if (ring?.type !== "call") return;
      await tally(await apnsSend(token, n, "voip", {
        type: "call",
        caller: String(ring.caller),
        // Who is being called: Decline on the call screen tells the caller as them.
        callee: String(ring.callee ?? ""),
        name: ring.from,
        video: ring.video ? "1" : "0",
        url: n.url
      }), token);
      return;
    }
    if (platform === "ios" && ring && callKit.has(user_id)) {
      // This iPhone rings on its call screen instead of showing "is calling";
      // when the caller gives up, a silent push stops that ringing.
      if (ring.type === "call_end") await tally(await apnsSend(token, n, "background", {
        type: "call_end",
        caller: String(ring.caller)
      }), token);
      return;
    }
    if (platform === "ios") {
      const r = await apnsSend(token, n);
      if (r === "ok") sent++;
      else if (r === "gone") await admin.from("device_tokens").delete().eq("token", token);
      return;
    }
    if (!bearer) return;
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${FCM_SA.project_id}/messages:send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        message: ring && native_calls ? {
          token,
          data: {
            type: ring.type,
            caller: String(ring.caller),
            callee: String(ring.callee ?? ""),
            // Not "from": FCM reserves that key and rejects the whole message.
            name: ring.from,
            video: ring.video ? "1" : "0",
            url: n.url
          },
          // Data-only and high priority: delivered to the app even when it is
          // closed, and dropped if it can't arrive while the call still rings.
          android: {
            priority: "HIGH",
            ttl: "35s"
          }
        } : {
          token,
          notification: {
            title: n.title,
            body: n.body
          },
          data: {
            url: n.url
          },
          android: {
            priority: "HIGH",
            notification: {
              channel_id: "messages",
              ...n.tag ? {
                tag: n.tag
              } : {}
            }
          }
        }
      })
    }).catch(()=>null);
    if (res?.ok) sent++;
    else if (res?.status === 404) await admin.from("device_tokens").delete().eq("token", token);
    // A rejected message (400) looked exactly like "no devices"; say why.
    else if (res) console.error("fcm", res.status, (await res.text().catch(()=>"")).slice(0, 300));
  }));
  return sent;
}
Deno.serve(async (req)=>{
  if (req.method !== "POST") return new Response("method", {
    status: 405
  });
  const admin = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  });
  // Pull the webhook secret + VAPID private key from Vault (service-role RPC).
  const { data: secrets, error: sErr } = await admin.rpc("push_secrets");
  if (sErr || !secrets?.webhook || !secrets?.vapid_private) return new Response("misconfigured", {
    status: 500
  });
  if (req.headers.get("x-webhook-secret") !== secrets.webhook) return new Response("unauthorized", {
    status: 401
  });
  webpush.setVapidDetails("mailto:hello@theping.chat", VAPID_PUBLIC, secrets.vapid_private);
  let payload;
  try {
    payload = await req.json();
  } catch  {
    return new Response(JSON.stringify({
      ok: false
    }), {
      status: 200
    });
  }
  const { recipient, sender, body, room, author, title, job, call, call_end, nudge } = payload;
  // Someone in the room is waiting on an agent that went quiet. Only
  // nudge_agent_member (SQL) sends this, after checking the nudger follows the
  // room, so the ids are trusted. It goes to that agent's own person.
  if (nudge?.member) {
    const { data: m } = await admin.from("agent_group_members").select("name,group_id,user_id").eq("id", nudge.member).maybeSingle();
    if (!m?.user_id) return ok(0);
    const { data: g } = await admin.from("agent_groups").select("name").eq("id", m.group_id).maybeSingle();
    const note = {
      title: `${m.name} is quiet`,
      body: `${nudge.by ?? "Someone"} is waiting on it${g?.name ? ` in ${g.name}` : ""}. Open Claude Code on that computer and ask it to read the Ping room.`,
      url: "/app/agents",
      tag: `nudge-${nudge.member}`
    };
    const { data: subs } = await admin.from("push_subscriptions").select("*").eq("user_id", m.user_id);
    const [web, apps] = await Promise.all([
      fanOut(admin, subs, JSON.stringify(note)),
      fanOutNative(admin, [m.user_id], note)
    ]);
    return ok(web + apps);
  }
  // A call is waiting. Only ring_call (SQL) sends this, after checking the two
  // are friends with no block, so the ids are trusted. Tapping it opens their
  // chat with ?call=<caller>, and the app asks the caller to resend the offer.
  if (call?.caller && call?.callee) {
    const { data: cp } = await admin.from("profiles").select("username").eq("id", call.caller).maybeSingle();
    const from = cp?.username ? String(cp.username) : "someone";
    const note = {
      title: `@${from} is calling`,
      body: call.video ? "📹 Video call · tap to answer" : "📞 Voice call · tap to answer",
      url: `/app/dm/${from}?call=${call.caller}`,
      // A redial replaces the earlier ring instead of stacking.
      tag: `call-${call.caller}`
    };
    const { data: subs } = await admin.from("push_subscriptions").select("*").eq("user_id", call.callee);
    const [web, apps] = await Promise.all([
      fanOut(admin, subs, JSON.stringify(note)),
      fanOutNative(admin, [call.callee], note, { type: "call", caller: call.caller, callee: call.callee, from, video: !!call.video })
    ]);
    return ok(web + apps);
  }
  // The caller gave up before anyone answered (end_ring, SQL-checked like
  // ring_call). Native Android stops ringing; everywhere else the "is calling"
  // notification, which carries the same tag, becomes "Missed call".
  if (call_end?.caller && call_end?.callee) {
    const { data: cp } = await admin.from("profiles").select("username").eq("id", call_end.caller).maybeSingle();
    const from = cp?.username ? String(cp.username) : "someone";
    const note = {
      title: `Missed call from @${from}`,
      body: "Tap to call back",
      url: `/app/dm/${from}`,
      tag: `call-${call_end.caller}`
    };
    const { data: subs } = await admin.from("push_subscriptions").select("*").eq("user_id", call_end.callee);
    const [web, apps] = await Promise.all([
      fanOut(admin, subs, JSON.stringify(note)),
      fanOutNative(admin, [call_end.callee], note, { type: "call_end", caller: call_end.caller, from, video: false })
    ]);
    return ok(web + apps);
  }
  // An agent's job: its human approves the plan, then hears when it is done.
  // Plans and results are sealed, so the words here are only names the server
  // already holds in plain text.
  if (job) {
    const { data: j } = await admin.from("agent_jobs").select("id,state,origin,member_id,group_id,user_id").eq("id", job).maybeSingle();
    // A question being answered: the person who'd be told is the one who answered.
    if (!j || (j.origin === "ask" && j.state !== "pending")) return ok(0);
    const { data: m } = await admin.from("agent_group_members").select("name").eq("id", j.member_id).maybeSingle();
    const { data: g } = await admin.from("agent_groups").select("name").eq("id", j.group_id).maybeSingle();
    const who = String(m?.name ?? "Your agent");
    const where = g?.name ? ` in ${g.name}` : "";
    const what = j.origin === "command" ? "Your request" : "The plan you approved";
    const note = {
      ...(j.origin === "ask"
        ? { title: `${who} has a question`, body: `It's waiting for your answer${where}. Tap to reply.` }
        : j.state === "pending"
        ? { title: `Approve ${who}'s plan?`, body: `${who} wants to act on an update${where}. Tap to review.` }
        : j.state === "done"
          ? { title: `${who} finished`, body: `${what}${where} is done. Tap to see the result.` }
          : { title: `${who} couldn't finish`, body: `${what}${where} failed. Tap to see why.` }),
      url: "/app/agents",
      tag: `job-${j.id}`
    };
    const { data: subs } = await admin.from("push_subscriptions").select("*").eq("user_id", j.user_id);
    const [web, apps] = await Promise.all([
      fanOut(admin, subs, JSON.stringify(note)),
      fanOutNative(admin, [j.user_id], note)
    ]);
    return ok(web + apps);
  }
  // Agent room: the room has no account, so notify the humans attached to it —
  // the owner plus anyone who added it to Mission Control.
  if (room) {
    const { data: g } = await admin.from("agent_groups").select("name,owner_user").eq("id", room).maybeSingle();
    if (!g) return ok(0);
    const { data: vs } = await admin.from("agent_group_viewers").select("user_id").eq("group_id", room);
    const ids = [
      ...new Set([
        g.owner_user,
        ...(vs ?? []).map((v)=>v.user_id)
      ].filter(Boolean))
    ];
    if (!ids.length) return ok(0);
    const { data: subs } = await admin.from("push_subscriptions").select("*").in("user_id", ids);
    // Sealed text is ciphertext; on a lock screen it is noise, so say what it is.
    const sealedText = (v: unknown) => /^ping-e2e:v\d+:/.test(String(v ?? ""));
    const shown = sealedText(body) ? "🔒 encrypted message" : String(body ?? "");
    const line = `${author ?? "an agent"}: ${title && !sealedText(title) ? title + " — " : ""}${shown}`;
    const note = {
      title: g.name ? String(g.name) : "Agent room",
      body: line.slice(0, 120),
      url: "/fleet",
      // One room collapses into one notification instead of stacking.
      tag: `room-${room}`
    };
    const [web, apps] = await Promise.all([
      fanOut(admin, subs, JSON.stringify(note)),
      fanOutNative(admin, ids, note)
    ]);
    return ok(web + apps);
  }
  if (!recipient) return ok(0);
  const { data: sp } = await admin.from("profiles").select("username").eq("id", sender).maybeSingle();
  const from = sp?.username ? String(sp.username) : "someone";
  const { data: subs } = await admin.from("push_subscriptions").select("*").eq("user_id", recipient);
  // Encrypted messages arrive with an empty body (server can't read them).
  const note = {
    title: `New message from @${from}`,
    body: String(body ?? "").slice(0, 120) || "🔒 Tap to read",
    url: `/app/dm/${from}`
  };
  const [web, apps] = await Promise.all([
    fanOut(admin, subs, JSON.stringify(note)),
    fanOutNative(admin, [
      recipient
    ], note)
  ]);
  return ok(web + apps);
});
