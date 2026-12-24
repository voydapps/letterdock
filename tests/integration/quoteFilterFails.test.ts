// Leaving the hidden preview line out of a quote is a nicety. When it fails, reply and forward open all the same,
// with all the text of the mail, and the log says so without any words of the mail.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as HiddenTextModule from '../../src/engine/smtp/hiddenText';

const broken = vi.hoisted(() => ({ how: '' }));
vi.mock('../../src/engine/smtp/hiddenText', async (original) => {
  const real = await original<typeof HiddenTextModule>();
  const withoutPreview = (html: string): string => {
    if (broken.how === 'throws') throw new TypeError('SECRET-WORDS of the mail\n    at SECRET-WORDS:1:1');
    if (broken.how === 'changed') {
      const e = new SyntaxError('SECRET-WORDS:12:30 of the mail');
      const { stack } = e; // (it keeps the first message)
      throw Object.assign(e, { message: 'changed later', stack });
    }
    return broken.how === 'stack' ? withoutPreview(html) + 'x' : real.withoutPreview(html);
  };
  return { ...real, withoutPreview };
});

import type { ComposeDraft } from '../../src/shared/ipc';
import { nullLogger } from '../../src/engine/logger';
import { quotableText, textToHtml } from '../../src/engine/smtp/mime';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

const HTML =
  '<html><body><div style="display:none">SECRET-WORDS in the preview</div><p style="margin:0">First</p><ul style="x:y"><li hidden>further down</li><li style="x:y">Item</li></ul>' +
  '<table style="width:100%"><tr><td style="color:red">Last &amp; least</td></tr></table></body></html>';
const RAW = [
  'From: News <news@shop.example>',
  'To: me@example.com',
  'Subject: Offers',
  'Message-ID: <news-1@shop.example>',
  'Date: Mon, 21 Dec 2026 10:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: text/html; charset=utf-8',
  '',
  HTML,
].join('\r\n');

let imap: FakeImapServer | null = null;
let h: Harness | null = null;
afterEach(async () => {
  broken.how = '';
  await h?.cleanup();
  await imap?.close().catch(() => undefined);
  h = imap = null;
});

async function boot() {
  const warnings: unknown[][] = [];
  imap = await startFakeImap({ inbox: [{ raw: RAW }] });
  h = await createHarness(imap, { log: { ...nullLogger(), warn: (...a: unknown[]) => void warnings.push(a) } as never });
  const acc = await h.addAccount();
  const id = (await waitFor('mail', () => h!.inboxMessages(acc.id)[0])).id;
  const handle = <T>(ch: string, req: unknown) => h!.engine.handle(ch, req) as Promise<T>;
  await handle('eml.open', { token: 'file-token-0001', data: new Uint8Array(Buffer.from(RAW)), fileName: 'a.eml', filePath: 'C:\\x\\a.eml', mtimeMs: 1 });
  return {
    noted: () => warnings.filter((w) => String(w[1]).includes('hidden text')),
    html: async (mode: 'reply' | 'replyAll' | 'forward') =>
      (await handle<ComposeDraft>('compose.prepare', { mode, sourceMessageId: id })).html,
    fromFile: async (mode: 'reply' | 'forward') => {
      const { draftId } = await handle<{ draftId: string }>('eml.compose', { token: 'file-token-0001', mode });
      return (await handle<ComposeDraft>('compose.prepare', { mode: 'new', draftId })).html;
    },
  };
}

describe('a reply or forward when the hidden text cannot be found', () => {
  it('works: without the hidden text, and nothing in the log', async () => {
    const c = await boot();
    for (const html of [await c.html('reply'), await c.html('forward'), await c.fromFile('reply')]) {
      expect(html).toContain('Last &amp; least');
      expect(html).toContain('further down');
      expect(html).not.toContain('SECRET-WORDS');
    }
    expect(c.noted()).toEqual([]);
  });

  it.each([
    ['throws', 'TypeError'],
    ['stack', 'RangeError'],
    ['changed', 'SyntaxError'],
  ])('broken (%s): the full quote as it was before, and one line in the log each time', async (how, err) => {
    const c = await boot();
    const old = textToHtml(quotableText({ html: HTML, text: null }));
    expect(old).toContain('SECRET-WORDS in the preview');
    broken.how = how;
    const all = [await c.html('reply'), await c.html('replyAll'), await c.html('forward'), await c.fromFile('reply'), await c.fromFile('forward')];
    for (const html of all) expect(html).toContain(`>${old}</`);
    expect(c.noted()).toHaveLength(all.length);
    for (const [line] of c.noted()) expect(line).toEqual({ err, at: how === 'changed' ? undefined : expect.stringMatching(/^\d+:\d+$/) });
    expect(JSON.stringify(c.noted())).not.toContain('SECRET-WORDS');
  });
});
