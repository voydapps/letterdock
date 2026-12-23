// Links in a message: which ones may work at all, what to show about them, and when to ask first.
import { ownerDomain, sameOwner } from '../../../shared/domains';
import { stripInvisible } from '../../../shared/safety';

/**
 * The address a link in a message may open, or null. Only full http, https and mailto addresses. `//host/x` means
 * https, and so does an address that starts with `www.` (a common typing mistake). Everything else is dropped and never completed against the page the app itself runs from (that would
 * make a file: address).
 */
export function safeHref(raw: string | null | undefined): string | null {
  // The browser ignores tabs and line breaks inside an address, so they are ignored here too.
  let h = (raw ?? '').trim().replace(/[\t\r\n]/g, '');
  if (/^[\\/]{2}/.test(h)) h = `https://${h.replace(/^[\\/]+/, '')}`;
  else if (/^www\.[^\s./\\:?#@]+\.[^\s./\\?#@]/i.test(h)) h = `https://${h}`;
  try {
    const u = new URL(h); // no base address on purpose
    if (u.protocol === 'mailto:') return h;
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) return h;
  } catch {
    /* relative, empty or broken */
  }
  return null;
}

// ---------- host names in other alphabets ----------
/** Decodes one `xn--` label (RFC 3492). null = not valid. */
export function decodePunycode(input: string): string | null {
  const out: number[] = [];
  const cut = input.lastIndexOf('-');
  for (const c of cut > 0 ? input.slice(0, cut) : '') out.push(c.charCodeAt(0));
  let n = 128;
  let i = 0;
  let bias = 72;
  let pos = cut > 0 ? cut + 1 : 0;
  while (pos < input.length) {
    const start = i;
    let w = 1;
    for (let k = 36; ; k += 36) {
      const c = input.charCodeAt(pos++);
      const digit = c >= 48 && c <= 57 ? c - 22 : c >= 97 && c <= 122 ? c - 97 : c >= 65 && c <= 90 ? c - 65 : -1;
      if (digit < 0) return null; // also the end of the text
      i += digit * w;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (digit < t) break;
      w *= 36 - t;
      if (w > 0x7fffffff) return null;
    }
    const len = out.length + 1;
    let delta = start === 0 ? Math.floor((i - start) / 700) : (i - start) >> 1;
    delta += Math.floor(delta / len);
    let k = 0;
    for (; delta > 455; k += 36) delta = Math.floor(delta / 35);
    bias = k + Math.floor((36 * delta) / (delta + 38));
    n += Math.floor(i / len);
    if (n > 0x10ffff) return null;
    i %= len;
    out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}

const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Armenian', 'Hebrew', 'Arabic', 'Devanagari', 'Bengali', 'Thai', 'Georgian', 'Hangul', 'Han', 'Hiragana', 'Katakana'];
const SCRIPT_TESTS = SCRIPTS.map((s) => [s, new RegExp(`\\p{Script=${s}}`, 'u')] as const);
const JAPANESE = new Set(['Han', 'Hiragana', 'Katakana']);

/** All letters come from one alphabet (Japanese uses three together). Unknown signs count as mixed. */
function oneScript(label: string): boolean {
  const seen = new Set<string>();
  for (const c of label) {
    if (/[0-9-]/.test(c) || /\p{M}/u.test(c)) continue;
    if (!/\p{L}/u.test(c)) return false;
    seen.add(SCRIPT_TESTS.find(([, re]) => re.test(c))?.[0] ?? 'other');
  }
  return !seen.has('other') && (seen.size <= 1 || [...seen].every((s) => JAPANESE.has(s)));
}

/**
 * A host for the screen. Names in one other alphabet are shown readable AND in their technical form; a name that
 * mixes alphabets (a Cyrillic "a" in "paypal") is shown only in the technical form, so it cannot pass for the real one.
 */
export function displayHost(host: string): string {
  if (!/(^|\.)xn--/i.test(host)) return host;
  const labels = host.split('.').map((l) => (/^xn--/i.test(l) ? decodePunycode(l.slice(4)) : l));
  if (labels.some((l) => l === null || stripInvisible(l) !== l || !oneScript(l))) return host;
  return `${labels.join('.')} (${host})`;
}

/** Cuts a long text in the middle. */
export function shortenMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = Math.floor((max - 1) / 3);
  return `${text.slice(0, max - 1 - tail)}…${tail > 0 ? text.slice(-tail) : ''}`;
}

/** What the line at the bottom shows for a link. The host is always complete; only the rest is shortened. */
export function linkTargetText(href: string, max = 100): string {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return '';
  }
  if (u.protocol === 'mailto:') {
    let to = u.pathname;
    try {
      to = decodeURIComponent(to);
    } catch {
      /* show it as it is */
    }
    return `Email to ${shortenMiddle(stripInvisible(to).replace(/\s+/g, ' '), max)}`;
  }
  // A user name in front of the host ("https://paypal.com@evil.example") is left out: it only misleads.
  const origin = `${u.protocol}//${displayHost(u.hostname)}${u.port ? `:${u.port}` : ''}`;
  const rest = `${u.pathname}${u.search}${u.hash}`;
  return origin + (rest === '/' ? '' : shortenMiddle(rest, Math.max(20, max - origin.length)));
}

