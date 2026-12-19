import { describe, it, expect } from "vitest";
import { PAGE_LINK_MAX, parsePageLink } from "../pageLinks";

describe("parsePageLink", () => {
  it.each(["https://example.com/a?b#c", "http://example.com/", "https://sub.example.co.uk:8443/x"])("opens %s directly", (href) => {
    expect(parsePageLink(href)).toEqual({ url: new URL(href).href, direct: true });
  });

  it.each([
    "http://localhost/", "http://localhost../", "http://app.localhost/", "http://localhost.localdomain/", "http://printer.lan/",
    "http://nas.home.arpa/", "http://wiki.corp/", "http://wiki.local../", "http://intranet/", "http://127.1/", "http://0x7f.1/",
    "http://[::ffff:127.0.0.1]/", "http://10.0.0.1/", "https://user@example.com/", "https://:pw@example.com/",
  ])("asks first for %s", (href) => {
    expect(parsePageLink(href)?.direct).toBe(false);
  });

  it.each(["javascript:alert(1)", "data:text/html,x", "file:///etc/hosts", "mailto:a@example.com", "/relative", "//example.com", "", null, 3])(
    "refuses %s", (href) => expect(parsePageLink(href)).toBeNull(),
  );

  it("applies the length limit to the address it would open, not just the text sent", () => {
    const base = "https://example.com/";
    expect(parsePageLink(base + "a".repeat(PAGE_LINK_MAX - base.length))).not.toBeNull();
    expect(parsePageLink(base + "a".repeat(PAGE_LINK_MAX))).toBeNull();
    expect(parsePageLink(base + "\u00e9".repeat(1000))).toBeNull();
  });
});
