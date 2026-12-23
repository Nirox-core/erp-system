/**
 * Sign-out hygiene: drop this browser's push subscription so the next person on a shared device
 * never receives this member's alerts. The server removes the dead endpoint on the next 410.
 */
export async function unsubscribeBrowserPush(): Promise<void> {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    await subscription?.unsubscribe();
  } catch (err) {
    // Never block sign-out on a browser push error.
    console.warn("[push] unsubscribe on sign-out failed", err instanceof Error ? err.name : typeof err);
  }
}
