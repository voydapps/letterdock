// "Select all" over a whole folder or search: the job changes exactly the selected messages, and one undo
// brings back exactly those (DESIGN-SPEC 0.8 C6).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_PINS_PER_FOLDER, type JobProgress, type ListScope, type SelectionCut, type SelectionSnapshot, type UndoRes } from '../../src/shared/ipc';
import { openDatabase } from '../../src/engine/db/connection';
import { PART } from '../../src/engine/messages/actionService';
import { reuseIds } from '../fakes/engineHarness';
import { changedIds, FOLDERS, mulberry32, offlineMailbox, type OfflineMailbox } from '../fakes/offlineMailbox';

let box: OfflineMailbox | null = null;
afterEach(async () => {
  await box?.close();
  box = null;
});

type Row = {
  id: number;
  account_id: string;
  folder_id: number;
  thread_id: string;
  role: string | null;
  flag_seen: number;
  flag_flagged: number;
  flag_deleted: number;
  pinned_at: number | null;
  snoozed_until: number | null;
};
const rows = () =>
  box!.db.prepare('SELECT m.*, f.role FROM message m JOIN folder f ON f.id = m.folder_id').all() as Row[];

const create = (req: object) =>
  box!.call<SelectionSnapshot>('selection.create', { unreadOnly: false, grouped: false, ...req });
const apply = (s: SelectionSnapshot, action: object, more: object = {}) =>
  box!.job('selection.apply', { selectionId: s.selectionId, action, excludeIds: [], ...more });
const undo = (token: string) => box!.call<UndoRes>('messages.undo', { undoToken: token });

/** Three accounts, all folders, flags, pins, snoozes, conversations, mail without a Message-ID, new ones and old. */
function fill(rnd: () => number, n: number): void {
  for (const a of ['a', 'b', 'c']) box!.addAccount(a);
  for (let i = 0; i < n; i++) {
    const acc = ['a', 'a', 'b', 'c'][Math.floor(rnd() * 4)]!;
    const path = rnd() < 0.5 ? 'INBOX' : FOLDERS[Math.floor(rnd() * FOLDERS.length)]![0];
    const reply = rnd() < 0.4 ? Math.floor(rnd() * i) : null;
    const id = box!.add(acc, path, {
      messageId: rnd() < 0.05 ? null : rnd() < 0.05 ? `<same-${i % 7}@x>` : `<r${i}@x>`,
      references: reply === null ? null : `<r${reply}@x>`,
      subject: ['invoice', 'meeting', 'weekly news'][i % 3]!,
      from: { name: 'S', address: `s${i % 9}@shop.example` },
      dateMs: 1_700_000_000_000 + Math.floor(rnd() * 1000) * 1000,
      flags: { seen: rnd() < 0.5, flagged: rnd() < 0.15, answered: false, draft: path === 'Drafts', deleted: false, keywords: [] },
    });
    if (rnd() < 0.04) box!.db.prepare('UPDATE message SET snoozed_until = 99999999999999 WHERE id = ?').run(id);
  }
  let pins = 0;
  for (const r of rows()) if (r.role === 'inbox' && rnd() < 0.1 && pins++ < MAX_PINS_PER_FOLDER) box!.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(r.id);
}

function inView(r: Row, scope: ListScope, unreadOnly: boolean): boolean {
  if (r.flag_deleted || r.snoozed_until !== null || (unreadOnly && r.flag_seen)) return false;
  switch (scope.kind) {
    case 'unifiedInbox':
      return r.role === 'inbox';
    case 'unifiedUnread':
      return r.role === 'inbox' && !r.flag_seen;
    case 'unifiedFlagged':
      return r.flag_flagged === 1 && r.role !== 'trash' && r.role !== 'junk';
    case 'folder':
      return r.folder_id === scope.folderId;
    case 'accountInbox':
      return r.role === 'inbox' && r.account_id === scope.accountId;
    default:
      throw new Error('not here');
  }
}

