// A message that cannot be read must not stop the engine again and again (counter in the database,
// written before the parser runs), must always show something, and a full disk must not hide mail.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComposeDraft, MessageBody } from '../../src/shared/ipc';
import { createHarness, REAL_PARSE_WORKER, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

const STUCK = join(import.meta.dirname, '../fixtures/stuckMailParser.mjs');
let server: FakeImapServer | null = null;
let h: Harness | null = null;
const dirs: string[] = [];

afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = null;
  server = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

const withBody = (subject: string, body: string, type = 'text/html') =>
  rawMessage({ subject, messageId: `<${subject}@x>`, from: 'Anna <anna@example.com>' }).replace(
    /\r?\n\r?\n[\s\S]*$/,
    `\r\nX-Pad: 1\r\n\r\n${body}\r\n`,
  ).replace(/Content-Type:[^\r\n]*/i, `Content-Type: ${type}`);
/** More tags than the engine reads by itself, so the worker gets it. */
const many = (word: string) => `<p>${word} text</p>${'<b>x</b>'.repeat(11_000)}`;

async function boot(raws: string[], opts: HarnessOptions = {}) {
  server ??= await startFakeImap({ inbox: raws.map((raw) => ({ raw })) });
  h = await createHarness(server, opts);
  const acc = h.engine.ctx.accounts.list()[0] ?? (await h.addAccount());
  if (!h.engine.sessions.has(acc.id)) h.engine.start();
  await waitFor('synced', () => h!.inboxMessages(acc.id).length === raws.length);
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  return { acc, id: (s: string) => h!.inboxMessages(acc.id).find((m) => m.subject === s)!.id };
}
const open = (messageId: number) => h!.engine.handle('messages.get', { messageId }) as Promise<MessageBody>;
const row = (id: number) => h!.engine.ctx.messages.row(id)!;

describe('a message the parser never finishes', () => {
  it('is counted before reading, shows its text, and is left alone after two tries', async () => {
    const c = await boot([withBody('stuck', many('HANG'))], { parseWorkerFile: STUCK, parseLimitMs: 1200, appVersion: '1.0.0' });
    const id = c.id('stuck');
    const first = open(id);
    // While the parser runs the try is in the database already: a crash now would count.
    await waitFor('counted', () => row(id).body_tries === 1);
    expect(row(id).body_state).toBe('none');
    const body = await first;
    expect(body.notice).toBe('incomplete');
    expect(body.text).toContain('HANG text');
    expect(body.html).toBeNull();
    // A second try (from the stored source: the server is not asked again).
    await server!.close();
    expect((await open(id)).notice).toBe('incomplete');
    expect(row(id).body_tries).toBe(2);
    // From now on at once, without the parser.
    const t = Date.now();
    const third = await open(id);
    expect(Date.now() - t).toBeLessThan(500);
    expect(third).toMatchObject({ notice: 'incomplete' });
    expect(((await h!.engine.handle('messages.rawSource', { messageId: id })) as { source: string }).source).toContain('HANG');
  });

  it('that crashed the app twice is skipped by the background download and still opens', async () => {
    const c = await boot([withBody('bad', many('HANG')), withBody('good', '<p>good</p>')], {
      parseWorkerFile: STUCK, parseLimitMs: 60_000, appVersion: '1.0.0',
    });
    const id = c.id('bad');
    const m = h!.engine.ctx.messages;
    m.setBodyTries(id, 2); // what two crashes leave behind
    expect(m.prefetchNextIds(c.acc.id, 0, 1e9, 10, []).map((x) => x.id)).toEqual([c.id('good')]);
    expect(m.prefetchCount(c.acc.id, 0, 1e9, [])).toBe(1);
    expect(m.prefetchEligible(c.acc.id, id, 1e9)).toBeNull();
    expect(await h!.engine.ctx.prefetchMessage!(id)).toEqual({ kind: 'skip' });
    h!.engine.ctx.db.prepare("UPDATE message SET snippet = '', snippet_checked = 0").run();
    expect(m.snippetTodo(row(id).folder_id, 10).map((x) => x.id)).toEqual([c.id('good')]);
    const t = Date.now();
    expect(await open(id)).toMatchObject({ notice: 'incomplete', text: expect.stringContaining('HANG text') as string });
    expect(Date.now() - t).toBeLessThan(5000);
  });

  it('gets one more try from a new version of the app', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'letterdock-robust-'));
    dirs.push(dir);
    const opts = { dataDir: dir, dbFile: join(dir, 'mail.db'), secrets: new Map<string, string>() };
    const raws = [withBody('odd', many('HANG'))];
    const c = await boot(raws, { ...opts, parseWorkerFile: STUCK, parseLimitMs: 300, appVersion: '1.0.0' });
    const id = c.id('odd');
    await open(id);
    await open(id);
    expect(row(id).body_tries).toBe(2);
    await h!.engine.shutdown();
    // The same version leaves it alone, a newer one (whose parser can read it) shows all of it.
    await boot(raws, { ...opts, appVersion: '1.0.0' });
    expect((await open(id)).notice).toBe('incomplete');
    await h!.engine.shutdown();
    await boot(raws, { ...opts, appVersion: '1.1.0' });
    const body = await open(id);
    expect(body.notice).toBeUndefined();
    expect(body.html).toContain('HANG text');
    expect(row(id).body_tries).toBe(0);
  });
});

