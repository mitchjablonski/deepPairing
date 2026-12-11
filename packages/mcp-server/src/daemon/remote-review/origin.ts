export interface RemoteReviewOrigin {
  origin: string;
  host: string;
}

/** Read startup-only configuration for a dedicated non-loopback HTTPS host. */
export function parseRemoteReviewOrigin(value: string | undefined): RemoteReviewOrigin | undefined {
  if (value === undefined) return;
  const invalid = () => new Error("DEEPPAIRING_PUBLIC_URL must be an HTTPS origin on a dedicated non-loopback host, with no path, credentials, query, or fragment.");
  // Validate the raw shape first. URL normalization can erase path segments
  // or whitespace before we get a chance to reject them.
  if (!/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/i.test(value) || /\s/.test(value)) {
    throw invalid();
  }
  try {
    const parsed = new URL(value);
    const hostname = parsed.hostname.replace(/\.$/, "");
    // URL canonicalizes IPv4 abbreviations and IPv6 spelling before this check.
    const loopback = hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
    const hostnameIsValid = hostname.startsWith("[") || hostname.split(".").every(
      (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
    );
    if (loopback || !hostnameIsValid || parsed.port === "0") throw invalid();
    return { origin: parsed.origin, host: parsed.host };
  } catch {
    throw invalid();
  }
}
