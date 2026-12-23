// What must not go wrong with clean-ups, choices and "Select all" (review of 0.8): copies on Gmail, a wrong clock,
// late mail, accounts that come and go, "keep only the newest". Made-up mailboxes without a server.
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ApplyActionRes,
  CleanupLogRes,
  CleanupPreview,
  CleanupUndoRes,
  JobProgress,
  MessageAction,
  SelectionSnapshot,
  SendersListRes,
  UndoRes,
} from '../../src/shared/ipc';
import { makeAccount } from '../helpers';
import { mulberry32, offlineMailbox, type OfflineMailbox } from '../fakes/offlineMailbox';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 23, 12, 0).getTime();
const NEWS = 'news@shop.example';
let t = NOW;
let box: OfflineMailbox;
afterEach(async () => {
  await box.close();
  t = NOW;
});
const fresh = (gmail = false) => {
  box = offlineMailbox({ now: () => t });
  box.addAccount('a', { gmail });
  return box;
};
const news = (subject: string, o: object = {}) => ({
  subject,
  messageId: `<${subject.replace(/\W/g, '')}@x>`,
  from: { name: 'News', address: NEWS },
  dateMs: t - DAY,
  internalMs: t - DAY,
  ...o,
});
const flagged = { seen: false, flagged: true, answered: false, draft: false, deleted: false, keywords: [] };
const inbox = (n: string, o: object = {}) => box.add('a', 'INBOX', news(n, o));
const where = (id: number) =>
  box.db.prepare('SELECT f.path FROM message m JOIN folder f ON f.id = m.folder_id WHERE m.id = ? AND m.flag_deleted = 0').pluck().get(id);
const subjects = (path: string) =>
  box.db.prepare('SELECT subject FROM message WHERE folder_id = ? AND flag_deleted = 0 ORDER BY subject').pluck().all(box.folder('a', path)) as string[];
const preview = (o: object = {}) => box.call<CleanupPreview>('cleanup.preview', { addresses: [NEWS], ...o });
const run = (o: object = {}) => box.job('cleanup.run', { addresses: [NEWS], includeProtected: false, ...o });
const history = async () => (await box.call<CleanupLogRes>('cleanupLog.list', {})).items;
const choose = (choice: object) => box.call('senderChoice.set', { addresses: [NEWS], choice });
const pass = () => box.engine.senders.choices.passAll();
const synced = (role: 'inbox' | 'sent' = 'inbox', added: number[] = []) =>
  box.engine.senders.afterSync(box.engine.ctx.folders.rowByRole('a', role)!, { added });
const act = (id: number, action: MessageAction) => box.call<ApplyActionRes>('messages.apply', { messageIds: [id], action });
const mark = (id: number, column: 'pinned_at' | 'snoozed_until') => box.db.prepare(`UPDATE message SET ${column} = ? WHERE id = ?`).run(t + DAY, id);
/** Run `fn` once, as soon as `when` is true, between two parts of a job. */
function once(when: () => boolean, fn: () => void): () => void {
  const timer = setInterval(() => {
    if (!when()) return;
    clearInterval(timer);
    fn();
  }, 0);
  return () => clearInterval(timer);
}

