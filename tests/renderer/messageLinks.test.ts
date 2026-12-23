// @vitest-environment node
// Links in the message frame of the real app (Vite + the fake demo backend) in Chromium: text links, image maps, the
// target line, the question before a misleading link, a slow picture, and the picture banner. Skipped without Chromium.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import type { Browser, Page } from 'playwright';
import type { ViteDevServer } from 'vite';
import type { MessageBody } from '../../src/shared/ipc';
import { WORD_MAIL } from './wordMail';

const root = resolve(__dirname, '..', '..');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const HTML =
  '<p><a id="plain" href="https://shop.example/sale?x=1">Open the sale</a></p>' +
  '<p><a id="fake" href="https://other.example/login">paypal.com</a></p>' +
  '<p><a id="same" href="https://click.paypal.com/t/1">paypal.com</a></p>' +
  '<p><a id="own" href="https://click.mailer.example/t/1">Shop.com</a></p>' +
  '<p><a id="share" href="file://other.example/share">A file</a> <a id="relative" href="page.html">Relative</a></p>' +
  `<img id="map" src="${PNG}" width="200" height="100" usemap="#m"><map name="m">` +
  '<area shape="rect" coords="0,0,100,100" href="https://shop.example/left" alt="Left">' +
  '<area shape="rect" coords="100,0,200,100" href="file://other.example/share" alt="Right"></map>';

