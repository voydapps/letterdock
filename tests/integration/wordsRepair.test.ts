// The one-time repair of the search words and snippets of mail that was downloaded by 0.9.1 or before.
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LATEST_VERSION } from '../../src/engine/db/migrations';
import { WORDS_DONE, WORDS_KEY, WordsRepair } from '../../src/engine/messages/wordsRepair';
import type { ComposeDraft } from '../../src/shared/ipc';
import { createHarness, REAL_PARSE_WORKER, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { fullDiskFrom } from '../fakes/fullDisk';
import { ftsText as oldFtsText, makeSnippet as oldMakeSnippet } from '../fixtures/legacyBodyUtils';
import { header, makeAccount, makeCtx } from '../helpers';

const ROWS: { text: string | null; html: string | null; raw?: string; words: string; snippet: string }[] = [
  { text: null, html: '<p><b>W</b>ord of <i>H</i>ello</p>', words: 'Word of Hello', snippet: 'Word of Hello' },
  { text: 'Only text', html: null, words: 'Only text', snippet: 'Only text' },
  { text: 'store opensnine daily and more', html: '<td>store opens</td><td>nine daily</td>', raw: 'Content-Type: text/plain\r\n\r\nx', words: 'store opensnine daily and more\nopens nine', snippet: 'store opensnine daily and more' },
  // The text was made by the parser (0.6): the source has no text part.
  { text: 'BIG NEWS\n\nToday <b>o</b>nly here', html: '<h1>Big news</h1><p>T<b>o</b>day</p>', raw: 'Content-Type: text/html\r\n\r\nx', words: 'Big news Today', snippet: 'Big news Today' },
  { text: null, html: '<div>Good already</div>', words: 'Good already', snippet: 'Good already' },
];

/** A database as 0.9.1 left it. */
function oldMail(rows = ROWS) {
  const c = makeCtx();
  const { ctx, db } = c;
  ctx.accounts.insert(makeAccount(), 1);
  db.prepare("INSERT INTO folder (id, account_id, path, name, role) VALUES (1,'acc-1','INBOX','Inbox','inbox')").run();
  const { added } = ctx.messages.upsertHeaders(rows.map((_, i) => header({ folderId: 1, uid: i + 1, subject: `mail ${i}` })));
  rows.forEach((r, i) =>
    ctx.messages.saveBody(
      added[i]!,
      {
        text: r.text,
        html: r.html,
        rawZ: r.raw ? deflateSync(Buffer.from(r.raw)) : null,
        snippet: oldMakeSnippet(r.text, r.html),
        attachments: [{ partId: '0', filename: 'a.txt', contentType: 'text/plain', size: 3, contentId: null, inline: false }],
        ftsBodyText: oldFtsText(r.text, r.html),
      },
      5,
    ),
  );
  const texts = () =>
    added.map((id) => {
      const t = ctx.messages.indexedText(id);
      return t && { words: t.words, snippet: t.snippet, same: t.snippet === t.ftsSnippet };
    });
  const kv = (k: string) => (db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v;
  const writes = vi.spyOn(ctx.messages, 'rewriteIndexedText');
  const written = () => writes.mock.calls.map((x) => x[0]);
  return { ...c, ids: added, texts, kv, written };
}
const close = (m: Pick<ReturnType<typeof makeCtx>, 'ctx' | 'db'>) => {
  m.ctx.hub.close();
  m.db.close();
};
const WANT = ROWS.map((r) => ({ words: r.words, snippet: r.snippet, same: true }));
const run = async (ctx: ReturnType<typeof makeCtx>['ctx'], mustWait?: () => boolean) => {
  const job = new WordsRepair(ctx, mustWait);
  job.start();
  await job.whenDone();
};

describe('repair of the search words', () => {
  it('makes both texts again, writes only the ones that differ, touches nothing else, and runs once', async () => {
    const m = oldMail();
    const rest = () => ({
      messages: m.db.prepare('SELECT * FROM message ORDER BY id').all().map((r) => ({ ...(r as object), snippet: '' })),
      others: ['body', 'attachment', 'folder', 'account'].map((t) => m.db.prepare(`SELECT * FROM ${t}`).all()),
      index: m.db.prepare('SELECT rowid, subject, from_text, to_text FROM message_fts ORDER BY rowid').all(),
      version: m.db.pragma('user_version', { simple: true }),
    });
    const before = rest();
    expect(m.texts()).not.toEqual(WANT);
    await run(m.ctx);
    expect(m.texts()).toEqual(WANT);
    expect(rest()).toEqual(before);
    expect(before.version).toBe(LATEST_VERSION);
    expect(m.written()).toEqual([m.ids[0], m.ids[2], m.ids[3]]);
    const find = (w: string) => m.db.prepare('SELECT rowid FROM message_fts WHERE message_fts MATCH ?').pluck().all(w);
    expect(find('word')).toEqual([m.ids[0]]);
    expect(find('nine')).toEqual([m.ids[2]]);
    m.db.exec("INSERT INTO message_fts(message_fts) VALUES('integrity-check')");
    // The list hears of the new snippets, not of mail where only the index changed.
    m.ctx.hub.flush();
    expect(m.events.flatMap((e) => (e.type === 'messages:changed' ? e.updated : []))).toEqual([m.ids[0], m.ids[3]]);
    expect(m.kv(WORDS_DONE)).toBe('1');
    m.db.prepare("UPDATE message SET snippet = 'x' WHERE id = ?").run(m.ids[0]);
    await run(m.ctx);
    expect(m.ctx.messages.row(m.ids[0]!)!.snippet).toBe('x');
    close(m);
  });

  it('a stop at any moment: the next start goes on, and no message is left out', async () => {
    for (let after = 0; after < 14; after++) {
      const m = oldMail();
      const job = new WordsRepair(m.ctx);
      job.start();
      for (let i = 0; i < after; i++) await (i % 3 === 2 ? new Promise((r) => setTimeout(r, 1)) : Promise.resolve());
      job.stop();
      await job.whenDone();
      const at = Number(m.kv(WORDS_KEY) ?? 0);
      m.texts().forEach((t, i) => m.ids[i]! <= at && expect(t, `${after}`).toEqual(WANT[i]));
      await run(m.ctx);
      expect(m.texts(), `${after}`).toEqual(WANT);
      close(m);
    }
  });

  it('a stop while the source of a message is unpacked, with the database closed right after', async () => {
    const m = oldMail([ROWS[3]!]);
    const warn = vi.spyOn(m.ctx.log, 'warn');
    const getRawZ = m.ctx.messages.getRawZ.bind(m.ctx.messages);
    const job = new WordsRepair(m.ctx);
    let at: string | undefined;
    vi.spyOn(m.ctx.messages, 'getRawZ').mockImplementation((id) => {
      queueMicrotask(() => {
        job.stop();
        at = m.kv(WORDS_KEY);
        close(m);
      });
      return getRawZ(id);
    });
    job.start();
    await job.whenDone();
    expect(at).toBe('0');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a message that stops the engine is left out at the next start; one that only fails does not hold up the others', async () => {
    const m = oldMail();
    const getBody = m.ctx.messages.getBody.bind(m.ctx.messages);
    const spy = vi.spyOn(m.ctx.messages, 'getBody').mockImplementation((id) => {
      if (id === m.ids[0]) throw new Error('odd mail');
      return getBody(id);
    });
    await run(m.ctx);
    expect(m.written()).toEqual([m.ids[2], m.ids[3]]);
    expect(m.kv(WORDS_DONE)).toBe('1');
    spy.mockRestore();
    close(m);

    const n = oldMail();
    n.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(WORDS_KEY, String(n.ids[2])); // as after a crash in it
    await run(n.ctx);
    expect(n.written()).toEqual([n.ids[3]]);
    close(n);
  });

  it('a full disk at any write: no half message, and it goes on by itself, or at the next start', async () => {
    for (let n = 1; n <= 9; n++) {
      for (const restart of [false, true]) {
        const m = oldMail();
        const name = `${n} ${restart}`;
        const warn = vi.spyOn(m.ctx.log, 'warn');
        const disk = fullDiskFrom(m.db, n);
        const job = new WordsRepair(m.ctx, undefined, 20);
        job.start();
        await waitFor('it waits', () => warn.mock.calls.length >= 2);
        expect(m.kv(WORDS_DONE), name).toBeUndefined();
        m.texts().forEach((t) => expect(t!.same, name).toBe(true));
        if (restart) job.stop();
        disk.room();
        await job.whenDone();
        if (restart) await run(m.ctx);
        const missed = m.texts().filter((t, i) => t!.words !== WANT[i]!.words).length;
        // (After a restart: not even the position could be put back.)
        expect(missed, name).toBeLessThanOrEqual(restart ? 1 : 0);
        expect(m.kv(WORDS_DONE), name).toBe('1');
        close(m);
      }
    }
  });

  it('mail that is deleted, removed from the disk or moved while the job reads it', async () => {
    for (const what of ['delete', 'evict', 'move'] as const) {
      const m = oldMail([ROWS[3]!, ROWS[0]!]);
      const id = m.ids[0]!;
      const getRawZ = m.ctx.messages.getRawZ.bind(m.ctx.messages);
      vi.spyOn(m.ctx.messages, 'getRawZ').mockImplementation((x) => {
        const z = getRawZ(x);
        if (what === 'delete') m.db.prepare('DELETE FROM message WHERE id = ?').run(id);
        else if (what === 'evict') m.ctx.messages.evictBodies([id]);
        else m.ctx.messages.relocate(id, 1, 900);
        return z;
      });
      await run(m.ctx);
      expect(m.texts()[1], what).toEqual(WANT[0]);
      expect(m.texts()[0], what).toEqual(what === 'move' ? WANT[3] : null);
      if (what === 'evict') expect(m.db.prepare('SELECT body_text FROM message_fts WHERE rowid = ?').pluck().get(id)).toBe('');
      expect(m.kv(WORDS_DONE)).toBe('1');
      close(m);
    }
  });

  it('waits while there is something better to do, and stops at once then', async () => {
    const m = oldMail();
    let busy = true;
    const job = new WordsRepair(m.ctx, () => busy);
    job.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(m.kv(WORDS_KEY)).toBeUndefined();
    job.stop();
    await job.whenDone();
    busy = false;
    await run(m.ctx, () => busy);
    expect(m.texts()).toEqual(WANT);
    close(m);
  });
});

describe('with the engine', () => {
  let server: FakeImapServer | null = null;
  let h: Harness | null = null;
  afterEach(async () => {
    await h?.cleanup();
    await server?.close().catch(() => undefined);
    h = server = null;
  });
  const mail = (subject: string, type: string, body: string) => ({
    raw: `From: Shop <shop@example.com>\r\nTo: me@example.com\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@x>\r\nDate: Mon, 21 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: ${type}\r\n\r\n${body}\r\n`,
  });
  const HTML = 'text/html; charset=utf-8';

  it('finds nothing to do in mail that this version stored', async () => {
    const both = (text: string, html: string) =>
      mail('both', 'multipart/alternative; boundary="b"', `--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n--b\r\nContent-Type: ${HTML}\r\n\r\n${html}\r\n--b--`);
    server = await startFakeImap({
      inbox: [
        rawMessage({ subject: 'plain', text: 'Hello &eacute; zero\u200bwidth' }),
        mail('table', HTML, '<table><tr><td>store opens</td><td>nine <b>d</b>aily</td></tr></table>'),
        both('opensnine daily and some more words here', '<td>opens</td><td>nine</td>'),
        both(`${'x'.repeat(102_399)}\u{1F600}\u{1F600}`, '<p>other</p>'), // cut in the middle of a character
        mail('deep', HTML, `<p>First line</p>${'<div>'.repeat(3000)}bottom`),
        mail('markup', 'text/plain', '<html><body><h1>Receipt</h1><p>for you</p></body></html>'),
        mail('empty', HTML, ''),
      ].map((m) => (typeof m === 'string' ? { raw: m } : m)),
    });
    h = await createHarness(server, { parseWorkerFile: REAL_PARSE_WORKER });
    const acc = await h.addAccount();
    await waitForInboxCursors(h, [acc.id]);
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    for (const m of h.inboxMessages(acc.id)) await h.engine.handle('messages.get', { messageId: m.id });
    const draft = (await h.engine.handle('compose.prepare', { mode: 'new', accountId: acc.id })) as ComposeDraft;
    await h.engine.handle('compose.saveDraft', {
      draftId: draft.draftId, accountId: acc.id, to: [], cc: [], bcc: [], subject: 'A draft', html: '<div>one</div><div><b>t</b>wo</div>',
      attachmentTokens: [],
    });
    const { ctx } = h.engine;
    const count = ctx.db.prepare('SELECT count(*) FROM body').pluck().get() as number;
    expect(count).toBe(8);
    const writes = vi.spyOn(ctx.messages, 'rewriteIndexedText');
    ctx.db.prepare('DELETE FROM kv WHERE k IN (?, ?)').run(WORDS_KEY, WORDS_DONE);
    await run(ctx);
    expect(writes.mock.calls).toEqual([]);
    expect(ctx.db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(WORDS_DONE)).toBe('1');
  });

  it('starts by itself, but not on battery', async () => {
    server = await startFakeImap({ inbox: [mail('table', HTML, '<p><b>W</b>ord</p>')] });
    h = await createHarness(server, { wordsRepairDelayMs: 300 });
    h.engine.start();
    await h.engine.handle('system.powerChanged', { onBattery: true });
    const { db } = h.engine.ctx;
    const done = () => db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(WORDS_DONE);
    await new Promise((r) => setTimeout(r, 4000)); // (longer than the wait after a request)
    expect(done()).toBeUndefined();
    await h.engine.handle('system.powerChanged', { onBattery: false });
    await waitFor('done', () => done() === '1', 12_000);
  }, 30_000);
});
