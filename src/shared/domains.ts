// Which part of a host name belongs to one owner ("mail.shop.co.uk" -> "shop.co.uk"). A small built-in list
// instead of the full Public Suffix List: it is used to compare two hosts, never to give access.

/** Words that stand before a country ending: `co.uk`, `com.au`, `or.jp`. */
const SECOND_LEVEL = new Set(
  'co com net org gov gob gouv govt edu ac sch school ltd plc me nhs police ne or go ad gr lg nom info biz web firm gen ind mil id asn k12 in tm art'.split(' '),
);

/** Services where every customer gets a name of their own: `anna.github.io` and `bob.github.io` are two owners. */
const SHARED_HOSTS = new Set(
  (
    'github.io gitlab.io pages.dev workers.dev r2.dev web.app firebaseapp.com appspot.com run.app cloudfunctions.net vercel.app ' +
    'netlify.app netlify.com herokuapp.com onrender.com fly.dev railway.app glitch.me repl.co replit.app surge.sh azurewebsites.net ' +
    'azurestaticapps.net azureedge.net cloudapp.net cloudapp.azure.com blob.core.windows.net web.core.windows.net sharepoint.com ' +
    'onmicrosoft.com cloudfront.net amazonaws.com awsapprunner.com elasticbeanstalk.com digitaloceanspaces.com ondigitalocean.app ' +
    'backblazeb2.com blogspot.com wordpress.com wixsite.com weebly.com weeblysite.com squarespace.com webflow.io myshopify.com ' +
    'godaddysites.com square.site carrd.co notion.site translate.goog ngrok.io ngrok.app ngrok-free.app trycloudflare.com ' +
    'duckdns.org dyndns.org no-ip.org ddns.net hopto.org zapto.org sytes.net'
  ).split(' '),
);

/** Lower case, without a dot at the end. */
export function cleanHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, '');
}

export function isIpHost(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[') || host.includes(':');
}

/** The part of the host that one owner registered. An IP address or a single word stays as it is. */
export function ownerDomain(host: string): string {
  const h = cleanHost(host);
  if (isIpHost(h)) return h;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  for (let n = Math.min(4, parts.length - 1); n >= 2; n--) {
    if (SHARED_HOSTS.has(parts.slice(-n).join('.'))) return parts.slice(-(n + 1)).join('.');
  }
  const last = parts[parts.length - 1]!;
  const country = last.length === 2 && SECOND_LEVEL.has(parts[parts.length - 2]!);
  return parts.slice(country ? -3 : -2).join('.');
}

export function sameOwner(a: string, b: string): boolean {
  const x = ownerDomain(a);
  return x !== '' && x === ownerDomain(b);
}