describe('"Select all" on Gmail, where one message is in several folders', () => {
  const create = (o: object) => box.call<SelectionSnapshot>('selection.create', { unreadOnly: false, grouped: false, ...o });
  const apply = (s: SelectionSnapshot, o: object = {}): Promise<JobProgress> =>
    box.job('selection.apply', { selectionId: s.selectionId, action: { type: 'delete' }, excludeIds: [], ...o });

  it.each([false, true])('an unticked message does not leave through its row in another folder (conversations: %s)', async (grouped) => {
    fresh(true);
    const rowsOf = (n: string) => ['INBOX', 'Projects', 'All Mail'].map((p) => box.add('a', p, news(n, { flags: flagged })));
    const keep = rowsOf('Keep');
    const go = rowsOf('Go');
    // Conversations: the rows of one mail are not always known as one conversation.
    box.db.prepare('UPDATE message SET thread_id = NULL WHERE id = ?').run(keep[1]);
    const s = await create({ scope: { kind: 'unifiedFlagged' }, grouped });
    await apply(s, { excludeIds: [keep[1]] });
    expect(keep.map(where)).toEqual(['INBOX', 'Projects', 'All Mail']);
    expect(go.map(where)).toEqual(['Trash', undefined, undefined]);
  });

  it('unticked in a search that showed the row of another folder', async () => {
    fresh(true);
    const at = inbox('invoice one');
    const label = box.add('a', 'All Mail', news('invoice one'));
    inbox('invoice two');
    const s = await create({ search: { query: 'invoice' } });
    await apply(s, { excludeIds: [label] });
    expect(where(at)).toBe('INBOX');
    expect(subjects('Trash')).toEqual(['invoice two']);
  });

  it('a row that is not known any more stops the job', async () => {
    fresh();
    inbox('One');
    const s = await create({ scope: { kind: 'unifiedInbox' } });
    expect(await apply(s, { excludeIds: [4242] })).toMatchObject({ done: 0, error: { code: 'INVALID_INPUT' } });
    expect(subjects('INBOX')).toEqual(['One']);
  });

  it('flagged, pinned or snoozed in any folder: counted, and kept when asked', async () => {
    fresh(true);
    for (const [n, kind] of [['Flag', 'flag'], ['Pin', 'pinned_at'], ['Snooze', 'snoozed_until']] as const) {
      inbox(n);
      const copy = box.add('a', 'Projects', news(n, kind === 'flag' ? { flags: flagged } : {}));
      if (kind !== 'flag') mark(copy, kind);
    }
    inbox('Plain');
    const s = await create({ scope: { kind: 'folder', folderId: box.folder('a', 'INBOX') } });
    expect(s).toMatchObject({ messages: 4, flaggedPinned: 3 });
    expect(await apply(s, { keepFlaggedPinned: true })).toMatchObject({ done: 1, total: 1 });
    expect(subjects('Trash')).toEqual(['Plain']);
  });
});

describe('two different mails with the same Message-ID on Gmail', () => {
  const twins = () => {
    fresh(true);
    const list = inbox('Direct', { messageId: '<same@x>', size: 900 });
    const direct = box.add('a', 'All Mail', news('Over the list', { messageId: '<same@x>', size: 1200 }));
    return [list, direct] as const;
  };
  it('are two in the count, the list and the clean-up', async () => {
    const ids = twins();
    expect((await preview()).total).toBe(2);
    const page = await box.call<SendersListRes>('senders.list', { period: '90', sort: 'mail', chip: 'all' });
    expect(page.items).toMatchObject([{ mail: 2, toClean: 2 }]);
    expect(await run()).toMatchObject({ done: 2, undoCount: 2 });
    expect(ids.map(where)).toEqual(['Trash', 'Trash']);
  });
  it('a mark keeps its own mail only; deleting one does not hide the other', async () => {
    const [a, b] = twins();
    mark(b, 'pinned_at');
    expect(await run()).toMatchObject({ done: 1 });
    expect([where(a), where(b)]).toEqual(['Trash', 'All Mail']);
  });
});

