import { isIP } from "node:net";

export interface RemoteReviewOrigin {
  origin: string;
  host: string;
}

/** Read startup-only configuration for a dedicated DNS hostname over HTTPS. */
export function parseRemoteReviewOrigin(value: string | undefined): RemoteReviewOrigin | undefined {
  if (value === undefined) return;
  const invalid = () => new Error("DEEPPAIRING_PUBLIC_URL must be an HTTPS origin on a dedicated non-loopback DNS hostname, with no path, credentials, query, or fragment.");
  // Check raw syntax before URL parsing can normalize ambiguous input.
  const authority = /^https:\/\/([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/i.exec(value);
  if (!authority || /\s/.test(value)) throw invalid();
  const hostname = authority[1]!.toLowerCase();
  const labels = hostname.split(".");
  if (hostname.length > 253 || labels.length < 2 ||
      !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /(?:^|\.)localhost(?:\.localdomain)?$/.test(hostname) || isIP(hostname)) {
    throw invalid();
  }

  try {
    const parsed = new URL(value);
    // WHATWG URL accepts alternate numeric spellings of IPv4.
    if (parsed.hostname !== hostname) throw invalid();
    return { origin: parsed.origin, host: parsed.host };
  } catch {
    throw invalid();
  }
}
