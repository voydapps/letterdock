// The number of an attachment: a window that is open can use it as long as the mail has that file, also when the mail lost its
// download or was stored again. Whoever has the number of a file that is gone (a window, a download that is running) must never
// get or change ANOTHER file: SQLite would give the number of a deleted row to the next one. Real engine, fake server.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PreparedAttachment } from '../../src/shared/internal';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startSlowProxy, type SlowProxy } from '../fakes/slowProxy';

const data = (who: string) => Buffer.from(`%PDF of ${who}\n`.repeat(5000));
const mail = (who: string) =>
  [`From: ${who} <a@example.com>`, 'To: Me <me@example.com>', `Subject: ${who}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${who}@fake.test>`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="B"', '', '--B', 'Content-Type: text/plain', '', 'See the file.', '--B', 'Content-Type: application/pdf; name="report.pdf"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="report.pdf"', '', data(who).toString('base64').replace(/(.{76})/g, '$1\r\n'), '--B--', ''].join('\r\n');

let imap: FakeImapServer;
let proxy: SlowProxy;
let h: Harness;
let anna: number;
let ben: number;

beforeEach(async () => {
  imap = await startFakeImap({ inbox: [{ raw: mail('Anna') }, { raw: mail('Ben') }] });
  proxy = await startSlowProxy(imap.port);
  h = await createHarness({ ...imap, port: proxy.port });
  const { id } = await h.addAccount();
  await waitFor('inbox', () => h.inboxMessages(id).length === 2);
  [anna, ben] = ['Anna', 'Ben'].map((s) => h.inboxMessages(id).find((m) => m.subject === s)!.id) as [number, number];
});
afterEach(async () => {
  proxy.rate = Infinity;
  await h.cleanup();
  await proxy.close();
  await imap.close();
});

/** Opens the mail; the number of its file. */
const open = async (messageId: number) => ((await h.engine.handle('messages.get', { messageId })) as { attachments: { id: number }[] }).attachments[0]!.id;
const file = (attachmentId: number) => h.engine.handle('attachments.prepare', { attachmentId }) as Promise<PreparedAttachment>;
const ofWhom = (f: PreparedAttachment) => /of (\w+)/.exec(readFileSync(f.path, 'utf8'))![1];
/** What the cleaning of the download space does with the mail that was not opened for the longest time. */
const evict = (messageId: number) => h.engine.ctx.messages.evictBodies([messageId]);

/** What the mail has now. */
const parts = (messageId: number) => h.engine.ctx.messages.attachments(messageId).map((a) => [a.id, a.filename] as [number, string]);
const P = (partId: string, filename: string, size = 5) => ({ partId, filename, contentType: 'application/pdf', size, contentId: null, inline: false });
const store = (messageId: number, attachments: ReturnType<typeof P>[]) =>
  h.engine.ctx.messages.saveBody(messageId, { text: 'x', html: null, snippet: 'x', ftsBodyText: 'x', incomplete: false, attachments } as never, Date.now());

it('a window is open and its mail loses its download: the file is still found, and it is the right one', async () => {
  const old = await open(anna);
  evict(anna);
  const next = await open(ben);
  expect(ofWhom(await file(old))).toBe('Anna');
  expect(ofWhom(await file(next))).toBe('Ben');
  // Its text is not on this PC, so the cleaning of the download space would never find this file: it is not noted.
  expect(h.engine.ctx.messages.attachmentRow(old)!.cached_path).toBeNull();
});

it('stored again: preview, open, save and forward work with the number that the window has', async () => {
  const old = await open(anna);
  evict(anna);
  expect(await open(anna)).toBe(old);
  expect(ofWhom(await file(old))).toBe('Anna'); // "Open" and "Save as"
  expect(await h.engine.handle('preview.list', { attachmentId: old })).toMatchObject({ messageId: anna, files: [{ id: old, filename: 'report.pdf' }] });
  expect(ofWhom((await h.engine.handle('preview.prepare', { attachmentId: old, hold: 'h1' })) as PreparedAttachment)).toBe('Anna');
  await h.engine.handle('attachments.release', { hold: 'h1' });
  const d = (await h.engine.handle('compose.prepare', { mode: 'forward', sourceMessageId: anna })) as { attachments: { filename: string }[]; missingAttachments?: unknown };
  expect([d.attachments.map((a) => a.filename), d.missingAttachments]).toEqual([['report.pdf'], undefined]);
});

it('the parts are others now: the same part keeps its number, a new one gets a new number, and a number is never given again', async () => {
  store(ben, [P('0', 'a.pdf'), P('1', 'b.pdf'), P('2', 'c.pdf')]);
  const [a, b, c] = parts(ben).map(([id]) => id) as [number, number, number];
  store(ben, [P('0', 'new.pdf'), P('1', 'b.pdf'), P('2', 'c.pdf', 6)]);
  const now = parts(ben);
  expect(now.map(([, name]) => name)).toEqual(['new.pdf', 'b.pdf', 'c.pdf']); // in the order of the mail
  expect(now[1]![0]).toBe(b);
  expect(Math.min(now[0]![0], now[2]![0])).toBeGreaterThan(c);
  await expect(file(a)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
  store(ben, []);
  store(ben, [P('0', 'a.pdf')]);
  expect(parts(ben)[0]![0]).toBeGreaterThan(now[2]![0]);
});

it('a draft gets another text on the server: the numbers of its old files are gone', async () => {
  const old = await open(anna);
  const row = h.engine.ctx.messages.row(anna)!;
  h.engine.ctx.messages.replaceHeader(anna, { uid: row.uid, messageId: row.message_id, inReplyTo: null, references: null, subject: 'other', from: null, to: [], cc: [], bcc: [], replyTo: [], dateMs: 1, internalMs: 1, size: 1, modseq: null, hasAttachments: true } as never);
  await expect(file(old)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
});

it('the row and the mail do not fit: never the file of another part', async () => {
  const old = await open(anna);
  h.engine.ctx.db.prepare("UPDATE attachment SET filename = 'other.pdf', size = 7 WHERE id = ?").run(old);
  await expect(file(old)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
});

it('stored again: a file that is on this PC stays, unless it is not what the mail has', async () => {
  const old = await open(anna);
  const { path } = await file(old);
  const again = async () => {
    h.engine.ctx.db.prepare("UPDATE message SET body_state = 'none' WHERE id = ?").run(anna);
    expect(await open(anna)).toBe(old);
    return h.engine.ctx.messages.attachmentRow(old)!.cached_path;
  };
  expect(await again()).toBe(path);
  writeFileSync(path, Buffer.alloc(data('Anna').length, 'z')); // the same size
  expect(await again()).toBeNull();
  expect(ofWhom(await file(old))).toBe('Anna');
});

it('a download ends after its row is gone: the next mail keeps its own file', async () => {
  const old = await open(anna);
  h.engine.ctx.db.prepare('UPDATE body SET raw_z = NULL').run(); // (the file has to come from the server)
  proxy.rate = 2000;
  let done = false;
  const running = file(old).finally(() => (done = true));
  await new Promise((r) => setTimeout(r, 300));
  expect(done).toBe(false);
  evict(anna);
  // Ben's mail is on this PC already: only its rows are written.
  h.engine.ctx.messages.saveBody(ben, { text: 'x', html: null, snippet: 'x', ftsBodyText: 'x', incomplete: false, attachments: [{ partId: '0', filename: 'report.pdf', contentType: 'application/pdf', size: 5, contentId: null, inline: false }] } as never, Date.now());
  proxy.rate = Infinity;
  expect(ofWhom(await running)).toBe('Anna');
  expect(h.engine.ctx.messages.attachments(ben)).toHaveLength(1);
  expect(ofWhom(await file(h.engine.ctx.messages.attachments(ben)[0]!.id))).toBe('Ben');
}, 60_000);

it('a row that an older version filled with the file of another mail is not believed', async () => {
  const [a, b] = [await file(await open(anna)), await open(ben)];
  h.engine.ctx.db.prepare('UPDATE attachment SET cached_path = ? WHERE id = ?').run(a.path, b);
  expect(ofWhom(await file(b))).toBe('Ben');
  expect(ofWhom(await file(b))).toBe('Ben'); // (now from this PC)
});

it('the path is only written into the row of the same file of the same mail', async () => {
  const b = await open(ben);
  h.engine.ctx.messages.setAttachmentPath({ id: b, message_pk: anna, part_id: '0' }, 'C:\\wrong');
  h.engine.ctx.messages.setAttachmentPath({ id: b, message_pk: ben, part_id: '1' }, 'C:\\wrong');
  expect(h.engine.ctx.messages.attachmentRow(b)!.cached_path).toBeNull();
});
