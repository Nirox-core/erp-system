/**
 * Toasts live outside every Radix layer, so clicking one (e.g. a live alert arriving mid-edit)
 * would count as an "outside" interaction and close the open Sheet/Dialog, losing typed input.
 * Toast containers carry `data-toast`.
 */
const toastTargets = new WeakSet<EventTarget>();

// Recorded at press / focus time: Radix reports the outside interaction only on `click`, by which
// point a dismissed toast is already detached and `closest()` no longer finds its container.
if (typeof document !== "undefined") {
  const remember = (event: Event) => {
    if (event.target instanceof Element && event.target.closest("[data-toast]")) toastTargets.add(event.target);
  };
  document.addEventListener("pointerdown", remember, true);
  document.addEventListener("focusin", remember, true);
}

export function isFromToast(event: Event): boolean {
  return event.target !== null && toastTargets.has(event.target);
}