// ---------- "the text says one address, the link goes to another" ----------
/** Country endings, without those that are mostly file endings in mail (.md, .sh, .py, .ps, .so, .cc). */
const COUNTRY = new Set(
  (
    'ac ad ae af ag ai al am ao ar as at au aw ax az ba bb bd be bf bg bh bi bj bm bn bo br bs bt bw by bz ca cd cf cg ch ci ck cl cm cn ' +
    'co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg er es et eu fi fj fk fm fo fr ga gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw ' +
    'gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma ' +
    'mc me mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr pt ' +
    'pw qa re ro rs ru rw sa sb sc sd se sg si sk sl sm sn sr ss st su sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug ' +
    'uk us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw'
  ).split(' '),
);
const GENERIC = new Set(
  (
    'com net org info biz edu gov mil int name pro mobi app dev xyz online site shop store cloud email live life world club top vip win ' +
    'bank finance financial money credit insurance pay tech digital media news blog agency company business services solutions support help ' +
    'center group team work works jobs travel hotel holiday tickets design studio art photo photos video games game fun space website web host ' +
    'link click page one global international network systems software academy education school health care clinic legal law tax ' +
    'icu cyou sbs cfd bond monster rest quest buzz fyi gmbh ltd inc llc eco green energy city berlin london paris amsterdam nyc cat asia tel ' +
    'google amazon apple microsoft'
  ).split(' '),
);
const OTHER_ENDINGS = new Set(['рф', 'бел', 'укр', 'срб', '中国', '中國', '香港', '台灣', '한국']);
/** Product names that only look like a web address. */
const NOT_ADDRESSES = /^(asp|ado|vb|ml)\.net$/i;

/** The host that the text of a link names, or null when the text is not a web address. `full` = it starts with http or www. */
export function hostInText(raw: string): { host: string; full: boolean } | null {
  const text = stripInvisible(raw)
    .trim()
    .replace(/^[\s"'“”‘’«»()[\]<>*•→›]+|[\s"'“”‘’«»()[\]<>*.,;:!?→›]+$/gu, '');
  const parse = (s: string): string | null => {
    try {
      return new URL(s).hostname || null;
    } catch {
      return null;
    }
  };
  if (/^(https?:[\\/]{2}|www\.)/i.test(text)) {
    const first = text.split(/\s/)[0]!;
    const host = parse(/^www\./i.test(first) ? `https://${first}` : first);
    return { host: host ?? '', full: true }; // '' = looks like an address but is not a valid one
  }
  const m = /^((?:[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,62})?\.)+([\p{L}\p{M}]{2,24}))(?::\d{1,5})?(?:[/?#]\S*)?$/u.exec(text);
  if (!m || NOT_ADDRESSES.test(m[1]!)) return null;
  const end = m[2]!.toLowerCase();
  if (!COUNTRY.has(end) && !GENERIC.has(end) && !OTHER_ENDINGS.has(end)) return null; // report.pdf, Node.js
  const host = parse(`https://${m[1]!}`);
  return host ? { host, full: false } : null;
}

/** The real address behind the link checkers of Microsoft 365 and Google, which rewrite every link in a message. */
function unwrap(u: URL): URL {
  const host = u.hostname.toLowerCase();
  const inner =
    host.endsWith('.safelinks.protection.outlook.com')
      ? u.searchParams.get('url')
      : /^www\.google\.[a-z.]+$/.test(host) && u.pathname === '/url'
        ? (u.searchParams.get('q') ?? u.searchParams.get('url'))
        : null;
  if (!inner) return u;
  try {
    const t = new URL(inner);
    return t.protocol === 'https:' || t.protocol === 'http:' ? t : u;
  } catch {
    return u;
  }
}

/**
 * The link text names one website and the link opens another one. Hosts of the same owner are fine
 * (`example.com` -> `click.example.com`). `verifiedSender` is the domain of the sender when the mail provider
 * confirmed it: a shop that writes its own bare name over a link of its mailing service is no trick. A full
 * address in the text ("https://...") is always compared.
 */
export function isLinkMismatch(text: string, href: string, verifiedSender: string | null = null): boolean {
  const shown = hostInText(text);
  if (!shown) return false;
  if (!shown.host) return true;
  let real: string;
  try {
    const u = new URL(href);
    real = u.protocol === 'mailto:' ? (u.pathname.split('@').pop() ?? '') : unwrap(u).hostname;
  } catch {
    return true;
  }
  if (sameOwner(shown.host, real)) return false;
  return shown.full || !verifiedSender || ownerDomain(shown.host) !== ownerDomain(verifiedSender);
}