describe('the Senders page, the dialog and the job show the same number', () => {
  it.each(['30', '90', 'all'] as const)('for the period %s', async (period) => {
    fresh();
    for (const d of [1, 29, 31, 89, 91, 300]) inbox(`d${d}`, { dateMs: t - d * DAY, internalMs: t - d * DAY });
    inbox('marked', { flags: flagged });
    const row = (await box.call<SendersListRes>('senders.list', { period, sort: 'mail', chip: 'all' })).items[0]!;
    const p = await preview({ period });
    expect(row.toClean).toBe(6); // any date
    expect(row.toCleanInPeriod).toBe({ 30: 2, 90: 4, all: 6 }[period]);
    expect(p.total).toBe(row.toCleanInPeriod);
    expect(await run({ period, asOf: p.asOf })).toMatchObject({ done: row.toCleanInPeriod });
  });

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))('random mailbox %i', async (seed) => {
    const rnd = mulberry32(seed * 17);
    fresh(rnd() < 0.6);
    for (let i = 0; i < 40; i++) {
      const d = rnd() * 120;
      const h = news(`m${i}`, { dateMs: t - d * DAY, internalMs: t - d * DAY, size: 100 + i, ...(i % 5 === 4 ? { messageId: '<same@x>' } : {}) });
      for (const p of ['INBOX', 'Projects', 'Sent', 'Trash', 'Junk', 'Shopping']) {
        if (rnd() > 0.3) continue;
        const id = box.add('a', p, { ...h, flags: { ...flagged, flagged: rnd() < 0.1 } });
        if (rnd() < 0.05) mark(id, 'pinned_at');
        if (rnd() < 0.05) mark(id, 'snoozed_until');
      }
    }
    for (const period of ['30', '90', 'all'] as const) {
      const row = (await box.call<SendersListRes>('senders.list', { period, sort: 'mail', chip: 'all' })).items.find((i) => i.address === NEWS);
      const p = await preview({ period });
      if (row) expect([period, row.toCleanInPeriod]).toEqual([period, p.total]);
      expect(await run({ period, asOf: p.asOf })).toMatchObject({ done: p.total, failed: 0 });
      expect((await preview({ period })).total).toBe(0);
    }
  });

  it('also when the dialog was open while a mail left the period', async () => {
    fresh();
    inbox('edge', { dateMs: t - 30 * DAY + HOUR, internalMs: t - 30 * DAY + HOUR });
    const p = await preview({ period: '30' });
    expect(p.total).toBe(1);
    t += 3 * HOUR;
    expect(await run({ period: '30', asOf: p.asOf })).toMatchObject({ done: 1 });
  });
});

describe('mail that comes after the preview', () => {
  it('stays, also with a date line of years ago, or as a second mail with a known Message-ID', async () => {
    fresh();
    const old = inbox('Shown');
    const p = await preview();
    t += 1000;
    const late = inbox('Wrong date', { dateMs: t - 900 * DAY, internalMs: t });
    const twin = inbox('Over the list', { messageId: '<Shown@x>', dateMs: t - 2000, internalMs: t });
    expect(await run({ asOf: p.asOf })).toMatchObject({ done: 1 });
    expect([old, late, twin].map(where)).toEqual(['Trash', 'INBOX', 'INBOX']);
  });
});

describe('a clock that is wrong', () => {
  it('weeks ahead: no mail gets "old", the History stays', async () => {
    fresh();
    inbox('Cleaned');
    await run();
    const young = inbox('Young', { internalMs: t - DAY });
    await choose({ mode: 'age', days: 30 });
    t += 60 * DAY;
    await box.engine.senders.tick();
    expect(where(young)).toBe('INBOX');
    expect(await history()).toHaveLength(1);
    // A server says that it is true.
    inbox('New', { dateMs: t, internalMs: t });
    await box.engine.senders.tick();
    expect(where(young)).toBe('Trash');
    box.engine.senders.log.prune();
    expect((await history()).map((e) => e.kind)).toEqual(['auto']);
  });

  it('years behind when the entry was written: it does not go when the clock is right again', async () => {
    fresh();
    inbox('One');
    await run();
    t = new Date(2001, 0, 1).getTime();
    inbox('Two');
    await run();
    t = NOW + HOUR;
    box.engine.senders.log.prune();
    expect(await history()).toHaveLength(2);
  });

  it('set back after a choice was made: mail that was here before is not "new", later mail is', async () => {
    fresh();
    t = NOW + 20 * DAY;
    const before = inbox('Before', { internalMs: NOW });
    await synced();
    t = NOW;
    await choose({ mode: 'trash' });
    await pass();
    expect(where(before)).toBe('INBOX');
    t += HOUR;
    const after = inbox('After', { internalMs: t });
    await synced('inbox', [after]);
    expect(where(after)).toBe('Trash');
  });

  it('ahead when the choice was made: it works again when the clock is right', async () => {
    fresh();
    inbox('Some day');
    await synced();
    t = NOW + 30 * DAY;
    await choose({ mode: 'trash' });
    t = NOW + 2 * DAY;
    const after = inbox('After', { internalMs: t });
    await synced('inbox', [after]);
    expect(where(after)).toBe('Trash');
  });

  it('set back while a dialog is open: mail that comes in then is still late', async () => {
    fresh();
    inbox('Shown');
    const p = await preview();
    t -= HOUR;
    const late = inbox('Late');
    expect(await run({ asOf: p.asOf })).toMatchObject({ done: 1 });
    expect(where(late)).toBe('INBOX');
  });
});

