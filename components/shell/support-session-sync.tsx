"use client";

import { useEffect } from "react";

import { reloadUnattended } from "@/lib/session/auto-reload";

const CHANNEL = "oms-support-session";
/** One per document, so the tab that made the change does not reload itself mid-navigation. */
const TAB_ID = Math.random().toString(36).slice(2);

/** Call after a support session starts or ends: other open tabs still show the previous workspace. */
export function announceSupportSessionChange(): void {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(TAB_ID);
  channel.close();
}

/** Reloads this tab when another one switches workspace, so a stale form cannot write into the wrong books. */
export function SupportSessionSync() {
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      if (event.data !== TAB_ID) reloadUnattended();
    };
    return () => channel.close();
  }, []);
  return null;
}
