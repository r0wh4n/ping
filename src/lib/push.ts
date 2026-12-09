import { supabase } from "@/lib/supabase";

const VAPID_PUBLIC = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "";
const TOKEN_KEY = "ping.pushToken";
const VOIP_KEY = "ping.voipToken";
// Set when someone turns alerts off in Settings, so a launch doesn't quietly
// register this device again. Signing out forgets it (it was that person's choice).
const OFF_KEY = "ping.pushOff";

export function pushOff(): boolean {
  try {
    return localStorage.getItem(OFF_KEY) === "1";
  } catch {
    return false;
  }
}

// The app shells inject window.Capacitor before the page runs, so these checks
// are synchronous and a browser never loads any Capacitor code.
type Cap = { isNativePlatform(): boolean; getPlatform(): string; isPluginAvailable(name: string): boolean };
const cap = (): Cap | undefined =>
  typeof window === "undefined" ? undefined : (window as unknown as { Capacitor?: Cap }).Capacitor;

/** Inside the iOS or Android app rather than a browser. */
export function inNativeApp(): boolean {
  return !!cap()?.isNativePlatform();
}

type Handle = { remove: () => Promise<void> };
type PingCalls = {
  voipToken(): Promise<{ token: string }>;
  /** ringing: end only a call still ringing, not one answered on the call screen. */
  endCall(o: { caller: string; ringing?: boolean }): Promise<void>;
  // The global plugin proxy hands back the handle itself, not always a promise.
  addListener(event: "voipToken", fn: (e: { token: string }) => void): Handle | Promise<Handle>;
  addListener(event: "callEnded", fn: (e: { caller: string }) => void): Handle | Promise<Handle>;
};

/**
 * The iPhone app's CallKit bridge (PingCallsPlugin), present only in builds
 * that ring calls on the phone's own call screen. Android's marker plugin of
 * the same name has no methods, so this is iOS only.
 */