describe('the changed messages are exactly the selected ones', () => {
  it.each(Array.from({ length: 30 }, (_, i) => i + 1))('random mailbox %i', async (seed) => {
    const rnd = mulberry32(seed);
    box = offlineMailbox();
    fill(rnd, seed % 10 === 0 ? 1300 : 160);
    const pick = <T>(l: T[]): T => l[Math.floor(rnd() * l.length)]!;
    const scope = pick<ListScope>([
      { kind: 'unifiedInbox' },
      { kind: 'unifiedUnread' },
      { kind: 'unifiedFlagged' },
      { kind: 'accountInbox', accountId: 'a' },
      { kind: 'folder', folderId: box.folder('a', 'INBOX') },
      { kind: 'folder', folderId: box.folder('b', 'Projects') },
    ]);
    const unreadOnly = rnd() < 0.3;
    const grouped = rnd() < 0.5;
    const keep = rnd() < 0.5;
    const before = box.state();
    const all = rows();
    const member = all.filter((r) => inView(r, scope, unreadOnly));
    const thread = (r: Row) => `${r.account_id} ${r.thread_id}`;

    const snap = await create({ scope, unreadOnly, grouped });
    expect(snap.messages).toBe(member.length);
    expect(snap.conversations).toBe(grouped ? new Set(member.map(thread)).size : member.length);
    expect(snap.flaggedPinned).toBe(member.filter((r) => r.flag_flagged || r.pinned_at !== null).length);
    expect(snap.flaggedPinnedIds.length).toBe(snap.flaggedPinned);
    expect(snap.perAccount.reduce((n, a) => n + a.messages, 0)).toBe(member.length);
    if (member.length === 0) return;

    // The rows the user unticked. Grouped: a list row has the id of any message of its conversation.
    const off = member.filter(() => rnd() < 0.1);
    const exclude = grouped ? off.map((r) => pick(all.filter((x) => thread(x) === thread(r))).id) : off.map((r) => r.id);
    const offThreads = new Set(off.map(thread));
    // Mail that arrives now is not part of it.
    const late = box.add('a', 'INBOX', { messageId: '<late@x>', references: '<r1@x>', dateMs: 1_800_000_000_000 });
    before.set(late, box.state().get(late)!);

    const want = member
      .filter((r) => (grouped ? !offThreads.has(thread(r)) : !off.includes(r)))
      .filter((r) => !keep || !(r.flag_flagged || r.pinned_at !== null))
      .map((r) => r.id)
      .sort((x, y) => x - y);
    const end = await apply(snap, { type: 'delete' }, { excludeIds: exclude, ...(keep ? { keepFlaggedPinned: true } : {}) });
    expect(end).toMatchObject({ finished: true, done: want.length, total: want.length, failed: 0 });
    expect(end.error).toBeUndefined();
    const after = box.state();
    expect(changedIds(before, after)).toEqual(want);
    const trash = new Set(rows().filter((r) => r.role === 'trash').map((r) => r.id));
    for (const id of want) expect(trash.has(id)).toBe(true);
    if (want.length === 0) return;

    expect(end.undoCount).toBe(want.length);
    const back = await undo(end.undoToken!);
    expect([...back.restored].sort((x, y) => x - y)).toEqual(want);
    expect(changedIds(before, box.state())).toEqual([]);
    // Nothing is left to send: every move was cancelled before a server saw it.
    for (const a of ['a', 'b', 'c']) expect(box.engine.actions.count(a)).toBe(0);
  });
});

describe('selection.create', () => {
  it('a search takes every result, not only the first page, and one copy of a mail that is in two folders', async () => {
    box = offlineMailbox();
    box.addAccount('a');
    for (let i = 0; i < 650; i++) box.add('a', 'INBOX', { subject: `invoice ${i}`, messageId: `<i${i}@x>` });
    box.add('a', 'Archive', { subject: 'invoice 1', messageId: '<i1@x>' });
    box.add('a', 'Trash', { subject: 'invoice in Trash', messageId: '<t@x>' });
    box.add('a', 'INBOX', { subject: 'other' });
    const s = await create({ search: { query: 'invoice' } });
    expect(s).toMatchObject({ messages: 650, conversations: 650 });
    expect((await box.call<{ totalApprox: number }>('search.local', { query: 'invoice' })).totalApprox).toBe(650);
    expect(await create({ search: { query: 'has:attachment' } })).toMatchObject({ messages: 0 });
    expect(await create({ search: { query: '' } })).toMatchObject({ messages: 0, flaggedPinned: 0 });
    const end = await apply(s, { type: 'archive' });
    expect(end).toMatchObject({ done: 650, undoCount: 650, failed: 0 });
  });
});

