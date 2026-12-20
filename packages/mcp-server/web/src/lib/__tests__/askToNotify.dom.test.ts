import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

class FakeNotification {
  static permission = "default";
  static asked = 0;
  // The prompt is closed without an answer: permission stays "default".
  static requestPermission() { FakeNotification.asked++; return Promise.resolve("default"); }
}

/** The DOM test environment dispatches synthetic events by default. */
function act(event: Event, real = true) {
  Object.defineProperty(event, "isTrusted", { value: real });
  window.dispatchEvent(event);
}
const click = (real = true) => act(new MouseEvent("click"), real);
const press = (key: string) => act(new KeyboardEvent("keydown", { key }));

describe("askToNotifyOnFirstAction", () => {
  let ask: () => void;
  beforeEach(async () => {
    FakeNotification.permission = "default";
    FakeNotification.asked = 0;
    vi.stubGlobal("Notification", FakeNotification);
    vi.resetModules();
    ({ askToNotifyOnFirstAction: ask } = await import("../askToNotify"));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("waits for your first click or key press, and asks once however often it reconnects", () => {
    ask();
    ask();
    expect(FakeNotification.asked).toBe(0);
    click();
    press("j");
    expect(FakeNotification.asked).toBe(1);
  });

  it("keeps waiting after a scripted click or a key that browsers don't count", () => {
    ask();
    click(false);
    press("Escape");
    expect(FakeNotification.asked).toBe(0);
    click();
    expect(FakeNotification.asked).toBe(1);
  });

  it("waits for an eligible action even when the browser still reports activation", () => {
    vi.stubGlobal("navigator", { userActivation: { isActive: true } });
    ask();
    press("Escape");
    press("Tab");
    press("Shift");
    click(false);
    expect(FakeNotification.asked).toBe(0);
    click();
    expect(FakeNotification.asked).toBe(1);
  });

  it("waits while the browser reports no activation", () => {
    const activation = { isActive: false };
    vi.stubGlobal("navigator", { userActivation: activation });
    ask();
    click();
    expect(FakeNotification.asked).toBe(0);
    activation.isActive = true;
    press("j");
    expect(FakeNotification.asked).toBe(1);
  });

  it("doesn't ask again when you closed the prompt and the connection comes back", () => {
    ask();
    click();
    ask();
    click();
    expect(FakeNotification.asked).toBe(1);
  });

  it("never asks once you've answered", () => {
    FakeNotification.permission = "denied";
    ask();
    click();
    expect(FakeNotification.asked).toBe(0);
  });
});