describe('links in a message (real Chromium; skipped when it is not installed)', () => {
  let browser: Browser | null = null;
  let server: ViteDevServer | null = null;
  let base = '';
  beforeAll(async () => {
    try {
      const { chromium } = await import('playwright');
      browser = await chromium.launch();
      const { createServer } = await import('vite');
      const react = (await import('@vitejs/plugin-react')).default;
      server = await createServer({
        root: join(root, 'src', 'renderer'),
        configFile: false,
        plugins: [react()],
        server: { host: '127.0.0.1', port: 0 },
        logLevel: 'error',
      });
      await server.listen();
      base = server.resolvedUrls!.local[0]!.replace(/\/$/, '');
    } catch (e) {
      if (process.env.CI) throw e; // on CI Chromium is installed: fail, never skip
      browser = null;
    }
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  type Win = { api: { invoke: (c: string, r: unknown) => Promise<unknown> }; opened: string[] };
  /** Opens a message whose body is replaced by `over`; every address the app wants to open is kept in `opened`. */
  async function open(over: Partial<MessageBody>, neverLoaded = false, colorScheme: 'light' | 'dark' = 'light'): Promise<{ page: Page; close: () => Promise<void>; opened: () => Promise<string[]> }> {
    const ctx = await browser!.newContext({ viewport: { width: 1400, height: 800 }, locale: 'en-US', colorScheme });
    const page = await ctx.newPage();
    await page.goto(`${base}/?fake=1&scenario=demo`);
    await page.waitForSelector('.panes');
    page.setDefaultTimeout(6000);
    await page.evaluate(async (o) => {
      const w = window as unknown as Win;
      const old = w.api.invoke.bind(w.api);
      await old('settings.set', { remoteImages: 'allowKnownSenders' });
      w.opened = [];
      const invoke = async (c: string, r: unknown) => {
        if (c === 'app.openExternal') return void w.opened.push((r as { url: string }).url);
        const res = await old(c, r);
        return c === 'messages.get' ? { ...(res as object), ...o, text: null } : res;
      };
      w.api = { ...w.api, invoke };
    }, over);
    // A picture that does not arrive holds back the load event of the frame: the app never hears it here.
    if (neverLoaded) {
      await page.evaluate(() => {
        const add = HTMLIFrameElement.prototype.addEventListener;
        HTMLIFrameElement.prototype.addEventListener = function (this: HTMLIFrameElement, ...a: Parameters<typeof add>) {
          if (a[0] !== 'load') add.apply(this, a);
        } as typeof add;
      });
    }
    await page.getByText('Daily Confirmation').first().click();
    await page.waitForFunction(() => !!document.querySelector<HTMLIFrameElement>('.mbody iframe')?.contentDocument?.body?.children.length);
    await page.waitForTimeout(300);
    return { page, close: () => ctx.close(), opened: () => page.evaluate(() => (window as unknown as Win).opened) };
  }
  const line = (page: Page) => page.evaluate(() => {
    const l = document.querySelector<HTMLElement>('.linkline');
    return !l || l.hidden ? null : { text: l.textContent, left: l.getBoundingClientRect().left, bottom: l.getBoundingClientRect().bottom };
  });

  it('text links and image maps open through the app; other addresses do nothing', async (ctx) => {
    if (!browser) return ctx.skip();
    const { page, close, opened } = await open({ html: HTML });
    try {
      const frame = page.frameLocator('.mbody iframe');
      await frame.locator('#plain').click();
      await frame.locator('#map').click({ position: { x: 30, y: 50 }, force: true });
      await frame.locator('#map').click({ position: { x: 160, y: 50 }, force: true });
      await frame.locator('#share').click();
      await frame.locator('#relative').click();
      await frame.locator('#same').click();
      await page.waitForTimeout(200);
      expect(await opened()).toEqual(['https://shop.example/sale?x=1', 'https://shop.example/left', 'https://click.paypal.com/t/1']);
      expect(await page.locator('.mbody iframe').evaluate((f: HTMLIFrameElement) => f.contentDocument!.URL)).toBe('about:srcdoc');
      expect(page.context().pages()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('the right button opens nothing, the middle button opens the link', async (ctx) => {
    if (!browser) return ctx.skip();
    const { page, close, opened } = await open({ html: HTML });
    try {
      const frame = page.frameLocator('.mbody iframe');
      await frame.locator('#plain').click({ button: 'right' });
      await frame.locator('#fake').click({ button: 'right' });
      await page.waitForTimeout(200);
      expect(await opened()).toEqual([]);
      expect(await page.getByRole('dialog').count()).toBe(0);
      await frame.locator('#plain').click({ button: 'middle' });
      await page.waitForTimeout(200);
      expect(await opened()).toEqual(['https://shop.example/sale?x=1']);
      expect(page.context().pages()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('Chromium understands the turned size conditions', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
    try {
      const ask = (q: string) => page.evaluate((x) => [matchMedia(x).media !== 'not all', matchMedia(x).matches], q);
      expect(await ask('(600px>width)')).toEqual([true, false]);
      expect(await ask('(600px>=width)')).toEqual([true, true]);
      expect(await ask('(700px>width>=400px)')).toEqual([true, true]);
    } finally {
      await page.close();
    }
  });

  it('a Word mail looks as it was written: its paragraphs have no extra space, and it is readable in dark mode', async (ctx) => {
    if (!browser) return ctx.skip();
    const lum = (rgb: string) => (rgb.match(/[\d.]+/g) ?? []).slice(0, 3).reduce((a, n) => a + Number(n), 0) / 765;
    for (const theme of ['light', 'dark'] as const) {
      const { page, close } = await open({ html: WORD_MAIL }, false, theme);
      try {
        const look = () =>
          page.locator('.mbody iframe').evaluate((f: HTMLIFrameElement) => {
            const d = f.contentDocument!;
            const cs = (q: string) => d.defaultView!.getComputedStyle(d.querySelector(q)!);
            return { margin: cs('#one').margin, size: cs('#one').fontSize, text: cs('#one span').color, link: cs('#two a').color, scheme: cs('html').colorScheme };
          });
        const l = await look();
        expect(l.margin).toBe('0px');
        expect(parseFloat(l.size)).toBeCloseTo(14.67, 1); // 11 pt
        if (theme === 'dark') {
          expect(lum(l.text), JSON.stringify(l)).toBeGreaterThan(0.6);
          expect(lum(l.link), JSON.stringify(l)).toBeGreaterThan(0.45);
        } else expect(lum(l.text)).toBeLessThan(0.2);
      } finally {
        await close();
      }
    }
  });

  it('shows the target at the bottom left of the message area, for the mouse and the keyboard', async (ctx) => {
    if (!browser) return ctx.skip();
    const { page, close } = await open({ html: HTML });
    try {
      const frame = page.frameLocator('.mbody iframe');
      await frame.locator('#fake').hover();
      const l = (await line(page))!;
      expect(l.text).toBe('https://other.example/login');
      const area = (await page.locator('.rbody').first().boundingBox())!;
      expect(Math.abs(l.left - area.x)).toBeLessThan(2);
      expect(Math.abs(l.bottom - (area.y + area.height))).toBeLessThan(2);
      await frame.locator('#map').hover({ position: { x: 30, y: 50 }, force: true });
      expect((await line(page))!.text).toBe('https://shop.example/left');
      await page.mouse.move(5, 5);
      expect(await line(page)).toBeNull();
      await page.locator('.mbody iframe').focus();
      await page.keyboard.press('Tab');
      expect((await line(page))!.text).toBe('https://shop.example/sale?x=1');
    } finally {
      await close();
    }
  });

  it('asks before a link whose text names another website; a confirmed sender may use its own name', async (ctx) => {
    if (!browser) return ctx.skip();
    const from = { name: 'Shop', address: 'news@mail.shop.com' };
    for (const senderAuth of ['unknown', 'verified'] as const) {
      const { page, close, opened } = await open({ html: HTML, senderAuth, header: { from } as never });
      try {
        const frame = page.frameLocator('.mbody iframe');
        await frame.locator('#fake').click();
        const dlg = page.getByRole('dialog');
        await dlg.waitFor();
        expect(await dlg.textContent()).toContain('It goes to: https://other.example/login');
        await dlg.getByRole('button', { name: 'Cancel' }).click();
        expect(await opened()).toEqual([]);
        await frame.locator('#own').click();
        await page.waitForTimeout(200);
        expect(await page.getByRole('dialog').count(), senderAuth).toBe(senderAuth === 'verified' ? 0 : 1);
        expect(await opened()).toEqual(senderAuth === 'verified' ? ['https://click.mailer.example/t/1'] : []);
      } finally {
        await close();
      }
    }
  });

  it('links work, and are checked, before all pictures have arrived', async (ctx) => {
    if (!browser) return ctx.skip();
    const { page, close, opened } = await open({ html: HTML }, true);
    try {
      const frame = page.frameLocator('.mbody iframe');
      await frame.locator('#plain').click();
      await frame.locator('#fake').click();
      await page.getByRole('dialog').waitFor();
      expect(await opened()).toEqual(['https://shop.example/sale?x=1']);
      expect(page.context().pages()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('says why pictures of an "always load" sender did not load', async (ctx) => {
    if (!browser) return ctx.skip();
    const { page, close } = await open({
      html: '<p>Hi</p><img src="https://img.example/a.png" width="300" height="100">',
      imagesHeldBack: true,
      senderImagesAllowed: false,
    });
    try {
      expect(await page.locator('.rbanner').getByText('Always load from').count()).toBe(0);
      expect(await page.locator('.rbanner').getByText('Load images').count()).toBe(1);
      expect(await page.locator('.rbanner').first().textContent()).toMatch(/This message may not really be from .+, so its images did not load by themselves\./);
    } finally {
      await close();
    }
  });
});
