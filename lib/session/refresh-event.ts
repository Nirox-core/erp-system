/** For the parts of the shell that load their data themselves: alerts and the channel status. */
export const REFRESH_EVENT = "oms:refresh";

export function requestRefresh(): void {
  window.dispatchEvent(new Event(REFRESH_EVENT));
}