it('HTML with 40,000 nested elements opens as text, also with the real worker, and is not read again', async () => {
  const c = await boot([withBody('deep', `<p>First line</p>${'<div>'.repeat(40_000)}bottom`)], { parseWorkerFile: REAL_PARSE_WORKER });
  const id = c.id('deep');
  const t = Date.now();
  const body = await open(id);
  expect(Date.now() - t).toBeLessThan(8000);
  expect(body).toMatchObject({ notice: 'incomplete', html: null, text: 'First line\nbottom' });
  expect(h!.engine.ctx.messages.isBodyBlocked(row(id))).toBe(true);
});

it.each([
  ['cells in list items', '', '<li><td>'],
  ['list items in paragraphs', '', '<p><li>word '],
  ['lines in 400 quotes', '<blockquote>'.repeat(400), 'x<br>'],
  ['lines in 200 lists', '<ul><li>'.repeat(200), 'x<br>'],
])('1 MB of %s: opening, replying and saving the draft do not hold up the engine', async (_name, start, piece) => {
  const c = await boot([withBody('nested', `<p>First line</p>${start}${piece.repeat(Math.ceil((1024 * 1024) / piece.length))}`)], { parseWorkerFile: REAL_PARSE_WORKER });
  const id = c.id('nested');
  const { engine } = h!;
  let last = performance.now();
  let longest = 0;
  const watch = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  const body = await open(id);
  expect(body.html ?? body.text).toContain('First line');
  const draft = (await engine.handle('compose.prepare', { mode: 'reply', sourceMessageId: id })) as ComposeDraft;
  expect(draft.html).toContain('First line');
  await engine.handle('compose.saveDraft', {
    draftId: draft.draftId, accountId: c.acc.id, to: draft.to, cc: [], bcc: [], subject: draft.subject, html: draft.html,
    attachmentTokens: [],
  });
  await new Promise((r) => setTimeout(r, 50));
  clearInterval(watch);
  expect(longest).toBeLessThan(1500);
}, 60_000);

it('ordinary mail leaves no mark', async () => {
  const c = await boot([withBody('fine', '<p>Hello</p>')]);
  const body = await open(c.id('fine'));
  expect(body.notice).toBeUndefined();
  expect(body.html).toContain('Hello');
  expect(row(c.id('fine')).body_tries).toBe(0);
});

it('a full disk: the message is shown with a notice, and saved when there is space again', async () => {
  const c = await boot([withBody('full', `<p>Read me</p>${'<i>some words here</i>'.repeat(3000)}`)]);
  const id = c.id('full');
  const db = h!.engine.ctx.db;
  // SQLite's own "disk is full": no page may be added any more.
  db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true }) as number}`);
  const body = await open(id);
  expect(body).toMatchObject({ notice: 'diskFull', attachments: [] });
  expect(body.html).toContain('Read me');
  expect(row(id).body_state).toBe('none');
  expect(await h!.engine.ctx.prefetchMessage!(id)).toEqual({ kind: 'diskFull' });
  db.pragma('max_page_count = 1073741823');
  expect((await open(id)).notice).toBeUndefined();
  expect(row(id)).toMatchObject({ body_state: 'cached', body_tries: 0 });
  // A message that is stored already opens too, although "last opened" cannot be written.
  const full = vi.spyOn(h!.engine.ctx.messages, 'touchBody').mockImplementation(() => {
    throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
  });
  expect((await open(id)).html).toContain('Read me');
  expect(full).toHaveBeenCalled();
});

it('.eml files: a stuck or too deep one opens with its headers and text', async () => {
  await boot([], { parseWorkerFile: STUCK, parseLimitMs: 1000 });
  const openFile = async (token: string, raw: string) => {
    await h!.engine.handle('eml.open', { token, data: new Uint8Array(Buffer.from(raw)), fileName: 'a.eml', filePath: 'C:\\a.eml', mtimeMs: 1 });
    return ((await h!.engine.handle('eml.get', { token })) as { body: MessageBody }).body;
  };
  const deep = await openFile('token-deep', withBody('deepfile', `${'<div>'.repeat(3000)}inside`));
  expect(deep).toMatchObject({ notice: 'incomplete', html: null, text: 'inside' });
  const stuck = await openFile('token-crash', withBody('crashfile', many('CRASH')));
  expect(stuck).toMatchObject({ notice: 'incomplete', text: expect.stringContaining('CRASH text') as string });
  expect(stuck.header).toMatchObject({ subject: 'crashfile', from: { address: 'anna@example.com' } });
});
