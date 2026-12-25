// The list preview made at arrival (a peek at the first KB) and the one made when the mail is opened come
// from the same source: the real text part, else our own text from the HTML. Never the parser's text.
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ftsText, makeSnippet } from '../../src/engine/messages/bodyUtils';
import { SnippetRepair } from '../../src/engine/messages/snippetRepair';
import type { MessageBody } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { PNG_BASE64, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { header, makeAccount, makeCtx } from '../helpers';

let server: FakeImapServer | null = null;
let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = null;
  server = null;
});

const PIC = `<img src="data:image/png;base64,${PNG_BASE64}" alt="logo">`;
const LONG = 'We have moved to a new office near the river and would love to show you around soon.';
const mail = (subject: string, type: string, body: string) =>
  `From: Shop <shop@example.com>\r\nTo: me@example.com\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@x>\r\nDate: Mon, 21 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: ${type}\r\n\r\n${body}\r\n`;
const HTML = 'text/html; charset=utf-8';
const alt = (plain: string, html: string, kind = 'alternative') =>
  [`multipart/${kind}; boundary="b1"`, `--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${plain}\r\n--b1\r\nContent-Type: ${HTML}\r\n\r\n${html}\r\n--b1--`] as const;

const MAILS: Record<string, { raw: string; want: string }> = {
  heading: { raw: mail('heading', HTML, `<html><body>${PIC}<h1>Big news</h1><p>${LONG}</p><a href="https://x.com/a?b=1">Read more</a></body></html>`), want: `Big news ${LONG} Read more` },
  table: { raw: mail('table', HTML, `<table><tr><th>Item</th></tr><tr><td>Two chairs</td></tr></table><h2>Thank you</h2>${PIC}`), want: 'Item Two chairs Thank you' },
  multipart: { raw: mail('multipart', ...alt(LONG, `<h1>Other words</h1><p>${LONG}</p>${PIC}`)), want: LONG },
  paypal: { raw: mail('paypal', 'text/plain; charset=utf-8', `<html><head><style>.a{color:red}</style></head><body><h1>Receipt</h1><p>${LONG}</p></body></html>`), want: `Receipt ${LONG}` },
  amazon: { raw: mail('amazon', ...alt(`music.amazon.com?ref_=pe_198314180_Control\r\n\r\nDear Dmytro, ${LONG}`, `<p>Dear Dmytro, ${LONG}</p>`)), want: `Dear Dmytro, ${LONG}` },
  footer: { raw: mail('footer', ...alt('Sent to the list', `<h1>Quarterly numbers</h1><p>${LONG}</p>`, 'mixed')), want: 'Sent to the list' },
};

it('the preview is the same before and after opening, without capitals, pictures or data', async () => {
  server = await startFakeImap({ inbox: Object.values(MAILS).map((m) => ({ raw: m.raw })) });
  h = await createHarness(server);
  const acc = await h.addAccount();
  await waitFor('synced', () => h!.inboxMessages(acc.id).length === Object.keys(MAILS).length);
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  const snippet = (s: string) => h!.inboxMessages(acc.id).find((m) => m.subject === s)!;
  for (const [name, m] of Object.entries(MAILS)) {
    expect(snippet(name).snippet, `${name} at arrival`).toBe(m.want);
    const body = (await h.engine.handle('messages.get', { messageId: snippet(name).id })) as MessageBody;
    expect(snippet(name).snippet, `${name} opened`).toBe(m.want);
    if (name === 'heading') expect(body.text).toBeNull(); // no text part: nothing invented
  }
  // Search still finds the words of the HTML, also behind a text part that is only a footer.
  const found = async (query: string) =>
    ((await h!.engine.handle('search.local', { query })) as { items: { subject: string }[] }).items.map((i) => i.subject);
  expect(await found('chairs')).toEqual(['table']);
  expect(await found('quarterly')).toEqual(['footer']);
});

describe('text helpers', () => {
  it('data: addresses never reach a preview; normal words with "data" stay', () => {
    expect(makeSnippet(`[data:image/png;base64,${PNG_BASE64}] Hello`, null)).toBe('Hello');
    expect(makeSnippet('[data:image/png;base64,iVBORw0KGgo Hello', null)).toBe('Hello');
    expect(makeSnippet('Logo data:image/gif;base64,R0lGOD Hello', null)).toBe('Logo Hello');
    expect(makeSnippet('New [data] in metadata: see data: 5/6', null)).toBe('New [data] in metadata: see data: 5/6');
  });
  it('the search text holds the HTML too when it says more than the text part', () => {
    expect(ftsText('Footer', '<p>A much longer text here</p>')).toBe('Footer\nA much longer text here');
    expect(ftsText('The same words here', '<p>The same words</p>')).toBe('The same words here');
  });
});

