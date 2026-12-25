// Makes every picture for the website and the README:  npm run site:screenshots
//
//   node scripts/make-site-screenshots.mjs [--only hero-dark,rules] [--keep-server]
//
// What it does
//   1. Starts the Vite dev server for the renderer (the fake backend only exists in dev mode).
//   2. Opens Chromium (Playwright) on  /?fake=1&scenario=demo  (a few pictures use scenario=light), the invented demo data in
//      src/renderer/src/dev/demoData.ts (made-up people and brands, example.com/.org/.net only).
//   3. For each entry in SHOTS: sets the window size, light or dark theme and a fixed clock
//      (Tuesday 10:24), puts the app in the wanted state, and takes a picture at 2x.
//   4. Draws the missing window frame (round corners, minimize/maximize/close glyphs), scales
//      the picture to the exact size from the website spec, and writes
//      site/screenshots/<name>.png (palette-optimized) and <name>.webp (quality 82), plus the
//      native 2x capture for the screenshot viewer: site/screenshots/full/<name>.png and .webp.
//   A shot with `view` also shows an attachment: the app draws its bar, and the file is shown by the real preview page
//   (src/renderer/preview), opened alone at the size and place the app asked for, as the view of main does.
//   5. Makes site/og.png (1200x630 social card) and the favicons from build/icon.svg.
//
// Needs (one time):  npm install   and   npx playwright install chromium
// Re-run it after any UI change, before a release, so the pictures stay current.
// Nothing is sent over the network and no real data is used.
import { mkdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { Resvg } from '@resvg/resvg-js';
import pngToIco from 'png-to-ico';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const siteDir = join(root, 'site');
const outDir = join(siteDir, 'screenshots');
const fullDir = join(outDir, 'full');
mkdirSync(fullDir, { recursive: true });

const args = process.argv.slice(2);
const onlyArg = args.find((a) => a.startsWith('--only'));
const only = onlyArg ? (onlyArg.includes('=') ? onlyArg.split('=')[1] : args[args.indexOf(onlyArg) + 1]).split(',') : null;

// Tuesday 13 October 2026, 10:24 (UTC; the browser also runs in UTC).
const FIXED_TIME = new Date('2026-10-13T10:24:00Z');
// Every picture uses the invented demo data unless it asks for another scenario (`scenario: 'light'` = the light
// features of DESIGN-SPEC 3.13 on the everyday dev data, see fakeApi.ts).
const scenarioQuery = (name = 'demo') => `fake=1&scenario=${name}`;

// ---------- small helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rowOf = (page, text) => page.locator('[role="option"]', { hasText: text }).first();

/** The app asks for a persisted UI state; this is the one every picture starts from. */
function uiState(extra = {}) {
  return JSON.stringify({
    state: {
      sidebarCollapsed: false,
      sidebarW: 264,
      listW: 380,
      density: 'comfortable',
      emailDarkMode: 'auto',
      showAccountBadge: false,
      showStatusBar: true,
      expanded: { a1: true, a2: true },
      moreOpen: {},
      recentFolders: {},
      recentSearches: [],
      ...extra,
    },
    version: 1,
  });
}

/** Window frame the browser does not have: round corners, a thin border and the three caption glyphs. */
const FRAME_CSS = `
  html, body { background: transparent !important; }
  body { border-radius: 8px; overflow: hidden; }
  body::after { content: ''; position: fixed; inset: 0; border-radius: 8px; pointer-events: none; z-index: 99999;
    box-shadow: inset 0 0 0 1px rgba(128,128,128,.45); }
  /* the quick-action buttons and focus ring of the cursor row are hover/keyboard helpers, not part of the picture */
  .row .hov { display: none !important; }
  .row.focus, .row:focus-visible { outline: none !important; box-shadow: none !important; }
  .fake-caption { position: absolute; right: 0; top: 0; height: 36px; display: flex; z-index: 50; pointer-events: none; }
  .fake-caption span { width: 46px; height: 36px; display: grid; place-items: center; }
  .fake-caption svg { width: 10px; height: 10px; stroke: currentColor; fill: none; stroke-width: 1; }
`;
const CAPTION_HTML = `<span><svg viewBox="0 0 10 10"><path d="M0 5.5h10"/></svg></span><span><svg viewBox="0 0 10 10"><rect x=".5" y=".5" width="9" height="9"/></svg></span><span><svg viewBox="0 0 10 10"><path d="M0 0l10 10M10 0L0 10"/></svg></span>`;

async function decorate(page) {
  await page.addStyleTag({ content: FRAME_CSS });
  await page.evaluate((html) => {
    const bar = document.querySelector('.titlebar');
    if (!bar || bar.querySelector('.fake-caption')) return;
    const d = document.createElement('div');
    d.className = 'fake-caption';
    d.style.color = getComputedStyle(document.body).color;
    d.innerHTML = html;
    bar.appendChild(d);
  }, CAPTION_HTML);
}

// ---------- the attachment preview ----------
// In the app the file is shown by a page of its own in a locked view on top of the window (src/main/preview). A browser
// has no such view. So this script is that page's "main": it gives the real page its one command and its file, takes a
// picture of it at the place the app asked for, and lays it over the picture of the window.

/** The file that the preview page is showing now. */
let previewFile = null;

function previewMain() {
  const pdfjsDir = join(root, 'node_modules', 'pdfjs-dist');
  return {
    name: 'site-preview-main',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0];
        const asset = /^\/preview\/pdfjs\/((?:cmaps|standard_fonts|wasm)\/[\w.-]+)$/.exec(path);
        if (path.startsWith('/signal/')) {
          res.statusCode = 204;
          res.end();
        } else if (path === '/commands' && previewFile) {
          const { bytes, name, kind, type, dark } = previewFile;
          res.end(`${JSON.stringify({ do: 'show', kind, type, name, size: bytes.length, file: '/preview-file', look: { dark, accent: null } })}\n`);
        } else if (path === '/preview-file' && previewFile) {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.end(previewFile.bytes);
        } else if (asset) {
          res.setHeader('Content-Type', asset[1].endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
          res.end(readFileSync(join(pdfjsDir, asset[1])));
        } else next();
      });
    },
  };
}