describe('what the user puts into the Inbox stays there', () => {
  const newest = async () => {
    await choose({ mode: 'newest' });
    inbox('Newest', { dateMs: t, internalMs: t });
    await pass();
  };

  it('from any folder, and "Not spam"', async () => {
    fresh();
    const filed = box.add('a', 'Archive', news('Filed'));
    const own = box.add('a', 'Projects', news('Own'));
    const spam = box.add('a', 'Junk', news('Spam'));
    const plain = inbox('Plain');
    for (const id of [filed, own]) await act(id, { type: 'move', destFolderId: box.folder('a', 'INBOX') });
    await act(spam, { type: 'notSpam' });
    // The moves have reached the server.
    box.db.exec('DELETE FROM pending_op; UPDATE message SET uid = id + 5000 WHERE uid < 0');
    await newest();
    expect([filed, own, spam, plain].map(where)).toEqual(['INBOX', 'INBOX', 'INBOX', 'Trash']);
  });

  it('also on another device, when the mail was known here or still is in Trash or Spam', async () => {
    fresh();
    const known = box.add('a', 'Projects', news('Known'));
    box.add('a', 'Trash', news('Deleted'));
    box.add('a', 'Junk', news('Spam'));
    t += HOUR;
    box.engine.ctx.messages.deleteById(known);
    box.db.prepare("UPDATE folder SET uidnext = 1 WHERE path = 'INBOX'").run();
    const back = ['Known', 'Deleted', 'Spam'].map((n) => inbox(n, { dateMs: NOW - DAY, internalMs: NOW - DAY }));
    const arrived = inbox('Arrived');
    await newest();
    expect([...back, arrived].map(where)).toEqual(['INBOX', 'INBOX', 'INBOX', 'Trash']);
  });

  it('older mail that is only downloaded now does not count as moved by hand', async () => {
    fresh();
    box.add('a', 'Archive', news('Both'));
    t += HOUR;
    const both = inbox('Both', { dateMs: NOW - DAY, internalMs: NOW - DAY });
    await newest();
    expect(where(both)).toBe('Trash');
  });

  it('after the account was removed and added again', async () => {
    fresh();
    const id = inbox('Back');
    await act(id, { type: 'delete' });
    await act(id, { type: 'move', destFolderId: box.folder('a', 'INBOX') });
    box.db.prepare("DELETE FROM account WHERE id = 'a'").run();
    expect(box.db.prepare('SELECT COUNT(*) FROM message').pluck().get()).toBe(0);
    box.addAccount('b');
    box.db.prepare("UPDATE account SET email = 'Me@A.example' WHERE id = 'b'").run();
    const again = box.add('b', 'INBOX', news('Back'));
    const other = box.add('b', 'INBOX', news('Other'));
    await choose({ mode: 'newest' });
    box.add('b', 'INBOX', news('Newest', { dateMs: t, internalMs: t }));
    await pass();
    expect([again, other].map(where)).toEqual(['INBOX', 'Trash']);
  });

  it('for good, not only for 400 days', async () => {
    fresh();
    const id = inbox('Back');
    await act(id, { type: 'delete' });
    await act(id, { type: 'move', destFolderId: box.folder('a', 'INBOX') });
    t += 500 * DAY;
    inbox('New', { dateMs: t, internalMs: t });
    box.engine.senders.mail.prune();
    await choose({ mode: 'newest' });
    await pass();
    expect(where(id)).toBe('INBOX');
  });
});