describe('selection.apply', () => {
  const few = async (n = 5) => {
    box = offlineMailbox();
    box.addAccount('a');
    box.addAccount('b');
    box.addAll('a', Array.from({ length: n }, (_, i) => ({ path: 'INBOX', h: { messageId: `<a${i}@x>` } })));
    return { kind: 'folder' as const, folderId: box.folder('a', 'INBOX') };
  };

  it('always ends with one finished event, also for a mistake, and changes nothing then', async () => {
    const scope = await few();
    box!.add('b', 'INBOX', {});
    const both = await create({ scope: { kind: 'unifiedInbox' } });
    const before = box!.state();
    const bad: [Promise<JobProgress>, string][] = [
      [box!.job('selection.apply', { selectionId: 'nope', action: { type: 'delete' }, excludeIds: [] }), 'NOT_FOUND'],
      [apply(both, { type: 'move', destFolderId: box!.folder('a', 'Projects') }), 'INVALID_INPUT'],
      [apply(both, { type: 'move', destFolderId: 9999 }), 'NOT_FOUND'],
      [apply(both, { type: 'deletePermanent' }), 'INVALID_INPUT'],
      [apply(await create({ scope, grouped: true }), { type: 'delete' }, { excludeIds: [424242] }), 'INVALID_INPUT'],
    ];
    for (const [p, code] of bad) expect(await p).toMatchObject({ finished: true, done: 0, error: { code } });
    expect(changedIds(before, box!.state())).toEqual([]);
    const finished = box!.events.filter((e) => e.type === 'job:progress' && e.finished);
    expect(finished).toHaveLength(bad.length);
  });

  it('a move within one account works when the other account is unticked', async () => {
    await few();
    const other = box!.add('b', 'INBOX', {});
    const both = await create({ scope: { kind: 'unifiedInbox' } });
    const end = await apply(both, { type: 'move', destFolderId: box!.folder('a', 'Projects') }, { excludeIds: [other] });
    expect(end).toMatchObject({ done: 5, failed: 0 });
  });

  it('delete never deletes for good without a clear yes: not in Trash, not in an account without Trash', async () => {
    box = offlineMailbox();
    box.addAccount('a');
    box.addAccount('n', { noTrash: true });
    box.add('a', 'Trash', {});
    box.add('n', 'INBOX', {});
    const before = box.state();
    for (const scope of [
      { kind: 'folder', folderId: box.folder('a', 'Trash') },
      { kind: 'accountInbox', accountId: 'n' },
    ]) {
      const s = await create({ scope });
      expect(await apply(s, { type: 'delete' })).toMatchObject({ done: 0, failed: 1, error: { code: 'UNSUPPORTED' } });
      expect(changedIds(before, box.state())).toEqual([]);
    }
    const s = await create({ scope: { kind: 'folder', folderId: box.folder('a', 'Trash') } });
    const end = await apply(s, { type: 'deletePermanent' }, { confirm: true });
    expect(end).toMatchObject({ done: 1, failed: 0 });
    expect(end.undoToken).toBeUndefined();
  });

  it('Stop ends between two parts; undo restores what was moved; the same selection takes the rest', async () => {
    const scope = await few(1200);
    const before = box!.state();
    const s = await create({ scope });
    box!.afterFirstPart(() => void box!.call('job.cancel', { jobId: 'j1' }));
    const first = await box!.job('selection.apply', { jobId: 'j1', selectionId: s.selectionId, action: { type: 'delete' }, excludeIds: [] });
    expect(first).toMatchObject({ stopped: true, failed: 0, done: PART }); // (nothing more after Stop)
    const rest = await box!.job('selection.apply', { jobId: 'j1', selectionId: s.selectionId, action: { type: 'delete' }, excludeIds: [] });
    expect(rest).toMatchObject({ done: 1200 - first.done, total: 1200 - first.done, failed: 0 });
    expect(rest.stopped).toBeUndefined();
    await undo(rest.undoToken!);
    await undo(first.undoToken!);
    expect(changedIds(before, box!.state())).toEqual([]);
  });

  it('a part that fails changes nothing, says how much is left, and "Try again" does that', async () => {
    const scope = await few(1200);
    const s = await create({ scope });
    const relocate = box!.engine.ctx.messages.relocate.bind(box!.engine.ctx.messages);
    let n = 0;
    box!.engine.ctx.messages.relocate = (...a) => {
      if (++n === 700) throw new Error('disk I/O error');
      relocate(...a);
    };
    const first = await apply(s, { type: 'delete' });
    const { done } = first;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(700);
    expect(first).toMatchObject({ total: 1200, failed: 1200 - done, undoCount: done });
    expect(first.error).toBeDefined();
    // The queue in memory and the table agree: the half part is in neither.
    expect(box!.engine.actions.count('a')).toBe(done);
    expect((box!.db.prepare('SELECT COUNT(*) AS n FROM pending_op').get() as { n: number }).n).toBe(done);
    box!.engine.ctx.messages.relocate = relocate;
    expect(await apply(s, { type: 'delete' })).toMatchObject({ done: 1200 - done, total: 1200 - done, failed: 0 });
  });

  it.each([false, true])('one number from the start: flagged and pinned mail that stays is in no total and has not "failed" (Gmail: %s)', async (gmail) => {
    box = offlineMailbox();
    box.addAccount('a', { gmail });
    const flagged = { seen: false, flagged: true, answered: false, draft: false, deleted: false, keywords: [] };
    // (The oldest ones are in the last part.)
    box.addAll('a', Array.from({ length: 1200 }, (_, i) => ({ path: 'INBOX', h: { messageId: `<a${i}@x>`, dateMs: 1_700_000_000_000 - i * 1000, ...(i === 1190 ? { flags: flagged } : {}) } })));
    const pinned = rows().find((r) => r.folder_id === box!.folder('a', 'INBOX') && r.flag_flagged === 0)!.id;
    await box.call('pin.set', { messageIds: [pinned], pinned: true });
    const s = await create({ scope: { kind: 'folder', folderId: box.folder('a', 'INBOX') } });
    expect(s).toMatchObject({ messages: 1200, flaggedPinned: 2 });
    const relocate = box.engine.ctx.messages.relocate.bind(box.engine.ctx.messages);
    let n = 0;
    box.engine.ctx.messages.relocate = (...a) => {
      if (++n === 700) throw new Error('disk I/O error');
      relocate(...a);
    };
    const first = await apply(s, { type: 'delete' }, { keepFlaggedPinned: true });
    expect(first.done).toBeGreaterThan(0);
    expect(first).toMatchObject({ total: 1198, failed: 1198 - first.done });
    box.engine.ctx.messages.relocate = relocate;
    const rest = await apply(s, { type: 'delete' }, { keepFlaggedPinned: true });
    expect(rest).toMatchObject({ total: 1198 - first.done, done: 1198 - first.done, failed: 0 });
    const totals = (id: string) => [...new Set(box!.events.flatMap((e) => (e.type === 'job:progress' && e.jobId === id ? [e.total] : [])))];
    expect([totals(first.jobId), totals(rest.jobId)]).toEqual([[1198], [1198 - first.done]]);
  });

  it('leaves mail alone that was moved, or whose id belongs to another mail by now', async () => {
    const scope = await few(3);
    const s = await create({ scope });
    const [x, y, z] = rows().map((r) => r.id);
    await box!.call('messages.apply', { messageIds: [x], action: { type: 'archive' } });
    box!.engine.ctx.messages.deleteById(z!);
    reuseIds(box!);
    const other = box!.add('a', 'INBOX', { messageId: '<other@x>' });
    expect(other).toBe(z);
    expect(await apply(s, { type: 'delete' })).toMatchObject({ done: 1, total: 1, failed: 0, undoCount: 1 });
    const role = (id: number) => rows().find((r) => r.id === id)!.role;
    expect([role(x!), role(y!), role(other)]).toEqual(['archive', 'trash', 'inbox']);
  });

  it('marks as read in parts; grouped "unread" and "flag" take the newest message of each conversation', async () => {
    const scope = await few(3);
    box!.add('a', 'INBOX', { messageId: '<r@x>', references: '<a0@x>', dateMs: 9_000_000_000 });
    const s = await create({ scope, grouped: true });
    expect(s).toMatchObject({ messages: 4, conversations: 3 });
    expect(await apply(s, { type: 'markRead', read: true })).toMatchObject({ done: 4, total: 4 });
    expect(rows().every((r) => r.flag_seen === 1)).toBe(true);
    expect(await apply(s, { type: 'markRead', read: false })).toMatchObject({ done: 3 });
    expect(rows().filter((r) => r.flag_seen === 0)).toHaveLength(3);
    expect(await apply(s, { type: 'flag', flagged: true })).toMatchObject({ done: 3 });
  });

  it('"mark as read" for a whole folder never counts as opened, whatever the size of the last part', async () => {
    box = offlineMailbox();
    box.addAccount('a');
    for (let i = 0; i < 501; i++) box.add('a', 'INBOX', { messageId: `<a${i}@x>`, dateMs: Date.now() - i });
    const s = await create({ scope: { kind: 'unifiedInbox' } });
    expect(await apply(s, { type: 'markRead', read: true })).toMatchObject({ done: 501 });
    expect(box!.db.prepare('SELECT COUNT(*) AS n, SUM(opened) AS o FROM sender_mail').get()).toEqual({ n: 501, o: 0 });
  });

  it('is forgotten 10 minutes after the last use', async () => {
    let t = 1_700_000_000_000;
    box = offlineMailbox({ now: () => t });
    box.addAccount('a');
    box.add('a', 'INBOX', {});
    const s = await create({ scope: { kind: 'unifiedInbox' } });
    t += 9 * 60_000;
    expect(await apply(s, { type: 'markRead', read: true })).toMatchObject({ done: 1 });
    t += 9 * 60_000;
    expect(await apply(s, { type: 'markRead', read: false })).toMatchObject({ done: 1 });
    t += 11 * 60_000;
    expect(await apply(s, { type: 'delete' })).toMatchObject({ done: 0, error: { code: 'NOT_FOUND' } });
  });

  it('brings pins and snoozes back with the undo', async () => {
    const scope = await few(2);
    const [x, y] = rows().map((r) => r.id);
    await box!.call('pin.set', { messageIds: [x], pinned: true });
    const until = Date.now() + 3_600_000;
    await box!.call('snooze.set', { messageIds: [y], until });
    const res = await box!.call<{ undoToken: string }>('messages.apply', { messageIds: [x, y], action: { type: 'delete' } });
    expect(rows().every((r) => r.pinned_at === null && r.snoozed_until === null)).toBe(true);
    await undo(res.undoToken);
    expect(rows().find((r) => r.id === x)!.pinned_at).not.toBeNull();
    expect(rows().find((r) => r.id === y)!.snoozed_until).toBe(until);
    expect(scope.kind).toBe('folder');
  });
});