/** A made-up invoice for the demo mail "Invoice #1187 for October", printed to a real PDF by Chromium. */
async function invoicePdf(browser) {
  const rows = [['Website care, October', '1', '480.00'], ['New photos for the shop page', '6', '210.00'], ['Spring menu layout', '1', '150.00']];
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>
    body { margin: 0; padding: 36px 48px; font: 13px/1.5 Arial, sans-serif; color: #1a1a1a; }
    header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #0e6e6e; padding-bottom: 12px; }
    h1 { margin: 0; font-size: 26px; color: #0e6e6e; } h2 { margin: 0; font-size: 18px; }
    p { margin: 0; } .dim { color: #5c5c5c; } .to { display: flex; justify-content: space-between; margin: 16px 0; }
    table { width: 100%; border-collapse: collapse; } th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #d6d6d6; }
    th:not(:first-child), td:not(:first-child) { text-align: right; } tfoot td { font-weight: 700; font-size: 15px; border-bottom: 0; }
  </style>
  <header><div><h2>Priya Nair Design</h2><p class="dim">priya@example.com</p></div><h1>Invoice #1187</h1></header>
  <div class="to"><p><span class="dim">Bill to</span><br>Anna Rossi<br>anna@example.com</p><p><span class="dim">Date</span> 13 October 2026<br><span class="dim">Due</span> 27 October 2026</p></div>
  <table><thead><tr><th>Work</th><th>Quantity</th><th>Amount (EUR)</th></tr></thead>
  <tbody>${rows.map((r) => `<tr><td>${r[0]}</td><td>${r[1]}</td><td>${r[2]}</td></tr>`).join('')}</tbody>
  <tfoot><tr><td>Total</td><td></td><td>840.00</td></tr></tfoot></table>`);
  const bytes = await page.pdf({ width: '740px', height: '400px', printBackground: true });
  await page.close();
  return bytes;
}

/** Lays the preview page over `raw` (the 2x picture of the window), at the place the app gave for the view. */
async function addView(ctx, page, base, raw, s) {
  const rect = await page.evaluate(() => window.__fakePreviewRect);
  if (!rect) throw new Error(`${s.name}: the app did not say where the view goes`);
  previewFile = { ...(await s.view()), dark: s.theme === 'dark' };
  const view = await ctx.newPage();
  view.on('pageerror', (e) => console.warn(`  [${s.name}] preview page error: ${e.message}`));
  await view.setViewportSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
  const painted = view.waitForRequest(/\/signal\/\d+\/painted\//, { timeout: 20000 });
  await view.goto(`${base}/preview/index.html`);
  await painted;
  await sleep(800);
  const picture = await view.screenshot();
  previewFile = null;
  // The window's thin border stays on top, as it does in the app (the view ends inside the window).
  const w = Math.round(rect.width * 2);
  const h = Math.round(rect.height * 2);
  const edges = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><path d="M1 0V${h}M${w - 1} 0V${h}" stroke="#808080" stroke-opacity=".45" stroke-width="2"/></svg>`;
  const framed = await sharp(picture).composite([{ input: Buffer.from(edges) }]).png().toBuffer();
  return sharp(raw).composite([{ input: framed, left: Math.round(rect.x * 2), top: Math.round(rect.y * 2) }]).png().toBuffer();
}

// ---------- the pictures ----------
// Each entry: name, size [w,h], theme, url (default main window), state(page) to reach the wanted view, and
// optional `scenario` (fake backend data set, default 'demo'), `ui` (extra persisted UI state), `frame` (false: not an app window) or `crop` ({x,y,w,h} in CSS px).
const SHOTS = [];
const shot = (s) => SHOTS.push(s);

/** Moves the keyboard focus out of the list, so the selected row has no hover buttons or focus ring. */
const blurList = async (page) => {
  await page.mouse.click(150, 18);
  await page.mouse.move(5, 5);
  await sleep(200);
};
const openMessage = async (page, text, wait = 1200) => {
  await rowOf(page, text).click();
  await sleep(wait);
  await blurList(page);
};
const openSettings = async (page, section) => {
  await page.keyboard.press('Control+,');
  await page.locator('.snav').waitFor();
  await page.locator('.snav button', { hasText: section }).click();
  await sleep(700);
  await page.mouse.move(5, 5);
};
/** Runs a dev hook the fake backend offers (see runScenario in fakeApi.ts). */
const scenario = (page, name) => page.evaluate((n) => window.__fakeScenario(n), name);

const hero = async (page) => openMessage(page, 'Brightloop', 1800);
shot({ name: 'hero-dark', size: [1600, 1000], theme: 'dark', state: hero });
shot({ name: 'hero-light', size: [1600, 1000], theme: 'light', state: hero });
// Phone crop: the list and the reading pane only, the sidebar is cut away.
shot({ name: 'hero-mobile-dark', size: [1000, 1000], viewport: [1600, 1000], crop: { x: 266, y: 0, width: 1000, height: 1000 }, theme: 'dark', state: hero });
shot({ name: 'hero-mobile-light', size: [1000, 1000], viewport: [1600, 1000], crop: { x: 266, y: 0, width: 1000, height: 1000 }, theme: 'light', state: hero });
shot({ name: 'light', size: [1600, 1000], theme: 'light', state: async (page) => {
  await page.getByRole('treeitem', { name: /^Work/ }).locator('..').getByRole('treeitem', { name: /Inbox/ }).first().click();
  await sleep(500);
  await openMessage(page, 'Invoice #1187', 1500);
} });

shot({ name: 'unified-inbox', size: [1000, 700], theme: 'light', state: (page) => openMessage(page, 'Invoice #1187') });
shot({ name: 'conversations', size: [1000, 700], theme: 'light', state: (page) => openMessage(page, 'Weekend plans', 1800) });
shot({ name: 'rules', size: [1000, 700], theme: 'light', state: (page) => openSettings(page, 'Rules') });
shot({ name: 'offline', size: [1000, 700], theme: 'light', state: async (page) => {
  await openMessage(page, 'Photos from the lake');
  await scenario(page, 'outboxQueued');
  await scenario(page, 'offline');
  await page.context().setOffline(true);
  await sleep(1200);
} });
// A narrower list: the bakery mail is 600 px wide and shall show whole.
shot({ name: 'email-dark', size: [1000, 700], theme: 'dark', ui: { listW: 280 }, state: async (page) => {
  await scenario(page, 'demoUnsubscribe');
  await openMessage(page, 'Pinewood Bakery', 1800);
} });
shot({ name: 'image-privacy', size: [1000, 700], theme: 'light', state: (page) => openMessage(page, 'Northfield Library', 1800) });
shot({ name: 'search', size: [1000, 700], theme: 'light', state: async (page) => {
  const box = page.getByPlaceholder(/Search/).first();
  await box.click();
  await box.fill('invoice');
  await box.press('Enter');
  await sleep(1500);
  await page.mouse.move(5, 5);
} });
// Notifications are set in two places: Settings > Notifications and "Keep running in the background" in General.
// This picture puts a piece of each side by side in one frame (a figure, not one window).
shot({ name: 'notifications', size: [1000, 700], theme: 'dark', build: async (cap) => {
  const W = 720, HA = 308, HB = 282, GAP = 20; // CSS px; each card ends between two settings
  const clip = (height) => ({ x: 232, y: 56, width: W, height });
  const a = await cap({ name: 'notifications-a', size: [1000, 700], crop: clip(HA), state: (page) => openSettings(page, 'Notifications') });
  const b = await cap({ name: 'notifications-b', size: [1000, 700], crop: clip(HB), state: (page) => openSettings(page, 'General') });
  const card = (buf, h) => sharp(buf).composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W * 2}" height="${h * 2}"><rect x="1" y="1" width="${W * 2 - 2}" height="${h * 2 - 2}" rx="24" fill="none" stroke="#888" stroke-opacity=".5" stroke-width="2"/></svg>`) }]).png().toBuffer();
  const top = Math.round((700 - (HA + GAP + HB)) / 2) * 2;
  return sharp({ create: { width: 2000, height: 1400, channels: 4, background: '#202020' } })
    .composite([{ input: await card(a, HA), left: (2000 - W * 2) / 2, top }, { input: await card(b, HB), left: (2000 - W * 2) / 2, top: top + (HA + GAP) * 2 }])
    .png().toBuffer();
} });
shot({ name: 'settings-accounts', size: [1000, 700], theme: 'light', state: (page) => openSettings(page, 'Accounts') });
shot({ name: 'add-account', size: [800, 600], theme: 'light', state: async (page) => {
  await page.keyboard.press('Control+,');
  await page.getByRole('button', { name: /Add account/ }).first().click();
  await page.getByLabel(/Email/i).first().fill('anna@example.com');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByText(/app password/i).first().waitFor();
  await sleep(500);
} });
// 0.10: a PDF from a mail, shown inside Letterdock.
let invoice = null;
shot({
  name: 'preview', size: [1000, 700], theme: 'light',
  state: async (page) => {
    await openMessage(page, 'Invoice #1187');
    await page.getByRole('button', { name: /^Show invoice-1187\.pdf/ }).click();
    await page.locator('.pv-bar').waitFor();
    await page.mouse.move(5, 5);
    await page.evaluate(() => document.activeElement?.blur()); // (in the app the focus is in the view)
    await sleep(500);
  },
  view: async () => ({ bytes: invoice, name: 'invoice-1187.pdf', kind: 'pdf', type: 'application/pdf' }),
});

// The compose window is its own page. Its "Send later" menu is open.
shot({
  name: 'send-later', size: [900, 650], theme: 'light', ready: '[contenteditable="true"]',
  url: '/compose.html',
  hash: '#req=' + encodeURIComponent(JSON.stringify({ mode: 'new', accountId: 'a1', mailto: 'mailto:priya@example.com?subject=Slides%20for%20Thursday' })),
  state: async (page) => {
    await sleep(800);
    const ed = page.locator('[contenteditable="true"]').first();
    await ed.click();
    await page.keyboard.press('Control+Home');
    await page.keyboard.type('Hi Priya,\n\nHere are the slides for Thursday. Could you take a quick look before the meeting?\n\nThanks,');
    await page.getByRole('button', { name: /More send options/ }).click();
    await sleep(500);
  },
});

// 0.8: the Senders page, counted on the demo mail, and the clean-up dialog of one sender.
const openSenders = async (page) => {
  // (The sidebar is a narrow rail of icons at this width.)
  await page.locator('.rail-tile[title="Senders"], nav.sidebar .srow:has-text("Senders")').first().click();
  await page.locator('.snd-page').waitFor();
  await sleep(1200);
  await page.mouse.move(5, 5);
};
shot({ name: 'senders', size: [1000, 700], theme: 'light', state: openSenders });
shot({ name: 'clean-up', size: [1000, 700], theme: 'light', state: async (page) => {
  await openSenders(page);
  await page.getByRole('button', { name: /^Clean up Pinewood Bakery/ }).click();
  await page.locator('.dlg').waitFor();
  await sleep(1500);
  await page.mouse.move(5, 5);
} });

// 0.6.0 pictures (DESIGN-SPEC 3.13), with the same demo mail as the others. Each opens a mail at the top of the list.
// The Snooze menu, opened with the alarm-clock button of the reading toolbar. That button needs a reading pane of
// 520 px or more (toolbarBits.tsx), so this picture is wider and has the sidebar collapsed.
shot({ name: 'snooze', size: [1100, 700], theme: 'light', ui: { sidebarCollapsed: true, listW: 300 }, state: async (page) => {
  await openMessage(page, 'Invoice #1187');
  await page.locator('#pane-reading .rtool button[aria-label="Snooze"]').click();
  await sleep(600);
  await page.mouse.move(5, 5);
} });
// A newsletter from a verified sender: the Unsubscribe button is in the header.
shot({ name: 'unsubscribe', size: [1000, 700], theme: 'light', ui: { listW: 280 }, state: async (page) => {
  await scenario(page, 'demoUnsubscribe');
  await openMessage(page, 'Pinewood Bakery', 1800);
} });
// The compose window with the Quick replies menu open (3 made-up replies).
shot({
  name: 'quick-replies', size: [900, 650], theme: 'light', ready: '[contenteditable="true"]',
  url: '/compose.html',
  hash: '#req=' + encodeURIComponent(JSON.stringify({ mode: 'new', accountId: 'a1', mailto: 'mailto:priya@example.com?subject=Slides%20for%20Thursday' })),
  state: async (page) => {
    await sleep(800);
    await page.getByRole('button', { name: /Quick replies/ }).first().click();
    await sleep(500);
  },
});

// ---------- run ----------
/** Opens one fresh browser context, reaches the state of `s` and returns the 2x PNG (transparent corners). */
async function capture(browser, base, s) {
  const [w, h] = s.size;
  const ctx = await browser.newContext({
    viewport: { width: s.viewport?.[0] ?? w, height: s.viewport?.[1] ?? h },
    deviceScaleFactor: 2,
    colorScheme: s.theme,
    locale: 'en-US',
    timezoneId: 'UTC',
  });
  await ctx.addInitScript((ui) => {
    try {
      localStorage.setItem('letterdock.ui', ui);
    } catch {
      /* ignore */
    }
  }, uiState(s.ui));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.warn(`  [${s.name}] page error: ${e.message}`));
  const url = s.url ?? '/';
  await page.clock.setFixedTime(FIXED_TIME);
  await page.goto(`${base}${url}${url.includes('?') ? '&' : '?'}${scenarioQuery(s.scenario)}${s.hash ?? ''}`);
  await page.waitForSelector(s.ready ?? '.panes', { timeout: 20000 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await sleep(500);
  if (s.frame !== false) await decorate(page);
  await s.state?.(page);
  await sleep(300);
  let raw = await page.screenshot({ omitBackground: true, ...(s.crop ? { clip: s.crop } : {}) });
  if (s.view) raw = await addView(ctx, page, base, raw, s);
  await ctx.close();
  return raw;
}

async function main() {
  const server = await createServer({
    root: join(root, 'src', 'renderer'),
    configFile: false,
    plugins: [react(), previewMain()],
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'warn',
  });
  await server.listen();
  const base = server.resolvedUrls.local[0].replace(/\/$/, '');
  const browser = await chromium.launch();
  const written = [];
  try {
    invoice = await invoicePdf(browser);
    for (const s of SHOTS) {
      if (only && !only.includes(s.name)) continue;
      const raw = s.build ? await s.build((o) => capture(browser, base, { theme: s.theme, ...o })) : await capture(browser, base, s);
      written.push(...(await writeImage(s.name, raw, s.size[0], s.size[1])));
    }
  } finally {
    await browser.close();
    await server.close();
  }
  if (!only || only.includes('og')) written.push(...(await makeOg()));
  if (!only || only.includes('icons')) await makeIcons();
  const total = written.reduce((n, f) => n + statSync(f).size, 0);
  console.log(`\nWrote ${written.length} images, ${(total / 1024 / 1024).toFixed(2)} MB in total.`);
}

/** Scale to the exact size, write an optimized PNG and a WebP twin. */
async function writeImage(name, raw, w, h) {
  const img = sharp(raw).resize(w, h, { kernel: 'lanczos3' });
  const png = join(outDir, `${name}.png`);
  const webp = join(outDir, `${name}.webp`);
  await img.clone().png({ palette: true, quality: 90, effort: 10, compressionLevel: 9 }).toFile(png);
  await img.clone().webp({ quality: 82, effort: 6 }).toFile(webp);
  // Full resolution (native 2x capture) for the viewer; the no-JS link opens the PNG.
  const fpng = join(fullDir, `${name}.png`);
  const fwebp = join(fullDir, `${name}.webp`);
  const full = sharp(raw);
  const fm = await full.metadata();
  await full.clone().png({ palette: true, quality: 90, effort: 10, compressionLevel: 9 }).toFile(fpng);
  await full.clone().webp({ quality: 82, effort: 6 }).toFile(fwebp);
  console.log(`${name}: ${w}x${h}  png ${(statSync(png).size / 1024).toFixed(0)} KB  webp ${(statSync(webp).size / 1024).toFixed(0)} KB  | full ${fm.width}x${fm.height} png ${(statSync(fpng).size / 1024).toFixed(0)} KB  webp ${(statSync(fwebp).size / 1024).toFixed(0)} KB`);
  return [png, webp, fpng, fwebp];
}

/** Social card 1200x630: brand blue, icon, name, one line, and a tilted piece of the light hero picture. */
async function makeOg() {
  const W = 1200, H = 630;
  const fonts = { loadSystemFonts: true, defaultFontFamily: 'Segoe UI' };
  const icon = new Resvg(readFileSync(join(root, 'build', 'icon.svg')), { fitTo: { mode: 'width', value: 160 } }).render().asPng();
  const bg = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0F6CBD"/><stop offset="1" stop-color="#0A5AA6"/></linearGradient></defs><rect width="${W}" height="${H}" fill="url(#g)"/></svg>`,
  ).render().asPng();
  const text = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Segoe UI Variable Display, Segoe UI, Arial, sans-serif" fill="#FFFFFF">
      <text x="64" y="388" font-size="72" font-weight="700">Letterdock</text>
      <text x="64" y="452" font-size="40">All your email accounts</text>
      <text x="64" y="502" font-size="40">in one free app.</text></svg>`,
    { font: fonts },
  ).render().asPng();
  // A piece of the hero (list + reading pane), tilted, with a soft shadow.
  const piece = await sharp(join(outDir, 'hero-light.png')).extract({ left: 266, top: 36, width: 1100, height: 760 }).resize(640).png().toBuffer();
  const rounded = await sharp(piece)
    .composite([{ input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="442"><rect width="640" height="442" rx="14"/></svg>'), blend: 'dest-in' }])
    .png().toBuffer();
  const tilted = await sharp(rounded).rotate(-4, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  const { width: tw, height: th } = await sharp(tilted).metadata();
  const shadow = await sharp(tilted).ensureAlpha().modulate({ brightness: 0 }).blur(18).png().toBuffer();
  const left = 600, top = 120;
  const place = async (buf, dx, dy, o = 1) => {
    const meta = await sharp(buf).metadata();
    const l = left + dx, t = top + dy;
    const cw = Math.min(meta.width, W - l), ch = Math.min(meta.height, H - t);
    const cropped = await sharp(buf).extract({ left: 0, top: 0, width: cw, height: ch }).png().toBuffer();
    const faded = o === 1 ? cropped : await sharp(cropped).ensureAlpha(o).png().toBuffer();
    return { input: faded, left: l, top: t };
  };
  void tw; void th;
  const out = join(siteDir, 'og.png');
  const layers = [
    { input: icon, left: 64, top: 150 },
    { input: text, left: 0, top: 0 },
    await place(shadow, 0, 16, 0.35),
    await place(tilted, 0, 0),
  ];
  await sharp(bg).composite(layers).png({ palette: true, quality: 90, effort: 10 }).toFile(out);
  console.log(`og: 1200x630  png ${(statSync(out).size / 1024).toFixed(0)} KB`);
  return [out];
}

/** favicon.svg, favicon.ico (16, 32 from the small design, 48 from the master), the 180 px touch icon and the web manifest icons (192, 512, maskable 512). */
async function makeIcons() {
  const master = readFileSync(join(root, 'build', 'icon.svg'));
  const small = readFileSync(join(root, 'build', 'icon-small.svg'));
  const render = (svg, size) => new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();
  writeFileSync(join(siteDir, 'favicon.svg'), master);
  writeFileSync(join(siteDir, 'favicon.ico'), await pngToIco([render(small, 16), render(small, 32), render(master, 48)]));
  const touch = await sharp(render(master, 180)).flatten({ background: '#0F6CBD' }).png().toBuffer();
  writeFileSync(join(siteDir, 'apple-touch-icon.png'), touch);
  writeFileSync(join(siteDir, 'icon-192.png'), render(master, 192));
  writeFileSync(join(siteDir, 'icon-512.png'), render(master, 512));
  // Maskable: the system may crop to a circle or squircle, so the logo sits inside the central 80% on a solid square.
  const inner = await sharp(render(master, 410)).png().toBuffer();
  const maskable = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#202020' } })
    .composite([{ input: inner, left: 51, top: 51 }])
    .png()
    .toBuffer();
  writeFileSync(join(siteDir, 'icon-maskable-512.png'), maskable);
  console.log('icons: favicon.svg, favicon.ico, apple-touch-icon.png, icon-192.png, icon-512.png, icon-maskable-512.png');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
