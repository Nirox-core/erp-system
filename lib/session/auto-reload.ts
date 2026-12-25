import { AUTO_RELOAD_KEY } from "./idle";

/** Reloads the page without counting as activity: nobody asked for it. */
export function reloadUnattended(): void {
  try {
    window.sessionStorage.setItem(AUTO_RELOAD_KEY, "1");
  } catch {
    // Storage blocked: this reload then counts as opening a page.
  }
  window.location.reload();
}

/** True once after `reloadUnattended`. */
export function wasReloadedUnattended(): boolean {
  try {
    const marked = window.sessionStorage.getItem(AUTO_RELOAD_KEY) !== null;
    window.sessionStorage.removeItem(AUTO_RELOAD_KEY);
    return marked;
  } catch {
    return false;
  }
}
