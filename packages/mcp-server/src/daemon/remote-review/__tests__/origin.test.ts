import { describe, expect, it } from "vitest";
import { parseRemoteReviewOrigin } from "../origin.js";

describe("remote review startup origin", () => {
  it("leaves remote review disabled when the variable is unset", () => {
    expect(parseRemoteReviewOrigin(undefined)).toBeUndefined();
  });

  it.each([
    ["https://Review.Example.test", "https://review.example.test", "review.example.test"],
    ["https://review.example.test:8443", "https://review.example.test:8443", "review.example.test:8443"],
    ["https://review.example.test:443", "https://review.example.test", "review.example.test"],
  ])("extracts the canonical origin and Host from %s", (value, origin, host) => {
    expect(parseRemoteReviewOrigin(value)).toEqual({ origin, host });
  });

  it.each([
    "https://localhost", "https://LOCALHOST.:8443", "https://127.0.0.1",
    "https://127.200.0.7:9000", "https://127.1", "https://[::1]", "https://[0:0:0:0:0:0:0:1]",
    "https://worker.localhost", "https://localhost.localdomain", "https://worker.localhost.localdomain",
    "https://192.0.2.5", "https://[2001:db8::1]:8443", "https://0xc0000205", "https://0xc000.0x205",
  ])("rejects localhost names and IP literals: %s", (value) => {
    expect(() => parseRemoteReviewOrigin(value)).toThrow(/dedicated non-loopback DNS hostname/);
  });

  it.each([
    "", "http://review.example.test", "https://*.example.test",
    "https://user:password@review.example.test", "https://review.example.test/",
    "https://review.example.test/review/..", "https://review.example.test?x=1",
    "https://review.example.test#secret", "https://review.example.test\\",
    " https://review.example.test", "https://review.example.test\n",
    "https://review.example.test:65536", "https://review.example.test:0",
    "https://-review.example.test", "https://review..example.test", "https://review.example.test.",
    "https://review.example.test:0443", "https://review.example.test:", "https://review",
    "https://" + "r".repeat(64) + ".example.test",
  ])("rejects an invalid startup origin: %j", (value) => {
    expect(() => parseRemoteReviewOrigin(value)).toThrow(/DEEPPAIRING_PUBLIC_URL/);
  });
});