describe('a new account and an old choice', () => {
  it('waits until Sent was read, then leaves the people alone the user writes to', async () => {
    fresh();
    const sent = box.engine.ctx.folders.rowByRole('a', 'sent')!.id;
    box.db.prepare('UPDATE folder SET uidvalidity = NULL, uidnext = NULL WHERE id = ?').run(sent);
    await box.call('senderChoice.set', { addresses: [NEWS, 'ana@x.example'], choice: { mode: 'age', days: 7 } });
    const old = { dateMs: t - 20 * DAY, internalMs: t - 20 * DAY };
    const ana = box.add('a', 'INBOX', { from: { name: 'Ana', address: 'ana@x.example' }, ...old });
    const letter = inbox('Old', old);
    inbox('New');
    await synced();
    await pass();
    expect([ana, letter].map(where)).toEqual(['INBOX', 'INBOX']);
    box.engine.ctx.contacts.recordSent('a', [{ address: 'ana@x.example' }], null);
    box.db.prepare('UPDATE folder SET uidvalidity = 7, uidnext = 9 WHERE id = ?').run(sent);
    await synced('sent');
    expect([ana, letter].map(where)).toEqual(['INBOX', 'Trash']);
  });
});

describe('"Keep only the newest" is checked again when the mail moves', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => inbox(`m${i}`, { dateMs: t - DAY - i * 1000, internalMs: t - DAY - i * 1000 }));

  it('a clean-up: the newest was deleted during the job, so another one stays', async () => {
    fresh();
    const ids = many(1300);
    const off = once(
      () => subjects('Trash').length > 0,
      () => box.engine.ctx.messages.deleteById(ids[0]!),
    );
    const end = await run({ keepNewest: true });
    off();
    expect(subjects('INBOX')).toHaveLength(1);
    expect(end.done).toBe(1298);
  });

  it('a choice: the same', async () => {
    fresh();
    const ids = many(1300);
    await choose({ mode: 'newest' });
    const off = once(
      () => subjects('Trash').length > 0,
      () => void act(ids[0]!, { type: 'archive' }),
    );
    await pass();
    off();
    expect(subjects('Archive')).toEqual(['m0']);
    expect(subjects('INBOX')).toHaveLength(1);
  });
});

describe('the History while a job still runs', () => {
  it('an entry is not removed as old, as one too many, or because all its moves were refused so far', async () => {
    fresh();
    const { log } = box.engine.senders;
    const id = log.open({ kind: 'clean', address: NEWS, name: null });
    const done = log.keep(id);
    const one = inbox('One');
    const move = async () => {
      const trash = box.folder('a', 'Trash');
      return (await box.engine.actions.applyPart([one], { type: 'move', destFolderId: trash }, { by: 'app', logId: id, inTx: (m) => log.add(id, m) })).moved;
    };
    const [m] = await move();
    log.refused([{ accountId: 'a', key: m!.key, date: m!.dateMs, size: m!.size, logId: id }]);
    t += 40 * DAY;
    inbox('New', { dateMs: t, internalMs: t });
    log.prune();
    await act(one, { type: 'move', destFolderId: box.folder('a', 'INBOX') });
    await move();
    done();
    expect(await history()).toMatchObject([{ id, count: 1 }]);
    const empty = log.open({ kind: 'clean', address: NEWS, name: null });
    log.keep(empty)();
    expect(box.db.prepare('SELECT COUNT(*) FROM cleanup_log').pluck().get()).toBe(1);
  });
});

describe('jobs', () => {
  it('"Look on the server" does not hold up the next clean-up', async () => {
    fresh();
    inbox('One');
    const { jobs } = box.engine.senders as unknown as { jobs: { start: (id: string, w: () => Promise<unknown>, o: object) => Promise<unknown>; drain: () => Promise<void> } };
    let answer!: () => void;
    const slow = jobs.start('look', () => new Promise((r) => (answer = () => r({ done: 0, total: 0, failed: 0 }))), { apart: true });
    let ended = false;
    const job = run().then((e) => {
      ended = true;
      return e;
    });
    for (let i = 0; i < 50 && !ended; i++) await new Promise((r) => setTimeout(r, 10));
    expect(ended).toBe(true);
    // Closing still waits for it.
    let drained = false;
    const drain = jobs.drain().then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(drained).toBe(false);
    answer();
    await Promise.all([slow, drain, job]);
  });
});

