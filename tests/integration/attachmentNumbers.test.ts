// SQLite gives the number of a deleted row to the next one. An attachment loses its row when its mail is moved out of the
// download space, deleted or stored again; whoever still has the number (a window, a download that is running) must never
// get or change the file of ANOTHER mail. Real engine, fake server.
import { readFileSync } from 'node:fs';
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

it('a window still has the number of a mail that lost its download: it does not get the file of the next mail', async () => {
  const old = await open(anna);
  evict(anna);
  const next = await open(ben);
  const got = await file(old).then(ofWhom, (e: { appError?: { code: string } }) => e.appError?.code);
  expect(got).toBe('NOT_FOUND');
  expect(ofWhom(await file(next))).toBe('Ben');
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
