"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import type { Profile } from "@/hooks/useProfile";
import { nativePushSupported, pushOff, pushPermission, saveNativeToken, saveVoipToken } from "@/lib/push";

// In the apps: tapping a notification opens the chat it's about, and an install
// that already allows alerts refreshes its token on every launch, since FCM and
// APNs rotate them now and then. Does nothing in a browser.
export function useNativePush(profile: Profile | null) {
  const router = useRouter();

  useEffect(() => {
    if (!nativePushSupported()) return;
    let alive = true;
    let handle: { remove: () => Promise<void> } | undefined;
    import("@capacitor/push-notifications").then(async ({ PushNotifications }) => {
      const h = await PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
        const url = notification.data?.url;
        if (typeof url === "string" && url.startsWith("/")) router.push(url);
      });
      if (alive) handle = h;
      else h.remove();
    });
    return () => {
      alive = false;
      handle?.remove();
    };
  }, [router]);

  // iPhone builds with CallKit: calls ring through a separate VoIP token, which
  // needs no notification permission.
  useEffect(() => {
    if (profile?.id && !pushOff()) void saveVoipToken(profile.id);
  }, [profile?.id]);

  useEffect(() => {
    if (!profile?.id || !nativePushSupported() || pushOff()) return;
    pushPermission().then((p) => {
      if (p === "granted") saveNativeToken(profile.id);
    });
  }, [profile?.id]);
}