describe('"Move all from this sender to Trash" (the menu entry of 0.6)', () => {
  it('is a clean-up like the others: marks stay, one entry in the History, undo from there', async () => {
    fresh();
    const [one, two, kept] = [inbox('One'), box.add('a', 'Archive', news('Two')), inbox('Flagged', { flags: flagged })];
    const res = await box.call<ApplyActionRes>('messages.trashFromSender', { accountId: 'a', address: NEWS });
    expect(res).toMatchObject({ undoCount: 2, failed: [] });
    expect(res.succeeded.sort()).toEqual([one, two].sort());
    expect(where(kept)).toBe('INBOX');
    const [entry] = await history();
    expect(entry).toMatchObject({ kind: 'clean', address: NEWS, count: 2 });
    expect(await box.call('cleanupLog.undo', { id: entry!.id })).toEqual({ asked: 2, restored: 2, gone: 0, later: 0, unsure: 0 });
    expect([one, two].map(where)).toEqual(['INBOX', 'Archive']);
  });
});

describe('own addresses', () => {
  it('the sign-in name and what the user sends mail from; not a newsletter that was filed in Sent', async () => {
    box = offlineMailbox({ now: () => t });
    const account = makeAccount({ id: 'z', email: 'me@z.example', username: 'Login@z.example' });
    box.engine.ctx.accounts.insert(account, 1);
    box.addAccount('a');
    const from = (address: string) => ({ from: { name: null, address } }) as object;
    box.add('a', 'Sent', from('Alias@a.example'));
    box.add('a', 'Sent', news('Filed'));
    for (const a of ['alias@a.example', 'login@z.example', 'me@z.example', 'ME@a.example']) {
      const id = box.add('a', 'INBOX', from(a));
      box.db.prepare('UPDATE sender_mail SET date_ms = ?').run(t);
      if (a.startsWith('alias')) box.add('a', 'Sent', from(a));
      expect(where(id)).toBe('INBOX');
    }
    inbox('One');
    inbox('Two');
    const page = await box.call<SendersListRes>('senders.list', { period: '90', sort: 'mail', chip: 'all' });
    expect(page.items.map((i) => i.address)).toEqual([NEWS]);
    expect(await box.call('senderChoice.set', { addresses: ['alias@a.example'], choice: { mode: 'trash' }, personOk: true })).toMatchObject({ set: [] });
  });
});

