/** The longest link a page may ask the companion to open. */
export const PAGE_LINK_MAX = 2048;

/** Suffixes used for machines on your own network. */
const LOCAL_NAME = /\.(localhost|localdomain|local|internal|intranet|lan|home|corp|home\.arpa)$/;

export interface PageLink {
  /** The normalised absolute URL. */
  url: string;
  /** May open straight from the reviewer's click. False → show the address
   *  and let them open it: a host that looks local, a bare IP, or embedded
   *  credentials. A name alone can't prove where it resolves, so this is a
   *  caution for the obvious cases, not a guarantee about the rest. */
  direct: boolean;
}

/** A link in a presented page, as something the companion can open: absolute
 *  http(s) only. The frame itself still never navigates. */
export function parsePageLink(href: unknown): PageLink | null {
  if (typeof href !== "string" || href.length > PAGE_LINK_MAX) return null;
  let u: URL;
  try {
    u = new URL(href.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  // Escaping can make it longer than what was sent.
  if (u.href.length > PAGE_LINK_MAX) return null;
  // Trailing dots name the same host ("localhost.").
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  const local = host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host) || !host.includes(".") || LOCAL_NAME.test(host);
  return { url: u.href, direct: !local && !u.username && !u.password };
}