export function pingCalls(): PingCalls | null {
  const c = cap();
  if (!c?.isNativePlatform() || c.getPlatform() !== "ios" || !c.isPluginAvailable("PingCalls")) return null;
  return ((window as unknown as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor?.Plugins?.PingCalls ??
    null) as PingCalls | null;
}

/**
 * The iPhone app's loudspeaker/earpiece switch (PingSpeakerPlugin), present
 * only in builds that have it. A page can't choose the earpiece on an iPhone.
 */
type PingSpeaker = { set(o: { on?: boolean }): Promise<void> };
export function pingSpeaker(): PingSpeaker | null {
  const c = cap();
  if (!c?.isNativePlatform() || c.getPlatform() !== "ios" || !c.isPluginAvailable("PingSpeaker")) return null;
  return ((window as unknown as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor?.Plugins?.PingSpeaker ??
    null) as PingSpeaker | null;
}

/**
 * Stores this iPhone's VoIP push token, the one calls ring through. It needs no
 * notification permission (CallKit is its own permission), so it's saved on
 * every launch, and again whenever iOS hands out a new one.
 */
export async function saveVoipToken(userId: string): Promise<void> {
  const calls = pingCalls();
  if (!calls) return;
  const save = async (token: string) => {
    if (!token || pushOff()) return; // a rotated token arriving after Settings turned calls off
    const { error } = await supabase
      .from("device_tokens")
      .upsert(
        { token, user_id: userId, platform: "voip", native_calls: true, last_seen: new Date().toISOString() },
        { onConflict: "token" }
      );
    if (error) return;
    try {
      localStorage.setItem(VOIP_KEY, token);
    } catch {
      /* the row is what matters */
    }
  };
  await calls.addListener("voipToken", (e) => void save(e.token));
  await save((await calls.voipToken()).token);
}

/** An iOS or Android app build that carries the push plugin. */
export function nativePushSupported(): boolean {
  const c = cap();
  return !!c?.isNativePlatform() && c.isPluginAvailable("PushNotifications");
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

export function pushSupported(): boolean {
  if (nativePushSupported()) return true;
  if (inNativeApp()) return false; // app shells have no web push
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** Whether alerts are on, off or blocked, in a browser or the apps. */
export async function pushPermission(): Promise<"granted" | "denied" | "prompt"> {
  if (nativePushSupported()) {
    const { PushNotifications } = await import("@capacitor/push-notifications");
    const { receive } = await PushNotifications.checkPermissions();
    return receive === "granted" ? "granted" : receive === "denied" ? "denied" : "prompt";
  }
  if (typeof Notification === "undefined") return "denied";
  return Notification.permission === "default" ? "prompt" : Notification.permission;
}

// Asks Firebase (Android) or APNs (iOS) for this install's token. Rejects if the
// device can't register.
async function registerNative(): Promise<string> {
  const { PushNotifications } = await import("@capacitor/push-notifications");
  // Heads-up banners need a high-importance channel; every FCM message names it.
  // Android only: iOS rejects, which the catch ignores.
  await PushNotifications.createChannel({ id: "messages", name: "Messages", importance: 4 }).catch(() => {});
  return new Promise<string>((resolve, reject) => {
    const handles: Promise<{ remove: () => Promise<void> }>[] = [];
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      handles.forEach((h) => h.then((x) => x.remove()));
      settle();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("Timed out registering for alerts."))), 15000);
    handles.push(PushNotifications.addListener("registration", (t) => finish(() => resolve(t.value))));
    handles.push(PushNotifications.addListener("registrationError", (e) => finish(() => reject(new Error(e.error)))));
    PushNotifications.register().catch((e) => finish(() => reject(e)));
  });
}

// Stores this install's token for the signed-in person. Also run on each launch,
// since FCM and APNs rotate tokens now and then.
// ponytail: a token another account still holds (a shared phone that never
// signed out) fails the upsert under RLS; sign-out deletes the row, so that
// stays rare. A security-definer claim function fixes it if it ever matters.
export async function saveNativeToken(userId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const token = await registerNative();
    const { error } = await supabase
      .from("device_tokens")
      .upsert(
        {
          token,
          user_id: userId,
          platform: cap()?.getPlatform() === "ios" ? "ios" : "android",
          // Builds with their own ringing screen get calls as data-only pushes.
          native_calls: !!cap()?.isPluginAvailable("PingCalls"),
          last_seen: new Date().toISOString(),
        },
        { onConflict: "token" }
      );
    if (error) return { ok: false, error: error.message };
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch {
      /* the row is what matters */
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Couldn't register for alerts." };
  }
}

// Requests permission, registers the service worker, subscribes to push, and
// stores the subscription for the current user. Idempotent. In the apps it asks
// for the notification permission and stores an FCM or APNs token instead.
export async function enablePush(userId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    localStorage.removeItem(OFF_KEY);
  } catch {
    /* storage blocked */
  }
  if (nativePushSupported()) {
    const { PushNotifications } = await import("@capacitor/push-notifications");
    let { receive } = await PushNotifications.checkPermissions();
    if (receive !== "granted" && receive !== "denied") receive = (await PushNotifications.requestPermissions()).receive;
    if (receive !== "granted") return { ok: false, error: "denied" };
    void saveVoipToken(userId); // calls ring again too (iPhone builds with CallKit)
    return saveNativeToken(userId);
  }
  if (!pushSupported()) return { ok: false, error: "unsupported" };
  if (!VAPID_PUBLIC) return { ok: false, error: "Push isn't configured on the server." };

  const perm = await Notification.requestPermission();
  if (perm !== "granted") return { ok: false, error: "denied" };

  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC) as BufferSource,
    });
  }

  const j = sub.toJSON();
  if (!j.endpoint || !j.keys?.p256dh || !j.keys?.auth) {
    return { ok: false, error: "Could not read the push subscription." };
  }

  const { error } = await supabase.from("push_subscriptions").upsert(
    { user_id: userId, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth },
    { onConflict: "endpoint" }
  );
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

// Signing out ends notifications on this device too, or a shared phone keeps
// showing the last person's messages. Removes the stored subscription while
// the session can still do so, then unsubscribes the browser. Best effort: a
// browser that refuses never blocks signing out.
export async function disablePush(): Promise<void> {
  try {
    localStorage.removeItem(OFF_KEY);
  } catch {
    /* storage blocked */
  }
  if (nativePushSupported()) {
    try {
      const token = localStorage.getItem(TOKEN_KEY);
      if (token) await supabase.from("device_tokens").delete().eq("token", token);
      localStorage.removeItem(TOKEN_KEY);
      // Calls stop ringing this iPhone for the person signing out.
      const voip = localStorage.getItem(VOIP_KEY);
      if (voip) await supabase.from("device_tokens").delete().eq("token", voip);
      localStorage.removeItem(VOIP_KEY);
      const { PushNotifications } = await import("@capacitor/push-notifications");
      await PushNotifications.unregister();
    } catch {
      /* sign out regardless */
    }
    return;
  }
  if (!pushSupported()) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return;
    await supabase.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
    await sub.unsubscribe();
  } catch {
    /* sign out regardless */
  }
}

/** Settings' switch: stop message alerts and call rings on this device until it's turned back on. */
export async function turnOffPush(): Promise<void> {
  await disablePush();
  try {
    localStorage.setItem(OFF_KEY, "1");
  } catch {
    /* storage blocked */
  }
}

/** Whether this device gets alerts now: the app has permission and isn't switched off; a browser holds a subscription. */
export async function pushActive(): Promise<boolean> {
  if (pushOff()) return false;
  if (nativePushSupported()) return (await pushPermission()) === "granted";
  if (!pushSupported()) return false;
  const reg = await navigator.serviceWorker.getRegistration();
  return !!(await reg?.pushManager.getSubscription());
}
