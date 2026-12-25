// The one-time repair of the search words and snippets of mail that was downloaded by 0.9.1 or before.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../src/engine/db/connection';
import { LATEST_VERSION } from '../../src/engine/db/migrations';
import { WORDS_DONE, WORDS_KEY, WordsRepair } from '../../src/engine/messages/wordsRepair';
import type { ComposeDraft } from '../../src/shared/ipc';
import { createHarness, REAL_PARSE_WORKER, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { fullDiskFrom } from '../fakes/fullDisk';
import { ftsText as oldFtsText, makeSnippet as oldMakeSnippet } from '../fixtures/v091/bodyUtils';
import { header, makeAccount, makeCtx } from '../helpers';

const ROWS: { text: string | null; html: string | null; raw?: string; old?: string; words: string; snippet: string }[] = [
  { text: null, html: '<p><b>W</b>ord of <i>H</i>ello</p>', words: 'Word of Hello', snippet: 'Word of Hello' },
  { text: 'Only text', html: null, words: 'Only text', snippet: 'Only text' },
  { text: 'store opensnine daily and more', html: '<td>store opens</td><td>nine daily</td>', raw: 'Content-Type: text/plain\r\n\r\nx', words: 'store opensnine daily and more\nopens nine', snippet: 'store opensnine daily and more' },
  // The text was made by the parser (0.6), and 0.7 made the preview from the HTML: it stays one of the HTML.
  { text: 'BIG NEWS\n\nToday only here', html: '<h1>Big news</h1><p>T<b>o</b>day only here</p>', old: oldMakeSnippet(null, '<h1>Big news</h1><p>T<b>o</b>day only here</p>'), words: 'BIG NEWS\n\nToday only here', snippet: 'Big news Today only here' },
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
        snippet: r.old ?? oldMakeSnippet(r.text, r.html),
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

  it('mail that is deleted, removed from the disk or moved while the job waits', async () => {
    for (const what of ['delete', 'evict', 'move'] as const) {
      const m = oldMail([ROWS[3]!, ROWS[0]!]);
      const id = m.ids[0]!;
      const idsWithBody = m.ctx.messages.idsWithBody.bind(m.ctx.messages);
      vi.spyOn(m.ctx.messages, 'idsWithBody').mockImplementation((at, n) => {
        const ids = idsWithBody(at, n);
        if (at > 0) return ids;
        if (what === 'delete') m.db.prepare('DELETE FROM message WHERE id = ?').run(id);
        else if (what === 'evict') m.ctx.messages.evictBodies([id]);
        else m.ctx.messages.relocate(id, 1, 900);
        return ids;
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

describe('nothing that was right gets lost', () => {
  const HEAD = 'From: a@x.com\r\n';
  const ORDER = 'YOUR ORDER IS ON THE WAY TO YOUR HOME ADDRESS\n\nTracking code KX4471 at https://track.example.com/zebra';
  const ORDER_HTML = '<h1>Your order is on the way to your home address</h1><p>T<b>r</b>ack <a href="x">here</a></p>';
  const SECRET = 'the secret word is Rhinoceros';
  it.each([
    ['capitals', ORDER, ORDER_HTML, `${HEAD}Content-Type: text/plain\r\n\r\n${ORDER}`, 'kx4471 zebra'],
    ['a text part without a type', SECRET, '<p>S<b>e</b>e the web page, it is much longer than the text</p>', `${HEAD}Content-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\n\r\n${SECRET}\r\n--b--`, 'rhinoceros'],
    ['a space before the colon', SECRET, '<p>S<b>e</b>e it</p>', `${HEAD}Content-Type : text/plain\r\n\r\n${SECRET}`, 'rhinoceros'],
    ['no source', ORDER, ORDER_HTML, undefined, 'kx4471 zebra'],
  ])('a real text part keeps its words and its preview: %s', async (_name, text, html, raw, words) => {
    const m = oldMail([{ text, html, raw, words: '', snippet: '' }]);
    const before = m.texts()[0]!;
    await run(m.ctx);
    const after = m.texts()[0]!;
    expect(after.snippet).toBe(before.snippet);
    for (const w of words.split(' ')) expect(after.words.toLowerCase()).toContain(w);
    close(m);
  });

  it('random mail from 0.9.1: every word of the index stays, or is a piece of a new one; a preview only loses spaces', async () => {
    let seed = 20261225;
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (n: number) => Math.floor(next() * n);
    const pick = <T>(l: readonly T[]): T => l[int(l.length)]!;
    const VOCAB = 'Order caf\u00e9 STORE opens nine daily stra\u00dfe \u00c5land news letter price 12,90 KX4471 zebra e\u0301te\u0301 \u4f60\u597d\u4e16\u754c \u0432\u0441\u0435\u043c AT&T it\u2019s naïve'.split(' ');
    const sentence = (n: number) => Array.from({ length: 1 + int(n) }, () => (next() < 0.5 ? pick(VOCAB) : `w${int(5000)}`));
    const rows = Array.from({ length: 400 }, () => {
      const words = sentence(60);
      const cut = (w: string) => (next() < 0.2 && w.length > 2 ? `${w.slice(0, 1)}<${'b'}>${w.slice(1, 2)}</b>${w.slice(2)}` : w);
      const html = `<h1>${words.slice(0, 3).map(cut).join(' ')}</h1><table><tr>${words.slice(3).map((w) => `<td>${cut(w)}</td>`).join(pick(['', ' ', '</tr><tr>']))}</tr></table>`;
      const text = pick([
        () => null,
        () => words.join(' '),
        () => words.join(pick(['', ' ', '\n'])),
        () => words.join(' ').toUpperCase(),
        () => `${words.slice(0, 5).join(' ').toUpperCase()}\n${sentence(80).join(' ')}`,
        () => sentence(100).join(' '),
        () => sentence(4).join('\u00adx'),
        () => sentence(20).join('&nbsp;'),
      ])();
      const old = next() < 0.3 ? oldMakeSnippet(null, html) : undefined; // (0.7 and 0.8 could make it from the HTML)
      return { text, html, old, words: '', snippet: '' };
    });
    // Much text in both parts, about as long: without the spaces inside words the text part is the longer one now.
    const many = (name: string) => Array.from({ length: 4000 }, (_, i) => `${name}${i}`);
    const html = `<p>${many('only').map((w) => `${w.slice(0, 1)}<b>${w.slice(1, 2)}</b>${w.slice(2)}`).join(' ')}</p>`;
    rows.push({ text: `${many('text').join(' ')} ${'x '.repeat(3000)}`, html, old: undefined, words: '', snippet: '' });
    const m = oldMail(rows);
    m.db.exec("CREATE VIRTUAL TABLE temp.vocab USING fts5vocab('main', 'message_fts', 'instance')");
    const terms = () => {
      const by = new Map<number, Set<string>>(m.ids.map((id) => [id, new Set()]));
      for (const r of m.db.prepare("SELECT DISTINCT doc, term FROM temp.vocab WHERE col = 'body_text'").all() as { doc: number; term: string }[]) by.get(r.doc)!.add(r.term);
      return by;
    };
    const [oldTerms, oldTexts] = [terms(), m.texts()];
    await run(m.ctx);
    const [newTerms, newTexts] = [terms(), m.texts()];
    let pieces = 0;
    for (const [i, id] of m.ids.entries()) {
      const was = oldTerms.get(id)!;
      const now = [...newTerms.get(id)!];
      for (const t of was) {
        if (newTerms.get(id)!.has(t)) continue;
        pieces++;
        expect(now.some((j) => j.length > t.length && j.includes(t)), `${t} of ${JSON.stringify(rows[i]).slice(0, 600)}`).toBe(true);
      }
      const letters = (s: string) => s.replace(/\s+/g, '');
      const [a, b] = [letters(oldTexts[i]!.snippet), letters(newTexts[i]!.snippet)];
      expect(oldTexts[i]!.snippet.length >= 199 ? b.startsWith(a) : b === a, JSON.stringify([rows[i], oldTexts[i], newTexts[i]]).slice(0, 900)).toBe(true);
    }
    expect(pieces).toBeGreaterThan(200);
    close(m);
  }, 60_000);

  it.each(['SQLITE_CORRUPT_VTAB', 'SQLITE_IOERR_READ', 'none'])('a message that can not be read is left out after some tries (%s)', async (code) => {
    const m = oldMail();
    const getBody = m.ctx.messages.getBody.bind(m.ctx.messages);
    let tries = 0;
    vi.spyOn(m.ctx.messages, 'getBody').mockImplementation((id) => {
      if (id !== m.ids[2]) return getBody(id);
      tries++;
      throw Object.assign(new Error('bad row'), code === 'none' ? {} : { code });
    });
    const job = new WordsRepair(m.ctx, undefined, 5);
    job.start();
    await waitFor('the others', () => m.kv(WORDS_DONE) === '1', 3000);
    expect(tries).toBe(3);
    expect(m.written()).toEqual([m.ids[0], m.ids[3]]);
    // The app is closed between two tries, each time: the next start goes on after it.
    m.db.prepare('DELETE FROM kv WHERE k IN (?, ?)').run(WORDS_KEY, WORDS_DONE);
    tries = 0;
    for (let i = 0; i < 6 && m.kv(WORDS_DONE) !== '1'; i++) {
      const again = new WordsRepair(m.ctx, undefined, 5);
      const seen = tries;
      again.start();
      await waitFor('a try', () => tries > seen || m.kv(WORDS_DONE) === '1');
      again.stop();
      await again.whenDone();
    }
    expect(m.kv(WORDS_DONE)).toBe('1');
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

  it('drafts, the outbox and scheduled mail: only the words and the preview of the draft in the list can change', async () => {
    server = await startFakeImap({ inbox: [] });
    h = await createHarness(server);
    const acc = await h.addAccount();
    await waitForInboxCursors(h, [acc.id]);
    const { ctx } = h.engine;
    const save = async (subject: string) => {
      const d = (await h!.engine.handle('compose.prepare', { mode: 'new', accountId: acc.id })) as ComposeDraft;
      const req = { draftId: d.draftId, accountId: acc.id, to: [{ name: 'Ann', address: 'ann@example.com' }], cc: [], bcc: [], subject, html: '<div><b>W</b>ord</div>', attachmentTokens: [] };
      await h!.engine.handle('compose.saveDraft', req);
      return req;
    };
    await save('a draft');
    const later = await save('later');
    await h.engine.handle('scheduled.create', { draftId: later.draftId, sendAt: Date.now() + 3_600_000, draft: later });
    const held = await save('waits');
    h.settings.undoSendDelayMs = 3_600_000;
    await h.engine.handle('compose.send', held);
    const { db } = ctx;
    await h.engine.actions.drain();
    // As 0.9.1 stored them.
    const ids = db.prepare('SELECT message_pk FROM body').pluck().all() as number[];
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) ctx.messages.rewriteIndexedText(id, 'W ord', 'W ord');
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'message_fts%' AND name NOT LIKE 'sqlite_%' AND name <> 'kv'").pluck().all() as string[]).sort();
    const all = () => tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all().map((r) => (t === 'message' ? { ...(r as object), snippet: '' } : r))]);
    const before = all();
    for (const t of ['draft_state', 'outbox', 'scheduled_send', 'body']) expect((before.find((x) => x[0] === t)![1] as unknown[]).length, t).toBeGreaterThan(0);
    await run(ctx);
    expect(all()).toEqual(before);
    for (const id of ids) expect(ctx.messages.indexedText(id)).toMatchObject({ snippet: 'Word', words: 'Word' });
  });

  it('after a time with an older version, all mail is looked at again; else not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ld-words-'));
    try {
      server = await startFakeImap({ inbox: [mail('table', HTML, '<p><b>W</b>ord</p>')] });
      const boot = async () => {
        h = await createHarness(server!, { dbFile: join(dir, 'mail.db'), dataDir: dir, wordsRepairDelayMs: 0 });
        h.engine.start();
      };
      const kv = (k: string) => h!.engine.ctx.db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(k) as string | undefined;
      const set = (k: string, v: string) => {
        const db = openDatabase(join(dir, 'mail.db'));
        db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(k, v);
        db.close();
      };
      await boot();
      const acc = await h!.addAccount();
      await waitForInboxCursors(h!, [acc.id]);
      const { id } = h!.inboxMessages(acc.id)[0]!;
      await h!.engine.handle('messages.get', { messageId: id });
      await waitFor('done', () => kv(WORDS_DONE) === '1', 15_000);
      // Our own stop, and our own crash: nothing to do.
      const spy = vi.spyOn(WordsRepair.prototype as unknown as { one: () => unknown }, 'one');
      const quiet = async () => {
        await new Promise((r) => setTimeout(r, 300));
        expect(kv(WORDS_DONE)).toBe('1');
        expect(spy).not.toHaveBeenCalled();
      };
      await h!.engine.shutdown();
      await boot();
      await quiet();
      await h!.engine.shutdown();
      set('hk.clean_exit', '0');
      set('hk.own_exit', 'open');
      await boot();
      await quiet();
      // 0.9.1 writes 0 at its start and 1 at its end. It downloads the body of mail that was in the list before.
      for (const end of ['1', '0']) {
        h!.engine.ctx.messages.rewriteIndexedText(id, 'W ord', 'W ord');
        await h!.engine.shutdown();
        set('hk.clean_exit', end);
        await boot();
        await waitFor(`repaired after ${end}`, () => h!.engine.ctx.messages.indexedText(id)!.words === 'Word' && kv(WORDS_DONE) === '1', 15_000);
      }
    } finally {
      await h?.cleanup();
      h = null;
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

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
