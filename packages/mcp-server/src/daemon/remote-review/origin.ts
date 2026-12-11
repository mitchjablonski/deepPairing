export interface RemoteReviewOrigin {
  origin: string;
  host: string;
}

/** Read startup-only configuration. An unset variable keeps remote review off. */
export function parseRemoteReviewOrigin(value: string | undefined): RemoteReviewOrigin | undefined {
  if (value === undefined) return;
  const invalid = () => new Error("DEEPPAIRING_PUBLIC_URL must be a single HTTPS origin with no path, credentials, query, or fragment.");
  // Validate the raw shape first. URL normalization can erase path segments
  // or whitespace before we get a chance to reject them.
  if (!/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/i.test(value) || /\s/.test(value)) {
    throw invalid();
  }
  try {
    const parsed = new URL(value);
    const labels = parsed.hostname.replace(/\.$/, "").split(".");
    const hostnameIsValid = parsed.hostname.startsWith("[") || labels.every(
      (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
    );
    if (!hostnameIsValid || parsed.port === "0") throw invalid();
    return { origin: parsed.origin, host: parsed.host };
  } catch {
    throw invalid();
  }
}
