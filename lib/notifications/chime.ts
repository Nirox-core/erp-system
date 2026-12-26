/** Short synthesized alert chime (no external assets). Safe on autoplay restrictions. */
export function playNotificationChime(): void {
  if (typeof window === "undefined") return;
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
    gain.connect(ctx.destination);

    const o1 = ctx.createOscillator();
    o1.type = "sine";
    o1.frequency.setValueAtTime(880, now);
    o1.frequency.exponentialRampToValueAtTime(1174.7, now + 0.12);
    o1.connect(gain);
    o1.start(now);
    o1.stop(now + 0.45);

    const o2 = ctx.createOscillator();
    o2.type = "triangle";
    o2.frequency.setValueAtTime(1318.5, now + 0.08);
    o2.connect(gain);
    o2.start(now + 0.08);
    o2.stop(now + 0.35);

    const close = () => {
      void ctx.close().catch(() => {});
    };
    o1.onended = close;
    void ctx.resume().catch(() => close());
  } catch {
    /* autoplay or AudioContext unavailable */
  }
}

/** Low buzz for a refused scan, clearly different from the alert chime. Silent when alert sounds are muted in this tab. */
export function playScanErrorTone(): void {
  if (typeof window === "undefined" || !window.AudioContext) return;
  try {
    if (isTabChimeMuted()) return;
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    gain.gain.value = 0.15;
    gain.connect(ctx.destination);
    const tone = ctx.createOscillator();
    tone.type = "square";
    tone.frequency.value = 180;
    tone.connect(gain);
    tone.onended = () => void ctx.close().catch(() => {});
    tone.start();
    tone.stop(ctx.currentTime + 0.35);
  } catch {
    /* no audio device: the red message is still there */
  }
}

const CHIME_MUTE_KEY = "oms_notification_chime_muted";

export function isTabChimeMuted(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(CHIME_MUTE_KEY) === "1";
}

export function setTabChimeMuted(muted: boolean): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(CHIME_MUTE_KEY, muted ? "1" : "0");
}