let waiting = false;

/** Ask once for notification permission, at the first click or key press.
 *  Firefox and Safari refuse a request made outside a user action, and asking
 *  on connect prompted people before they had done anything here. */
export function askToNotifyOnFirstAction(): void {
  if (waiting || typeof Notification === "undefined" || Notification.permission !== "default") return;
  waiting = true;
  const ask = () => {
    waiting = false;
    window.removeEventListener("click", ask, true);
    window.removeEventListener("keydown", ask, true);
    // Older Safari returns nothing here.
    if (Notification.permission === "default") void Notification.requestPermission()?.catch?.(() => {});
  };
  window.addEventListener("click", ask, true);
  window.addEventListener("keydown", ask, true);
}
