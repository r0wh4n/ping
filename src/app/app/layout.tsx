"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useProfile } from "@/hooks/useProfile";
import { useNotifications } from "@/hooks/useNotifications";
import { useNativePush } from "@/hooks/useNativePush";
import { usePresence } from "@/hooks/usePresence";
import { CallProvider } from "@/components/CallOverlay";
import { SplitView } from "@/components/AppTabs";
import { inNativeApp } from "@/lib/push";
import AppHome from "./page";
import AgentsPage from "./agents/page";

// A big app screen: the open iPhone Duo (or an Android foldable). A phone,
// folded or in landscape, keeps one half at a time behind the Chat | Work switch.
// ponytail: app only; a desktop browser keeps its single column.
const WIDE = "(min-width: 800px) and (min-height: 560px)";

function useSideBySide() {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (!inNativeApp()) return;
    const mq = window.matchMedia(WIDE);
    const update = () => setWide(mq.matches);
    update();
    mq.addEventListener("change", update); // folding and unfolding
    return () => mq.removeEventListener("change", update);
  }, []);
  return wide;
}

// Client layout wrapping /app and /app/dm/* — keeps the notification listener
// and online-presence tracking alive as the user moves between the friends
// list and chat threads (so a friend in a DM still shows as online).
// CallProvider lives here too so an incoming call rings anywhere in the app,
// not only inside the thread it was placed from.
// On a big screen it also shows Chat and Work side by side: the page being
// visited fills its own half (a chat thread fills Chat's), the other half is
// that tab's home.
export default function AppLayout({ children }: { children: React.ReactNode }) {
  const { profile } = useProfile();
  useNotifications(profile);
  useNativePush(profile);
  usePresence(profile?.id ?? null);
  const sideBySide = useSideBySide();
  const work = usePathname().startsWith("/app/agents");
  return (
    <CallProvider profile={profile}>
      {sideBySide && profile ? (
        <SplitView.Provider value={true}>
          <div className="split">
            <div>{work ? <AppHome /> : children}</div>
            <div>{work ? children : <AgentsPage />}</div>
          </div>
        </SplitView.Provider>
      ) : (
        children
      )}
    </CallProvider>
  );
}
