/** The longest link a page may ask the companion to open. */
export const PAGE_LINK_MAX = 2048;

export interface PageLink {
  /** The normalised absolute URL. */
  url: string;
  /** May open straight from the reviewer's click. False → show the address
   *  and let them open it: a local or bare-IP host, or embedded credentials. */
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
  // A trailing dot names the same host ("localhost.").
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const local = host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host) || !host.includes(".") || /\.(localhost|local|internal)$/.test(host);
  return { url: u.href, direct: !local && !u.username && !u.password };
}
