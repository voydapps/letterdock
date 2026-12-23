// SSRF guard for the image fetcher: never connect to private, loopback or link-local addresses.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';

function ipv4Private(a: number, b: number): boolean {
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // 192.0.0.0/24 and 192.0.2.0/24 style special use
    a >= 224 // multicast, reserved, broadcast
  );
}

/** The 8 groups of an IPv6 address, or null. */
function ipv6Groups(ip: string): number[] | null {
  try {
    // URL parsing gives one form: lower case, compressed, an embedded IPv4 written as hex.
    const s = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1);
    const [head, tail] = s.split('::') as [string, string | undefined];
    const nums = (t: string) => (t ? t.split(':').map((g) => parseInt(g, 16)) : []);
    const a = nums(head);
    const b = tail === undefined ? [] : nums(tail);
    const all = tail === undefined ? a : [...a, ...new Array<number>(8 - a.length - b.length).fill(0), ...b];
    return all.length === 8 && all.every((n) => n >= 0 && n <= 0xffff) ? all : null;
  } catch {
    return null;
  }
}

/** True if the literal IP (v4 or v6) must not be contacted. Unparseable input counts as private. */
export function isPrivateIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const p = ip.split('.').map(Number);
    return ipv4Private(p[0]!, p[1]!);
  }
  if (v !== 6) return true;
  const g = ipv6Groups(ip);
  if (!g) return true;
  /** The IPv4 address in two groups. */
  const v4 = (at: number) => ipv4Private(g[at]! >> 8, g[at]! & 255);
  const zeros = (from: number, to: number) => g.slice(from, to).every((n) => n === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return v4(6); // ::ffff:a.b.c.d
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(6); // ::ffff:0:a.b.c.d (translated)
  if (zeros(0, 6)) return true; // ::, ::1 and the old "IPv4-compatible" ::a.b.c.d
  // NAT64: on an IPv6-only network every IPv4 server is reached through this range, so the address inside decides.
  if (g[0] === 0x64 && g[1] === 0xff9b) return zeros(2, 6) ? v4(6) : true; // 64:ff9b:1::/48 is for local use
  if (g[0] === 0x2002) return true; // 6to4: carries an IPv4 address, no longer used for public servers
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo: the same
  const first = g[0]!;
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7
    (first & 0xffc0) === 0xfe80 || // fe80::/10
    (first & 0xffc0) === 0xfec0 || // fec0::/10, old site-local
    (first & 0xff00) === 0xff00 // multicast
  );
}

type LookupCb = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * A `lookup` function for http(s).request. Node connects to exactly the address returned here,
 * so checking inside it also defeats DNS rebinding. IP literals skip lookup and are checked by the caller.
 */
export function guardedLookup(allowPrivate = false) {
  return (hostname: string, options: object, cb: LookupCb): void => {
    const all = (options as { all?: boolean }).all === true;
    dnsLookup(hostname, { ...(options as object), all: true }, (err, addrs) => {
      if (err) return cb(err, '', 0);
      const list = addrs as LookupAddress[];
      if (!allowPrivate && list.some((a) => isPrivateIp(a.address))) {
        const e: NodeJS.ErrnoException = new Error('Blocked address');
        e.code = 'EBLOCKED';
        return cb(e, '', 0);
      }
      if (all) return cb(null, list);
      cb(null, list[0]!.address, list[0]!.family);
    });
  };
}

/** Throws if the URL points at an IP literal that is not allowed. Host names are checked at connect time. */
export function assertHostAllowed(hostname: string, allowPrivate = false): void {
  const h = hostname.replace(/^\[|\]$/g, '');
  if (isIP(h) !== 0 && !allowPrivate && isPrivateIp(h)) {
    const e: NodeJS.ErrnoException = new Error('Blocked address');
    e.code = 'EBLOCKED';
    throw e;
  }
}