describe('Letterdock is closed in the middle of a big move', () => {
  const cut = () => box!.call<SelectionCut | null>('selection.cutOff');
  const inTrash = () => rows().filter((r) => r.role === 'trash').length;
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'letterdock-cut-'));
    box = offlineMailbox({ db: openDatabase(join(dir, 'mail.db')) });
    box.addAccount('a');
    box.addAll('a', Array.from({ length: 1200 }, (_, i) => ({ path: 'INBOX', h: { messageId: `<a${i}@x>` } })));
  });
  afterEach(async () => {
    await box?.close();
    box = null;
    await rm(dir, { recursive: true, force: true });
  });
  const start = async (action: object = { type: 'delete' }, more: object = {}) => apply(await create({ scope: { kind: 'unifiedInbox' } }), action, more);
  const again = (file = 'mail.db') => (box = offlineMailbox({ db: openDatabase(join(dir, file)) }));

  it('the PC goes off: the next start says how many moved and how many stayed, once', async () => {
    // (Everything that is in the database at this moment, as after a crash.)
    box!.afterFirstPart(() => void box!.db.prepare('VACUUM INTO ?').run(join(dir, 'then.db')));
    expect(await start()).toMatchObject({ done: 1200 });
    expect(await cut()).toBeNull(); // it ended
    await box!.close();
    again('then.db');
    const told = (await cut())!;
    expect(told).toEqual({ action: 'delete', moved: inTrash(), gone: 0, stayed: 1200 - inTrash() });
    expect(told.moved).toBeGreaterThan(0);
    expect(told.stayed).toBeGreaterThan(0);
    expect(await cut()).toBeNull();
  });

  it('the same after a normal quit; not after Stop, a mistake or a job that was done; not while a job runs', async () => {
    let during: Promise<SelectionCut | null> | null = null;
    box!.afterFirstPart(() => (during = cut()));
    const s = await create({ scope: { kind: 'unifiedInbox' } });
    const { undoToken } = await apply(s, { type: 'delete' });
    expect(await during).toBeNull();
    expect(await cut()).toBeNull();
    await undo(undoToken!);
    box!.afterFirstPart(() => void box!.call('job.cancel', { jobId: 'stop' }));
    const stopped = await box!.job('selection.apply', { jobId: 'stop', selectionId: s.selectionId, action: { type: 'delete' }, excludeIds: [] });
    expect(stopped.stopped).toBe(true);
    expect(await cut()).toBeNull();
    await undo(stopped.undoToken!);

    let closed: Promise<void> | null = null;
    box!.afterFirstPart(() => (closed = box!.engine.shutdown()));
    const last = await start({ type: 'archive' });
    await closed;
    expect(last.done).toBeLessThan(1200);
    again();
    expect(await cut()).toEqual({ action: 'archive', moved: last.done, gone: 0, stayed: 1200 - last.done });
    // What waited in the queue is still there.
    expect(box!.engine.actions.count('a')).toBe(last.done);
  });

  it('counts what is deleted for good apart from what is in Trash', async () => {
    box!.addAccount('n', { noTrash: true });
    box!.addAll('n', Array.from({ length: 900 }, (_, i) => ({ path: 'INBOX', h: { messageId: `<n${i}@x>` } })));
    let closed: Promise<void> | null = null;
    const real = box!.engine.actions.applyPart;
    let done = 0;
    box!.engine.actions.applyPart = async (...a) => {
      const r = await real.apply(box!.engine.actions, a);
      done += r.res.succeeded.length;
      if (done > 1200) closed ??= box!.engine.shutdown();
      return r;
    };
    const last = await start({ type: 'delete' }, { confirm: true });
    await closed;
    again();
    expect(await cut()).toEqual({ action: 'delete', moved: 1200, gone: last.done - 1200, stayed: 2100 - last.done });
  });
});