describe('repair v4 of stored previews', () => {
  const raw = (s: string) => deflateSync(Buffer.from(s));
  it('replaces previews made from the parser text, keeps good ones, and runs once', async () => {
    const { ctx, db, events } = makeCtx();
    ctx.accounts.insert(makeAccount(), 1);
    db.prepare("INSERT INTO folder (id, account_id, path, name, role) VALUES (1,'acc-1','INBOX','Inbox','inbox')").run();
    db.prepare("INSERT INTO kv VALUES ('snippet_repair_done_v3','1')").run();
    const html = `${PIC}<h1>Big news</h1><p>${LONG}</p>`;
    const generated = `[data:image/png;base64,${PNG_BASE64}]\n\nBIG NEWS\n\n${LONG}`;
    const caps = `BIG NEWS\n\n${LONG}`;
    const rows: { text: string | null; html: string | null; rawZ: Buffer | null; snippet: string; want: string }[] = [
      { text: generated, html, rawZ: raw(MAILS.heading!.raw), snippet: generated.slice(0, 200), want: `Big news ${LONG}` },
      { text: caps, html, rawZ: null, snippet: `BIG NEWS ${LONG}`, want: `Big news ${LONG}` }, // stored before the source was kept
      { text: `Hallo, ${LONG}`, html, rawZ: raw(MAILS.multipart!.raw), snippet: `Hallo, ${LONG}`, want: `Hallo, ${LONG}` },
      { text: 'Only text', html: null, rawZ: null, snippet: 'Only text', want: 'Only text' },
    ];
    const { added } = ctx.messages.upsertHeaders(rows.map((_, i) => header({ folderId: 1, uid: i + 1 })));
    rows.forEach((r, i) => ctx.messages.saveBody(added[i]!, { ...r, attachments: [], ftsBodyText: '' }, 1));
    const run = async () => {
      const job = new SnippetRepair(ctx);
      job.start();
      await job.whenDone();
    };
    await run();
    expect(ctx.messages.headers(added).map((m) => m.snippet)).toEqual(rows.map((r) => r.want));
    ctx.hub.flush();
    expect(events.flatMap((e) => (e.type === 'messages:changed' ? e.updated : []))).toEqual(added.slice(0, 2));
    db.prepare("UPDATE message SET snippet = 'x' WHERE id = ?").run(added[0]);
    await run();
    expect(ctx.messages.row(added[0]!)!.snippet).toBe('x');
    db.close();
  });

  it('a text part in the source is believed, and no preview gets empty', async () => {
    const { ctx, db } = makeCtx();
    ctx.accounts.insert(makeAccount(), 1);
    db.prepare("INSERT INTO folder (id, account_id, path, name, role) VALUES (1,'acc-1','INBOX','Inbox','inbox')").run();
    const html = `<h1>Big news</h1><p>${LONG}</p>`;
    const caps = `BIG NEWS\n\n${LONG}`;
    const own = `BIG NEWS ${LONG}`;
    const fromHtml = `Big news ${LONG}`;
    const mail = (...parts: string[]) => `Subject: x\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n${parts.map((p) => `--b\r\n${p}\r\n`).join('')}--b--\r\n`;
    const htmlPart = `Content-Type: text/html\r\n\r\n${html}`;
    const inner = (head: string) => mail(`Content-Type: multipart/alternative; boundary=c\r\n\r\n--c\r\n${head}\r\n\r\n${caps}\r\n--c\r\n${htmlPart}\r\n--c--`);
    const rows: { name: string; source: string | null; text: string | null; html: string; snippet: string; want: string }[] = [
      { name: 'a text part in capitals', source: mail(`Content-Type: text/plain\r\n\r\n${caps}`, htmlPart), text: caps, html, snippet: own, want: own },
      { name: 'without a type', source: mail(`\r\n${caps}`, htmlPart), text: caps, html, snippet: own, want: own },
      { name: 'only another header', source: inner('Content-Language: en'), text: caps, html, snippet: own, want: own },
      { name: 'a space in the header', source: inner('Content-Type : text/plain'), text: caps, html, snippet: own, want: own },
      { name: 'the type on the next line', source: inner('Content-Type:\r\n text/plain; charset=utf-8'), text: caps, html, snippet: own, want: own },
      { name: 'base64', source: mail(`Content-Transfer-Encoding: base64\r\n\r\n${Buffer.from(caps).toString('base64')}`, htmlPart), text: caps, html, snippet: own, want: own },
      { name: 'only HTML', source: mail(htmlPart), text: caps, html, snippet: own, want: fromHtml },
      { name: 'the text is an attachment', source: mail(htmlPart, 'Content-Type: text/plain; name=a.txt\r\nContent-Disposition: attachment\r\n\r\nnotes'), text: caps, html, snippet: own, want: fromHtml },
      { name: 'the text part has no text', source: mail('Content-Type: text/plain\r\n\r\n \r\n', htmlPart), text: caps, html, snippet: own, want: fromHtml },
      { name: 'the text part is the footer of a list, after the text that the parser made', source: mail(htmlPart, 'Content-Type: text/plain\r\n\r\nTo leave the list, write to us.'), text: `${caps}\nTo leave the list, write to us.`, html, snippet: own, want: fromHtml },
      { name: 'a text part one level down, and a footer after it', source: `Content-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\n${inner('Content-Type: text/plain').replaceAll('boundary="b"', 'boundary="d"').replaceAll('--b', '--d')}\r\n--b\r\nContent-Type: text/plain\r\n\r\nTo leave the list, write to us.\r\n--b--`, text: `${caps}\nTo leave the list, write to us.`, html, snippet: `${own} To leave the list, write to us.`, want: `${own} To leave the list, write to us.` },
      { name: 'nothing to read in the HTML', source: mail('Content-Type: text/html\r\n\r\n<img src=x>'), text: '[x]', html: '<img src="x">', snippet: 'Hello Ann', want: 'Hello Ann' },
      { name: 'the same, without a source', source: null, text: null, html: '<img src="x">', snippet: 'Hello Ann', want: 'Hello Ann' },
    ];
    const { added } = ctx.messages.upsertHeaders(rows.map((_, i) => header({ folderId: 1, uid: i + 1 })));
    rows.forEach((r, i) => ctx.messages.saveBody(added[i]!, { ...r, rawZ: r.source === null ? null : raw(r.source), attachments: [], ftsBodyText: '' }, 1));
    const job = new SnippetRepair(ctx);
    job.start();
    await job.whenDone();
    const got = ctx.messages.headers(added).map((m, i) => [rows[i]!.name, m.snippet]);
    expect(got).toEqual(rows.map((r) => [r.name, r.want]));
    db.close();
  });
});