describe('an address that the user sends mail from (an alias that no account has)', () => {
  const ALIAS = 'shop@me.example';
  const mine = (subject: string, o: object = {}) => news(subject, { from: { name: 'Me', address: 'Shop@me.example' }, ...o });
  const forAlias = { addresses: [ALIAS] };

  it('nothing cleans up its mail: no list, preview, clean-up, menu entry, choice or offer', async () => {
    fresh();
    for (const s of ['Out 1', 'Out 2']) box.add('a', 'Sent', mine(s));
    const note = box.add('a', 'INBOX', mine('Note to myself'));
    inbox('One');
    const page = await box.call<SendersListRes>('senders.list', { period: '90', sort: 'mail', chip: 'all' });
    expect(page.items.map((i) => i.address)).toEqual([NEWS]);
    expect(await box.call<CleanupPreview>('cleanup.preview', { addresses: [ALIAS, NEWS] })).toMatchObject({ total: 1 });
    expect(await run({ addresses: [ALIAS, NEWS], includeProtected: true })).toMatchObject({ done: 1 });
    expect(await box.call('messages.trashFromSender', { accountId: 'a', address: ALIAS })).toMatchObject({ succeeded: [] });
    expect(await box.call('senderChoice.set', { ...forAlias, choice: { mode: 'trash' }, personOk: true })).toMatchObject({ set: [] });
    for (let i = 0; i < 5; i++) await act(box.add('a', 'INBOX', mine(`Unread ${i}`)), { type: 'delete' });
    expect(box.events.filter((e) => e.type === 'cleanup:offer')).toEqual([]);
    expect(where(note)).toBe('INBOX');
  });

  it('a choice that was made before the first mail from there was seen in Sent stops then', async () => {
    fresh();
    await synced();
    box.add('a', 'INBOX', mine('Early'));
    expect(await box.call('senderChoice.set', { ...forAlias, choice: { mode: 'trash' }, personOk: true })).toMatchObject({ set: [{ address: ALIAS }] });
    t += HOUR;
    for (const s of ['Out 1', 'Out 2', 'Out 3']) box.add('a', 'Sent', mine(s, { dateMs: t, internalMs: t }));
    const note = box.add('a', 'INBOX', mine('Note', { dateMs: t, internalMs: t }));
    await pass();
    expect(where(note)).toBe('INBOX');
  });

  it('a copy of every mail goes to the user too', async () => {
    fresh();
    const notes = ['Out 1', 'Out 2'].map((s) => {
      box.add('a', 'Sent', mine(s));
      return box.add('a', 'INBOX', mine(s));
    });
    expect(await run({ ...forAlias, includeProtected: true })).toMatchObject({ done: 0 });
    expect(notes.map(where)).toEqual(['INBOX', 'INBOX']);
    // The copy in the Inbox came after somebody asked: known all the same.
    const other = { from: { name: 'Me', address: 'other@me.example' } };
    box.add('a', 'INBOX', news('Before', other));
    box.add('a', 'Sent', news('Late', other));
    expect(await box.call<CleanupPreview>('cleanup.preview', { addresses: ['other@me.example'] })).toMatchObject({ total: 1 });
    box.add('a', 'INBOX', news('Late', other));
    expect(await box.call<CleanupPreview>('cleanup.preview', { addresses: ['other@me.example'] })).toMatchObject({ total: 0 });
  });
});

describe('an undo says what it knows: asked, restored, not found, not sure yet', () => {
  const four = async () => {
    fresh();
    const ids = ['Back', 'Moved on', 'Old row', 'Old row 2'].map((n) => inbox(n));
    const after = async () => {
      await act(ids[1]!, { type: 'move', destFolderId: box.folder('a', 'Projects') });
      // Not in the synced part of Trash any more: only the server knows.
      for (const id of ids.slice(2)) box.engine.ctx.messages.deleteById(id);
      box.db.prepare('DELETE FROM pending_op').run();
    };
    return { ids, after };
  };

  it('from the History; the ones that are not sure can be tried again', async () => {
    const { after } = await four();
    const end = await run();
    await after();
    const [entry] = await history();
    const res = await box.call<CleanupUndoRes>('cleanupLog.undo', { id: entry!.id });
    expect(res).toEqual({ asked: 4, restored: 1, gone: 1, later: 2, unsure: 0 });
    expect(await history()).toMatchObject([{ count: 4, restored: 1, gone: 1, unsure: 2, asked: 4, undone: false }]);
    box.add('a', 'Trash', news('Old row'));
    expect(await box.call<UndoRes>('messages.undo', { undoToken: end.undoToken })).toMatchObject({ asked: 2, gone: 0, later: 1 });
    expect(await history()).toMatchObject([{ restored: 2, gone: 1, unsure: 1, asked: 4 }]);
  });

  it('from the undo button', async () => {
    const { ids, after } = await four();
    const { undoToken } = await box.call<ApplyActionRes>('messages.apply', { messageIds: ids, action: { type: 'delete' } });
    await after();
    expect(await box.call<UndoRes>('messages.undo', { undoToken })).toEqual({ restored: [ids[0]], asked: 4, gone: 1, later: 2, unsure: 0 });
    await expect(box.call<UndoRes>('messages.undo', { undoToken })).rejects.toMatchObject({ appError: { retryable: true } });
    for (const n of ['Old row', 'Old row 2']) box.add('a', 'Trash', news(n));
    expect(await box.call<UndoRes>('messages.undo', { undoToken })).toMatchObject({ asked: 2, gone: 0, later: 0 });
  });
});