describe('Gmail shows one message in several folders', () => {
  it('a move to Trash hides the other copies at once; undo shows them again', async () => {
    box = offlineMailbox();
    box.addAccount('g', { gmail: true });
    const one = { messageId: '<one@x>', dateMs: 5_000_000, flags: { seen: false, flagged: true, answered: false, draft: false, deleted: false, keywords: [] } };
    const inAll = box.add('g', 'All Mail', one);
    const label = box.add('g', 'Projects', one);
    const inbox = box.add('g', 'INBOX', one);
    const before = box.state();
    const s = await create({ scope: { kind: 'unifiedFlagged' } });
    expect(s.messages).toBe(3);
    const end = await apply(s, { type: 'delete' });
    // One message on the server: one move, from the Inbox.
    expect(end).toMatchObject({ done: 3, undoCount: 1, failed: 0 });
    expect(box.engine.actions.count('g')).toBe(1);
    const now = rows();
    expect(now.find((r) => r.id === inbox)!.role).toBe('trash');
    expect(now.filter((r) => r.flag_deleted).map((r) => r.id).sort()).toEqual([inAll, label].sort());
    await undo(end.undoToken!);
    expect(changedIds(before, box.state())).toEqual([]);
  });

  it.each(Array.from({ length: 60 }, (_, i) => i + 1))('random copies %i: what is unticked or marked anywhere stays everywhere', async (seed) => {
    const rnd = mulberry32(seed * 31);
    box = offlineMailbox();
    box.addAccount('g', { gmail: true });
    const mail = new Map<number, number>();
    for (let i = 0; i < 50; i++) {
      // Two different mails can have one Message-ID: the date or the size tells them apart.
      const twin = i % 6 === 5 ? i - 1 : i;
      const h = { messageId: `<m${twin}@x>`, dateMs: 1_700_000_000_000 + (i % 12 === 11 ? twin : i) * 60_000, size: 1000 + i, from: { name: 'S', address: 's@shop.example' } };
      const places = ['INBOX', 'Projects', 'Shopping', 'All Mail'].filter(() => rnd() < 0.5);
      for (const p of places.length > 0 ? places : ['INBOX']) {
        const id = box.add('g', p, { ...h, flags: { seen: false, flagged: rnd() < 0.08, answered: false, draft: false, deleted: false, keywords: [] } });
        mail.set(id, i);
        if (rnd() < 0.05) box.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(id);
        if (rnd() < 0.05) box.db.prepare('UPDATE message SET snoozed_until = 99999999999999 WHERE id = ?').run(id);
      }
    }
    const scope = { kind: 'folder' as const, folderId: box.folder('g', ['INBOX', 'Projects', 'All Mail'][seed % 3]!) };
    const keep = rnd() < 0.6;
    const all = rows();
    const member = all.filter((r) => inView(r, scope, false));
    if (member.length === 0) return;
    const marked = new Set(all.filter((r) => r.flag_flagged || r.pinned_at !== null || r.snoozed_until !== null).map((r) => mail.get(r.id)!));
    const off = member.filter(() => rnd() < 0.2);
    const stays = new Set(off.map((r) => mail.get(r.id)!));
    const want = new Set(member.map((r) => mail.get(r.id)!).filter((m) => !stays.has(m) && !(keep && marked.has(m))));

    const before = box.state();
    const snap = await create({ scope });
    expect(snap.flaggedPinned).toBe(member.filter((r) => marked.has(mail.get(r.id)!)).length);
    const end = await apply(snap, { type: 'delete' }, { excludeIds: off.map((r) => r.id), ...(keep ? { keepFlaggedPinned: true } : {}) });
    expect(end).toMatchObject({ failed: 0, done: want.size });
    const changed = new Set(changedIds(before, box.state()).map((id) => mail.get(id)!));
    expect([...changed].sort()).toEqual([...want].sort());
    // Each one is in Trash once and shown nowhere else.
    for (const m of want) {
      const shown = rows().filter((r) => mail.get(r.id) === m && !r.flag_deleted);
      expect(shown.map((r) => r.role)).toEqual(['trash']);
    }
    if (want.size > 0) await undo(end.undoToken!);
    expect(changedIds(before, box.state())).toEqual([]);
  });

  it('in other accounts two copies are two messages', async () => {
    box = offlineMailbox();
    box.addAccount('a');
    const x = box.add('a', 'INBOX', { messageId: '<one@x>' });
    const y = box.add('a', 'Projects', { messageId: '<one@x>' });
    await box.call('messages.apply', { messageIds: [x], action: { type: 'delete' } });
    expect(rows().find((r) => r.id === y)).toMatchObject({ flag_deleted: 0, role: null });
  });
});
