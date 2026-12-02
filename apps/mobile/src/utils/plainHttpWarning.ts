/**
 * Should the sign-in screen warn that passwords will cross the network in
 * clear text?
 *
 * A self-hosted BBS may be served over plain HTTP — on a home network that is
 * normal and fine. It is NOT fine on an address other people's networks sit
 * between: there, the login name and password are readable by anything on
 * the path. So: warn when the page is `http:` AND the host is not obviously
 * local or private.
 *
 * "Obviously local or private":
 *   - localhost, `*.localhost`, loopback addresses (127.0.0.0/8, ::1);
 *   - private IPv4 ranges (10/8, 172.16/12, 192.168/16), link-local
 *     (169.254/16) and carrier-grade NAT (100.64/10 — what Tailscale and
 *     similar overlay networks hand out);
 *   - private IPv6 (fc00::/7 unique-local, fe80::/10 link-local);
 *   - names that only resolve on a local network: `.local`, `.lan`,
 *     `.home.arpa`, `.internal`, and bare one-word names (`bbs`, `nas`).
 *
 * Pure: the page's protocol and hostname are parameters.
 */

export interface PageAddress {
  /** `location.protocol`, e.g. `"http:"`. */
  protocol: string;
  /** `location.hostname`, e.g. `"192.168.1.20"` or `"[::1]"`. */
  hostname: string;
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".lan", ".home.arpa", ".internal"];

function privateIpv4(host: string): boolean | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null; // not an IPv4 address at all
  const [a, b, c, d] = match.slice(1).map(Number) as [number, number, number, number];
  if ([a, b, c, d].some((part) => part > 255)) return false;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function privateIpv6(host: string): boolean | null {
  if (!host.includes(":")) return null; // not IPv6
  const address = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (address === "::1") return true;
  // An IPv4 address written as IPv6 (::ffff:192.168.1.20).
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped) return privateIpv4(mapped[1] as string) === true;
  const first = parseInt(address.split(":")[0] || "0", 16);
  if (Number.isNaN(first)) return false;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
  return false;
}

/** Is `hostname` one that can only be a local or private machine? */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (host.length === 0) return false;
  if (host === "localhost") return true;

  const v6 = privateIpv6(host);
  if (v6 !== null) return v6;
  const v4 = privateIpv4(host);
  if (v4 !== null) return v4;

  if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // One word, no dots: a name from the local network's own DNS or hosts file.
  return !host.includes(".");
}

/** True when a password typed on this page would cross a public network unencrypted. */
export function shouldWarnPlainHttp(address: PageAddress): boolean {
  if (address.protocol !== "http:") return false;
  return !isLocalOrPrivateHost(address.hostname);
}

/** The current page's address, or null where there is no page. */
export function currentPageAddress(): PageAddress | null {
  const loc = (globalThis as { location?: { protocol?: unknown; hostname?: unknown } }).location;
  if (typeof loc?.protocol !== "string" || typeof loc.hostname !== "string") return null;
  return { protocol: loc.protocol, hostname: loc.hostname };
}
