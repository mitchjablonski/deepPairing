let armed = false;

/** Dismissal, navigation and modifier keys should never trigger a prompt. */
const PASSIVE_KEYS = new Set(["Escape", "Shift", "Control", "Alt", "Meta", "Tab", "CapsLock", "Dead", "Unidentified"]);

function canAsk(event: Event): boolean {
  if (!event.isTrusted) return false;
  // Activation can outlive the gesture that caused it. Escape should still
  // dismiss the current UI without opening a notification prompt.
  if (event instanceof KeyboardEvent && PASSIVE_KEYS.has(event.key)) return false;
  const active = (navigator as { userActivation?: { isActive: boolean } }).userActivation?.isActive;
  return active ?? true;
}

/** Ask for notification permission at most once per page load, at the first
 *  real click or key press. Firefox and Safari refuse a request made outside
 *  one, and asking on connect prompted people before they had done anything. */
export function askToNotifyOnFirstAction(): void {
  if (armed || typeof Notification === "undefined" || Notification.permission !== "default") return;
  // Never reset: closing the prompt leaves "default", and that is an answer too.
  armed = true;
  const ask = (event: Event) => {
    if (!canAsk(event)) return;
    window.removeEventListener("click", ask, true);
    window.removeEventListener("keydown", ask, true);
    // Older Safari returns nothing here.
    if (Notification.permission === "default") void Notification.requestPermission()?.catch?.(() => {});
  };
  window.addEventListener("click", ask, true);
  window.addEventListener("keydown", ask, true);
}
