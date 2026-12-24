// Senders and clean-up on made-up mailboxes without a server (DESIGN-SPEC 0.8 C0 to C4).
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AppEvent,
  CleanupLogRes,
  CleanupPreview,
  CleanupTargets,
  ListConversationsRes,
  SenderChoice,
  SenderChoiceSetRes,
  SendersListRes,
  UndoRes,
} from '../../src/shared/ipc';
import { PART } from '../../src/engine/messages/actionService';
import { CleanupMail } from '../../src/engine/senders/cleanupMail';
import { changedIds, FOLDERS, mulberry32, offlineMailbox, type OfflineMailbox } from '../fakes/offlineMailbox';

const DAY = 86_400_000;
const NOW = new Date(2026, 11, 23, 12, 0).getTime();
let t = NOW;
let box: OfflineMailbox;
afterEach(async () => {
  await box.close();
  t = NOW;
});
const fresh = () => {
  box = offlineMailbox({ now: () => t });
  return box;
};
const news = (o: object = {}) => ({ from: { name: 'News', address: 'news@shop.example' }, dateMs: t - DAY, internalMs: t - DAY, ...o });
const NEWS = 'news@shop.example';
const flags = (o: object = {}) => ({ seen: false, flagged: false, answered: false, draft: false, deleted: false, keywords: [], ...o });

type Row = {
  id: number;
  account_id: string;
  folder_id: number;
  message_id: string | null;
  from_addr: string;
  role: string | null;
  date_ms: number;
  internal_ms: number;
  flag_flagged: number;
  flag_deleted: number;
  flag_draft: number;
  flag_seen: number;
  pinned_at: number | null;
  snoozed_until: number | null;
};
const rows = () => box.db.prepare('SELECT m.*, f.role FROM message m JOIN folder f ON f.id = m.folder_id ORDER BY m.id').all() as Row[];
const roleOf = (id: number) => rows().find((r) => r.id === id)?.role;
const list = (o: object = {}) => box.call<SendersListRes>('senders.list', { period: '90', sort: 'mail', chip: 'all', ...o });
const preview = (o: Partial<CleanupTargets> = {}) => box.call<CleanupPreview>('cleanup.preview', { addresses: [NEWS], ...o });
const run = (o: object = {}) => box.job('cleanup.run', { addresses: [NEWS], includeProtected: false, ...o });
const undo = (undoToken: string) => box.call<UndoRes>('messages.undo', { undoToken });
const history = () => box.call<CleanupLogRes>('cleanupLog.list', {});
const setChoice = (choice: object, o: object = {}) => box.call<SenderChoiceSetRes>('senderChoice.set', { addresses: [NEWS], choice, ...o });
const pass = () => box.engine.senders.choices.passAll();
/** What the session does after a sync of the Inbox. */
const synced = (account: string, added: number[]) =>
  box.engine.senders.afterSync(box.engine.ctx.folders.rowByRole(account, 'inbox')!, { added });
const eventsOf = <T extends AppEvent['type']>(type: T) => box.events.filter((e) => e.type === type) as Extract<AppEvent, { type: T }>[];

describe('a clean-up moves exactly the mail it counted', () => {
  // The rules of C0 once more, written in another way than the engine does it.
  function expected(target: CleanupTargets, addresses: string[]): { ids: number[]; hidden: number[] } {
    const all = rows().filter((r) => !r.flag_deleted && !r.flag_draft && addresses.includes(r.from_addr.toLowerCase()));
    const mails = new Map<string, Row[]>();
    for (const r of all) {
      if (r.role !== null && !['inbox', 'archive', 'all'].includes(r.role)) continue;
      if (target.accountIds && !target.accountIds.includes(r.account_id)) continue;
      const key = r.account_id === 'g' && r.message_id ? `${r.from_addr}|${r.message_id}` : `row${r.id}`;
      mails.set(key, [...(mails.get(key) ?? []), r]);
    }
    const best = (l: Row[]) =>
      l.find((r) => r.role === 'inbox') ?? l.filter((r) => r.role === null).sort((a, b) => a.folder_id - b.folder_id)[0] ?? l[0]!;
    let units = [...mails.values()].map((l) => ({ l, b: best(l) }));
    if (target.keepNewest) {
      units = units.filter(
        (u) =>
          !units.every(
            (o) =>
              o.b.account_id !== u.b.account_id ||
              o.b.from_addr.toLowerCase() !== u.b.from_addr.toLowerCase() ||
              o.b.internal_ms < u.b.internal_ms ||
              (o.b.internal_ms === u.b.internal_ms && o.b.id <= u.b.id),
          ),
      );
    }
    units = units.filter(
      (u) =>
        !u.l.some((r) => r.flag_flagged || r.pinned_at !== null || r.snoozed_until !== null) &&
        (!target.period || target.period === 'all' || u.b.date_ms >= NOW - Number(target.period) * DAY) &&
        (!target.olderThanDays || u.b.internal_ms <= NOW - target.olderThanDays * DAY),
    );
    return {
      ids: units.map((u) => u.b.id).sort((a, b) => a - b),
      hidden: units.flatMap((u) => u.l.filter((r) => r !== u.b).map((r) => r.id)),
    };
  }

  it.each(Array.from({ length: 30 }, (_, i) => i + 1))('random mailbox %i', async (seed) => {
    const rnd = mulberry32(seed * 7919);
    const pick = <T>(l: readonly T[]): T => l[Math.floor(rnd() * l.length)]!;
    fresh();
    box.addAccount('a');
    box.addAccount('b');
    box.addAccount('g', { gmail: true });
    const n = seed === 20 ? 1200 : 150;
    for (let i = 0; i < n; i++) {
      const acc = pick(['a', 'b', 'g', 'g']);
      const path = rnd() < 0.5 ? 'INBOX' : pick(FOLDERS)[0].replace('Archive', acc === 'g' ? 'All Mail' : 'Archive');
      const at = NOW - Math.floor(rnd() * 120) * DAY - Math.floor(rnd() * DAY);
      const mail = {
        messageId: rnd() < 0.05 ? null : `<m${i}@x>`,
        subject: `Mail ${i}`,
        from: { name: 'S', address: pick(['one@shop.example', 'ONE@Shop.example', 'two@shop.example', 'one@shop.example.org', 'me@a.example']) },
        dateMs: at,
        internalMs: at + Math.floor(rnd() * DAY),
        flags: flags({ seen: rnd() < 0.5, flagged: rnd() < 0.1, draft: path === 'Drafts' }),
      };
      const id = box.add(acc, path, mail);
      // Gmail: the same mail in All Mail and under a label, sometimes only there flagged.
      if (acc === 'g' && mail.messageId && !['Trash', 'Junk', 'Drafts', 'Sent'].includes(path)) {
        for (const p of ['All Mail', 'Projects']) {
          if (p !== path && rnd() < 0.5) box.add('g', p, { ...mail, flags: flags({ flagged: rnd() < 0.05 }) });
        }
      }
      const mark = rnd();
      if (mark < 0.05) box.db.prepare('UPDATE message SET snoozed_until = ? WHERE id = ?').run(t + DAY, id);
      else if (mark < 0.1) box.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(id);
    }
    const target: CleanupTargets = {
      addresses: ['One@shop.example', 'two@shop.example', 'me@a.example'],
      ...(rnd() < 0.3 ? { accountIds: ['a', 'g'] } : {}),
      ...(rnd() < 0.3 ? { period: pick(['30', '90', 'all'] as const) } : {}),
      ...(rnd() < 0.3 ? { keepNewest: true } : {}),
      ...(rnd() < 0.3 ? { olderThanDays: pick([3, 7, 30] as const) } : {}),
    };
    const want = expected(target, ['one@shop.example', 'two@shop.example']);
    const plain = expected({ addresses: [] }, ['one@shop.example']);
    const p = await box.call<CleanupPreview>('cleanup.preview', target);
    expect(p.total).toBe(want.ids.length);
    expect(p.perAccount.reduce((s, a) => s + a.inbox + a.archive + a.folders.reduce((x, f) => x + f.count, 0), 0)).toBe(p.total);
    expect(p.perSender.map((s) => s.address)).toEqual(['one@shop.example', 'two@shop.example']);
    // The number on the Senders page is the same one, without any limits.
    const page = await list({ period: 'all' });
    expect(page.items.find((i) => i.address === 'one@shop.example')?.toClean).toBe(plain.ids.length);
    expect(page.items.some((i) => i.address === 'me@a.example')).toBe(false);

    const before = box.state();
    t += 1000;
    const late = box.add('a', 'INBOX', { messageId: '<late@x>', from: { address: 'two@shop.example' }, dateMs: NOW - 40 * DAY, internalMs: NOW - 40 * DAY });
    before.set(late, box.state().get(late)!);
    const end = await run({ ...target, asOf: p.asOf });
    expect(end).toMatchObject({ done: want.ids.length, total: want.ids.length, failed: 0 });
    expect(changedIds(before, box.state())).toEqual([...want.ids, ...want.hidden].sort((a, b) => a - b));
    for (const id of want.ids) expect(roleOf(id)).toBe('trash');
    if (want.ids.length === 0) {
      expect(end.undoToken).toBeUndefined();
      expect((await history()).items).toEqual([]);
      return;
    }
    expect((await history()).items).toMatchObject([{ kind: 'clean', count: want.ids.length, restored: 0, undone: false }]);
    expect((await undo(end.undoToken!)).restored).toHaveLength(want.ids.length);
    expect(changedIds(before, box.state())).toEqual([]);
    expect((await history()).items).toMatchObject([{ restored: want.ids.length, gone: 0, undone: true }]);
    for (const a of ['a', 'b', 'g']) expect(box.engine.actions.count(a)).toBe(0);
  });
});

describe('cleanup.run', () => {
  it('leaves people you write to alone, also when they become one during the job, unless you include them', async () => {
    fresh().addAccount('a');
    const ids = Array.from({ length: 700 }, (_, i) => box.add('a', 'INBOX', news({ messageId: `<n${i}@x>` })));
    const ana = box.add('a', 'INBOX', { from: { name: 'Ana', address: 'ana@x.example' } });
    box.engine.ctx.contacts.recordSent('a', [{ address: 'Ana@x.example' }], null);
    const p = await box.call<CleanupPreview>('cleanup.preview', { addresses: [NEWS, 'ana@x.example'] });
    expect(p.perSender).toMatchObject([
      { address: NEWS, count: 700, protected: false },
      { address: 'ana@x.example', count: 1, protected: true },
    ]);
    box.afterFirstPart(() => box.engine.actions.markReplied(ids[0]!, 'answered'));
    const end = await run({ addresses: [NEWS, 'ana@x.example'] });
    expect(end.done).toBe(PART);
    expect(end.total).toBe(end.done);
    expect(roleOf(ana)).toBe('inbox');
    expect(await run({ addresses: ['ana@x.example'], includeProtected: true })).toMatchObject({ done: 1 });
  });

  it('checks every mail again at the moment it moves it: flagged, pinned, snoozed, filed or gone since the count', async () => {
    fresh().addAccount('a');
    box.addAccount('g', { gmail: true });
    const ids = Array.from({ length: 600 }, (_, i) => box.add('a', 'INBOX', news({ messageId: `<n${i}@x>` })));
    const label = news({ messageId: '<both@x>' });
    const [inbox, copy] = [box.add('g', 'INBOX', label), box.add('g', 'Projects', label)];
    box.afterFirstPart(() => {
      const set = (sql: string, id: number) => box.db.prepare(`UPDATE message SET ${sql} WHERE id = ?`).run(id);
      set('flag_flagged = 1', ids[590]!);
      set('pinned_at = 1', ids[591]!);
      set(`snoozed_until = ${t + DAY}`, ids[592]!);
      set(`folder_id = ${box.folder('a', 'Projects')}`, ids[593]!);
      box.engine.ctx.messages.deleteById(ids[594]!);
      set('pinned_at = 1', copy);
    });
    const end = await run();
    expect(end).toMatchObject({ done: 595, total: 595, failed: 0 });
    expect([590, 591, 592, 593].map((i) => roleOf(ids[i]!))).toEqual(['inbox', 'inbox', 'inbox', null]);
    expect(roleOf(inbox)).toBe('inbox');
  });

  it('never deletes for good: an account without Trash is left out, and says so', async () => {
    fresh().addAccount('a', { noTrash: true });
    const id = box.add('a', 'INBOX', news());
    expect(await preview()).toMatchObject({ total: 0, perAccount: [{ accountId: 'a', total: 0, noTrash: true }] });
    expect((await list()).items).toMatchObject([{ address: NEWS, mail: 1, toClean: 0 }]);
    expect(await run()).toMatchObject({ done: 0, total: 0 });
    await setChoice({ mode: 'age', days: 3 });
    t += 10 * DAY;
    await pass();
    expect(roleOf(id)).toBe('inbox');
    expect(rows()[0]!.flag_deleted).toBe(0);
  });

  it('saves the choice after the move; undo takes it back; a choice changed since then stays', async () => {
    fresh().addAccount('a');
    box.add('a', 'INBOX', news());
    const first = await run({ choice: { mode: 'trash' } });
    expect(first).toMatchObject({ done: 1, choicesSaved: 1 });
    expect(await box.call('senderChoice.list')).toMatchObject([{ address: NEWS, mode: 'trash', paused: false }]);
    await undo(first.undoToken!);
    expect(await box.call('senderChoice.list')).toEqual([]);

    await setChoice({ mode: 'newest' });
    const second = await run({ choice: { mode: 'age', days: 7 } });
    await undo(second.undoToken!);
    expect(await box.call('senderChoice.list')).toMatchObject([{ mode: 'newest', days: null }]);

    const third = await run({ choice: { mode: 'age', days: 7 } });
    await setChoice({ mode: 'age', days: 30 });
    await undo(third.undoToken!);
    expect(await box.call('senderChoice.list')).toMatchObject([{ mode: 'age', days: 30 }]);
  });

  it('a stopped job saves no choice', async () => {
    fresh().addAccount('a');
    for (let i = 0; i < 700; i++) box.add('a', 'INBOX', news({ messageId: `<n${i}@x>` }));
    const p = box.job('cleanup.run', { jobId: 'stop-me', addresses: [NEWS], includeProtected: false, choice: { mode: 'trash' } });
    await box.call('job.cancel', { jobId: 'stop-me' });
    expect(await p).toMatchObject({ stopped: true, done: 0, choicesSaved: 0 });
    expect(await box.call('senderChoice.list')).toEqual([]);
    expect((await history()).items).toEqual([]);
  });
});

describe('the History', () => {
  it('undo goes to the old folder, else to the Inbox; what is not in Trash any more is counted', async () => {
    fresh().addAccount('a');
    const inShop = box.add('a', 'Shopping', news({ messageId: '<1@x>' }));
    const inProj = box.add('a', 'Projects', news({ messageId: '<2@x>' }));
    const inInbox = box.add('a', 'INBOX', news({ messageId: '<3@x>', subject: 'Three' }));
    const taken = box.add('a', 'INBOX', news({ messageId: '<4@x>' }));
    const end = await run();
    expect(end).toMatchObject({ done: 4 });
    // The folder "Shopping" goes, and a new folder gets its number.
    const shop = box.folder('a', 'Shopping');
    box.engine.ctx.folders.delete(shop);
    box.db.prepare("INSERT INTO folder (id, account_id, path, name, uidvalidity) VALUES (?, 'a', 'Taxes', 'Taxes', 1)").run(shop);
    await box.call('messages.apply', { messageIds: [taken], action: { type: 'move', destFolderId: box.folder('a', 'Archive') } });
    // The number of "Three" is another mail's by now.
    box.engine.ctx.messages.deleteById(taken);
    const res = await box.call<{ restored: number; gone: number; later: number }>('cleanupLog.undo', { id: end.logId });
    expect(res.restored).toBe(3);
    expect(res.gone + res.later).toBe(1);
    expect(roleOf(inShop)).toBe('inbox');
    expect(rows().find((r) => r.id === inProj)!.folder_id).toBe(box.folder('a', 'Projects'));
    expect(roleOf(inInbox)).toBe('inbox');
  });

  it('an account that was removed leaves an entry that cannot be undone', async () => {
    fresh().addAccount('a');
    box.addAccount('b');
    box.add('a', 'INBOX', news({ messageId: '<1@x>' }));
    box.add('b', 'INBOX', news({ messageId: '<2@x>' }));
    const end = await run();
    box.engine.ctx.accounts.remove('b');
    expect((await history()).items).toMatchObject([{ count: 2, undone: false }]);
    expect(await box.call('cleanupLog.undo', { id: end.logId })).toMatchObject({ restored: 1 });
    expect((await history()).items).toMatchObject([{ count: 2, restored: 1, undone: true }]);
  });

  it('leaves mail where the user put it since, and does not say it was restored', async () => {
    fresh().addAccount('a');
    const [x, y] = [1, 2].map((i) => box.add('a', 'INBOX', news({ messageId: `<${i}@x>` })));
    const end = await run();
    await box.call('messages.apply', { messageIds: [x], action: { type: 'move', destFolderId: box.folder('a', 'Projects') } });
    expect(await box.call('cleanupLog.undo', { id: end.logId })).toEqual({ asked: 2, restored: 1, gone: 1, later: 0, unsure: 0 });
    expect(rows().find((r) => r.id === x)!.folder_id).toBe(box.folder('a', 'Projects'));
    expect(roleOf(y!)).toBe('inbox');
  });

  it('works after a restart, shows subjects, counts today, pages, and forgets after 30 days', async () => {
    fresh().addAccount('a');
    for (let i = 0; i < 60; i++) box.add('a', 'INBOX', news({ messageId: `<n${i}@x>`, subject: `S${i}`, dateMs: t - DAY + i }));
    const end = await run();
    box.add('a', 'INBOX', { from: { address: 'b@x.example' } });
    t += 1000;
    await run({ addresses: ['b@x.example'] });
    const page = await box.call<CleanupLogRes>('cleanupLog.list', { limit: 1 });
    expect(page).toMatchObject({ today: 61, items: [{ address: 'b@x.example' }] });
    expect(await box.call('cleanupLog.list', { limit: 1, cursor: page.nextCursor })).toMatchObject({ items: [{ address: NEWS, count: 60 }], nextCursor: null });
    const items = await box.call<{ subjects: string[]; more: number }>('cleanupLog.items', { id: end.logId });
    expect(items.subjects).toHaveLength(50);
    expect(items.subjects[0]).toBe('S59');
    expect(items.more).toBe(10);

    // Another engine on the same database.
    const again = offlineMailbox({ now: () => t, db: box.db });
    expect(await again.call('cleanupLog.undo', { id: end.logId })).toEqual({ asked: 60, restored: 60, gone: 0, later: 0, unsure: 0 });
    expect(rows().filter((r) => r.role === 'inbox')).toHaveLength(60);
    t += 31 * DAY;
    again.add('a', 'INBOX', { uid: 99_999, dateMs: t, internalMs: t }); // the server confirms the date
    again.engine.senders.log.prune();
    again.engine.ctx.hub.close();
    expect((await again.call<CleanupLogRes>('cleanupLog.list', {})).items).toEqual([]);
    await expect(again.call('cleanupLog.undo', { id: end.logId })).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
  });

  it('an undo that breaks in the middle can go on, and restores every message once', async () => {
    fresh().addAccount('a');
    for (let i = 0; i < 1200; i++) box.add('a', 'INBOX', news({ messageId: `<n${i}@x>` }));
    const before = box.state();
    const end = await run();
    const relocate = box.engine.ctx.messages.relocate.bind(box.engine.ctx.messages);
    let n = 0;
    box.engine.ctx.messages.relocate = (...a) => {
      if (++n === 800) throw new Error('disk I/O error');
      relocate(...a);
    };
    await expect(undo(end.undoToken!)).rejects.toThrow();
    box.engine.ctx.messages.relocate = relocate;
    const [half] = (await history()).items;
    expect(half).toMatchObject({ count: 1200, undone: false });
    expect(half!.restored).toBeGreaterThan(0);
    expect(half!.restored).toBeLessThan(800);
    expect((await undo(end.undoToken!)).restored).toHaveLength(1200 - half!.restored);
    expect(changedIds(before, box.state())).toEqual([]);
    expect((await history()).items).toMatchObject([{ restored: 1200, undone: true }]);
  });
});

it('Gmail: a mail with the label "Archive" is taken from there, not from All Mail: else it keeps the label', async () => {
  fresh().addAccount('g', { gmail: true });
  const { folders } = box.engine.ctx;
  box.add('g', 'All Mail', news({ messageId: '<one@x>' }));
  box.db.prepare("INSERT INTO folder (id, account_id, path, name, role, selectable) VALUES (900, 'g', 'Archive', 'Archive', 'archive', 1)").run();
  expect(folders.row(900)!.id).toBeGreaterThan(box.folder('g', 'All Mail'));
  const id = box.add('g', 'Archive', news({ messageId: '<one@x>' }));
  expect(new CleanupMail(box.engine.ctx).of(NEWS).movable.map((m) => m.id)).toEqual([id]);
});

describe('senders.list', () => {
  it('counts one mail once, also in Trash and on Gmail; the newest name wins; own addresses are not listed', async () => {
    fresh().addAccount('a');
    box.addAccount('g', { gmail: true });
    for (const p of ['INBOX', 'All Mail', 'Projects']) box.add('g', p, news({ messageId: '<one@x>' }));
    box.add('a', 'Trash', news({ messageId: '<two@x>', from: { name: 'News Weekly', address: 'News@Shop.example' }, dateMs: t - 1000 }));
    box.add('a', 'Junk', news({ messageId: '<spam@x>' }));
    box.add('a', 'Sent', news({ messageId: '<sent@x>' }));
    box.add('a', 'INBOX', news({ messageId: '<read@x>', flags: flags({ seen: true }), hasList: true, dateMs: t - 50 * DAY }));
    box.add('a', 'INBOX', { from: { name: 'Me', address: 'ME@a.example' }, dateMs: t });
    const all = await list();
    expect(all.items).toMatchObject([
      { address: NEWS, name: 'News Weekly', mail: 3, neverOpened: 2, toClean: 2, toCleanInPeriod: 2, lastMs: t - 1000, accountIds: ['a', 'g'], protected: false, newsletter: true, choice: null },
    ]);
    expect((await list({ period: '30' })).items).toMatchObject([{ mail: 2, neverOpened: 2, newsletter: false }]);
    // Emptying Trash does not change the numbers.
    box.engine.ctx.messages.purgeFolder(box.folder('a', 'Trash'));
    expect((await list()).items).toMatchObject([{ mail: 3 }]);
  });

  it('sorts, filters, searches, and pages without a gap or a double', async () => {
    fresh().addAccount('a');
    const rnd = mulberry32(5);
    for (let i = 0; i < 900; i++) {
      const k = Math.floor(rnd() * rnd() * 120);
      box.add('a', 'INBOX', {
        messageId: `<p${i}@x>`,
        from: { name: `Sénder ${k % 40}`, address: `s${k}@shop.example` },
        dateMs: t - Math.floor(rnd() * 80) * DAY,
        flags: flags({ seen: rnd() < 0.5 }),
        hasList: k % 3 === 0,
      });
    }
    await setChoice({ mode: 'trash' }, { addresses: ['s1@shop.example', 'gone@shop.example'] });
    for (const sort of ['mail', 'neverOpened', 'newest', 'name']) {
      const whole = await list({ sort });
      const paged: string[] = [];
      let cursor: string | null = null;
      do {
        const p: SendersListRes = await list({ sort, limit: 17, cursor });
        paged.push(...p.items.map((i) => i.address));
        cursor = p.nextCursor;
      } while (cursor);
      expect(paged).toEqual(whole.items.map((i) => i.address));
      expect(new Set(paged).size).toBe(whole.total);
    }
    const by = (await list()).items;
    expect([...by].sort((a, b) => b.mail - a.mail).map((i) => i.mail)).toEqual(by.map((i) => i.mail));
    expect((await list({ chip: 'threePlus' })).items.every((i) => i.mail >= 3)).toBe(true);
    expect((await list({ chip: 'neverOpened' })).items.every((i) => i.neverOpened === i.mail)).toBe(true);
    expect((await list({ chip: 'newsletters' })).items.every((i) => i.newsletter)).toBe(true);
    expect((await list({ chip: 'withChoice' })).items.map((i) => [i.address, i.mail > 0])).toEqual([['s1@shop.example', true], ['gone@shop.example', false]]);
    const hit = await list({ query: 'sender 7 S47@' });
    expect(hit.items.map((i) => i.address)).toEqual(by.filter((i) => i.address === 's47@shop.example').map((i) => i.address));
    await expect(list({ cursor: 'x' })).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
  });

  it('knows what the user opened: not "mark all as read", not the app itself, not a \\Seen that follows from that', async () => {
    fresh().addAccount('a');
    const ids = [1, 2, 3, 4, 5].map((i) => box.add('a', 'INBOX', news({ messageId: `<o${i}@x>` })));
    const never = async () => (await list()).items[0]!.neverOpened;
    expect(await never()).toBe(5);
    await box.call('messages.apply', { messageIds: [ids[0]], action: { type: 'markRead', read: true } });
    expect(await never()).toBe(4);
    await box.call('messages.get', { messageId: ids[1] }).catch(() => undefined);
    expect(await never()).toBe(3);
    await box.call('messages.get', { messageId: ids[2], auto: true }).catch(() => undefined);
    expect(await never()).toBe(3);
    await box.call('messages.markAllRead', { scope: { kind: 'unifiedInbox' } });
    expect(await never()).toBe(3);
    // The same mail shows up again, read on the server (moved without a new uid, a rebuilt folder).
    box.add('a', 'Archive', news({ messageId: '<o3@x>', flags: flags({ seen: true }) }));
    expect(await never()).toBe(3);
    // Read on the phone.
    const six = box.add('a', 'INBOX', news({ messageId: '<o6@x>' }));
    const uid = box.engine.ctx.messages.row(six)!.uid;
    box.engine.ctx.messages.applyFlags(box.folder('a', 'INBOX'), [{ uid, flags: flags({ seen: true }) }]);
    expect(await never()).toBe(3);
    expect((await list()).items[0]!.mail).toBe(6);
  });

  it('counts mail that was here before, in steps, and goes on after a restart', async () => {
    fresh().addAccount('a');
    for (let i = 0; i < 300; i++) box.add('a', i % 50 === 0 ? 'Junk' : 'INBOX', news({ messageId: `<f${i}@x>`, flags: flags({ seen: i % 2 === 0 }) }));
    const want = (await list()).items;
    box.db.exec("DELETE FROM sender_mail; DELETE FROM kv WHERE k = 'sender_fill_id_v1'");
    expect((await list()).counting).toEqual({ done: 0, total: 300 });
    const slow = performance.now.bind(performance);
    let extra = 0;
    performance.now = () => slow() + (extra += 25); // every look at the clock costs 25 ms: a step ends after one page
    try {
      expect(box.engine.senders.mail.fillStep()).toBe(true);
      expect((await list()).counting).toEqual({ done: 50, total: 300 });
      const again = offlineMailbox({ now: () => t, db: box.db });
      while (again.engine.senders.mail.fillStep());
      again.engine.ctx.hub.close();
    } finally {
      performance.now = slow;
    }
    const after = await list();
    expect(after.counting).toBeNull();
    expect(after.items).toEqual(want);
  });

  it('a sender scope lists one row per mail', async () => {
    fresh().addAccount('g', { gmail: true });
    box.addAccount('a');
    const inbox = box.add('g', 'INBOX', news({ messageId: '<1@x>', dateMs: t - 1 }));
    box.add('g', 'All Mail', news({ messageId: '<1@x>', dateMs: t - 1 }));
    const label = box.add('g', 'Projects', news({ messageId: '<2@x>', dateMs: t - 2 }));
    box.add('g', 'All Mail', news({ messageId: '<2@x>', dateMs: t - 2 }));
    const archive = box.add('a', 'Archive', news({ messageId: '<3@x>', dateMs: t - 3 }));
    const trash = box.add('a', 'Trash', news({ messageId: '<4@x>', dateMs: t - 4 }));
    box.add('a', 'Junk', news({ messageId: '<5@x>' }));
    const show = async (o: object = {}) =>
      (await box.call<{ items: { id: number }[]; total: number }>('messages.list', { scope: { kind: 'sender', address: 'NEWS@shop.example', ...o }, cursor: null, limit: 50 }));
    expect((await show()).items.map((i) => i.id)).toEqual([inbox, label, archive]);
    expect(await show({ includeTrash: true })).toMatchObject({ total: 4 });
    expect((await show({ includeTrash: true })).items.map((i) => i.id)).toContain(trash);
    const s = await box.call<{ messages: number; selectionId: string }>('selection.create', { scope: { kind: 'sender', address: NEWS }, unreadOnly: false, grouped: false });
    expect(s.messages).toBe(3);
  });
});

describe('choices for the next mail', () => {
  const arrive = async (account: string, o: object = {}) => {
    t += 60_000;
    const id = box.add(account, 'INBOX', news({ messageId: `<at${t}@x>`, dateMs: t, internalMs: t, ...o }));
    await synced(account, [id]);
    return id;
  };

  it('always to Trash: only mail that arrives after the choice, only the Inbox, only this address', async () => {
    fresh().addAccount('a');
    const old = box.add('a', 'INBOX', news({ messageId: '<old@x>' }));
    await synced('a', []);
    await setChoice({ mode: 'trash' });
    await pass();
    expect(roleOf(old)).toBe('inbox');
    const next = await arrive('a');
    const other = await arrive('a', { from: { address: 'news@shop.example.org' } });
    const upper = await arrive('a', { from: { address: 'NEWS@Shop.Example' } });
    // Older mail that is downloaded later (load older, search) did not "arrive".
    const older = await arrive('a', { messageId: '<older@x>', internalMs: t - 40 * DAY, dateMs: t - 40 * DAY });
    t += 1000;
    const filed = box.add('a', 'Projects', news({ messageId: '<filed@x>', internalMs: t }));
    await pass();
    expect([next, other, upper, older, filed, old].map(roleOf)).toEqual(['trash', 'inbox', 'trash', 'inbox', null, 'inbox']);
    expect(await box.call('senderChoice.list')).toMatchObject([{ moved: 2 }]);
    // One entry per sender and day.
    expect((await history()).items).toMatchObject([{ kind: 'auto', address: NEWS, mode: 'trash', count: 2 }]);
    t += DAY;
    await arrive('a');
    expect((await history()).items).toHaveLength(2);
    // It stays unread: "never opened".
    expect(rows().find((r) => r.id === next)!.flag_seen).toBe(0);
  });

  it('never flagged, pinned, snoozed or answered conversations; and never twice', async () => {
    fresh().addAccount('a');
    await synced('a', []);
    await setChoice({ mode: 'trash' });
    t += 1000;
    const flagged = await arrive('a', { flags: flags({ flagged: true }) });
    box.add('a', 'Sent', { messageId: '<mine@x>', from: { address: 'me@a.example' } });
    const reply = await arrive('a', { references: '<mine@x>' });
    const moved = await arrive('a');
    expect([flagged, reply, moved].map(roleOf)).toEqual(['inbox', 'inbox', 'trash']);
    // Brought back by hand: it stays, also when the server gives it a new row.
    await box.call('messages.apply', { messageIds: [moved], action: { type: 'move', destFolderId: box.folder('a', 'INBOX') } });
    await pass();
    expect(roleOf(moved)).toBe('inbox');
    const mid = rows().find((r) => r.id === moved)!.message_id;
    box.engine.ctx.messages.deleteById(moved);
    const again = await arrive('a', { messageId: mid });
    expect(roleOf(again)).toBe('inbox');
    // Mail the user deleted and brought back is left alone too, although no choice ever moved it.
    const mine = box.add('a', 'Trash', news({ messageId: '<t@x>', internalMs: t }));
    await setChoice({ mode: 'newest' });
    await box.call('messages.apply', { messageIds: [mine], action: { type: 'move', destFolderId: box.folder('a', 'INBOX') } });
    await pass();
    expect(roleOf(mine)).toBe('inbox');
  });

  it('keep the newest: per account; the newest stays also when it is flagged or the clocks are equal', async () => {
    fresh().addAccount('a');
    box.addAccount('b');
    const add = (acc: string, n: number, o: object = {}) => box.add(acc, 'INBOX', news({ messageId: `<${acc}${n}@x>`, internalMs: t - n * DAY, dateMs: t - n * DAY, ...o }));
    const a = [add('a', 1, { flags: flags({ flagged: true }) }), add('a', 2), add('a', 3)];
    const b = [add('b', 5), add('b', 5, { messageId: '<b5-2@x>' }), add('b', 9)];
    const filed = box.add('a', 'Archive', news({ messageId: '<z@x>', internalMs: t }));
    await setChoice({ mode: 'newest' });
    await pass();
    expect(a.map(roleOf)).toEqual(['inbox', 'trash', 'trash']);
    expect(b.map(roleOf)).toEqual(['trash', 'inbox', 'trash']);
    expect(roleOf(filed)).toBe('archive');
    const next = await arrive('b');
    await pass();
    expect([b[1]!, next].map(roleOf)).toEqual(['trash', 'inbox']);
    const again = box.state();
    await pass();
    expect(changedIds(again, box.state())).toEqual([]);
  });

  it('after some days: by the time it arrived, not by its date line; every hour while the app runs', async () => {
    fresh().addAccount('a');
    const wrongDate = box.add('a', 'INBOX', news({ messageId: '<w@x>', dateMs: t - 400 * DAY, internalMs: t - DAY }));
    const old = box.add('a', 'INBOX', news({ messageId: '<o@x>', dateMs: t, internalMs: t - 8 * DAY }));
    await setChoice({ mode: 'age', days: 7 });
    await box.engine.senders.tick();
    expect([wrongDate, old].map(roleOf)).toEqual(['inbox', 'trash']);
    t += 7 * DAY;
    box.add('a', 'INBOX', { dateMs: t, internalMs: t }); // the server confirms the date (see "a clock that is wrong")
    await box.engine.senders.tick(true);
    expect(roleOf(wrongDate)).toBe('trash');
  });

  it('stops for someone you write to, until you confirm it', async () => {
    fresh().addAccount('a');
    await synced('a', []);
    await setChoice({ mode: 'trash' });
    t += 1000;
    box.engine.ctx.contacts.recordSent('a', [{ address: NEWS }], null);
    const id = await arrive('a');
    expect(roleOf(id)).toBe('inbox');
    expect(await box.call('senderChoice.list')).toMatchObject([{ paused: true, moved: 0 }]);
    // Forgetting the suggestion does not make them a stranger.
    await box.call('contacts.forget', { address: NEWS });
    expect(await setChoice({ mode: 'trash' })).toMatchObject({ set: [], skipped: [NEWS] });
    expect(await setChoice({ mode: 'trash' }, { personOk: true })).toMatchObject({ set: [{ paused: false, personOk: true }], skipped: [] });
    await pass();
    expect(roleOf(id)).toBe('trash');
    // Own addresses never.
    expect(await setChoice({ mode: 'trash' }, { addresses: ['Me@a.example'], personOk: true })).toMatchObject({ set: [], skipped: ['me@a.example'] });
  });

  it('undo from the History brings the mail back and it stays; remove and restore keep everything', async () => {
    fresh().addAccount('a');
    await synced('a', []);
    await setChoice({ mode: 'trash' });
    const id = await arrive('a');
    const entry = (await history()).items[0]!;
    expect(await box.call('cleanupLog.undo', { id: entry.id })).toEqual({ asked: 1, restored: 1, gone: 0, later: 0, unsure: 0 });
    await pass();
    expect(roleOf(id)).toBe('inbox');
    // The next one starts a new entry: the undone one is closed.
    await arrive('a');
    expect((await history()).items).toMatchObject([{ count: 1, undone: false }, { count: 1, undone: true }]);
    const removed = await box.call<SenderChoice[]>('senderChoice.remove', { addresses: [NEWS] });
    expect(removed).toMatchObject([{ address: NEWS, moved: 2 }]);
    expect(await box.call('senderChoice.list')).toEqual([]);
    await box.call('senderChoice.restore', { choices: removed });
    expect(await box.call('senderChoice.list')).toEqual(removed);
  });
});

describe('the quiet offer', () => {
  const NAMED = (i: number, address = NEWS) => news({ messageId: `<${address}${i}@x>`, from: { name: 'News', address } });
  const del = (...ids: number[]) => box.call<{ undoToken: string }>('messages.apply', { messageIds: ids, action: { type: 'delete' } });
  const offers = () => eventsOf('cleanup:offer');

  it('comes exactly with the third unopened delete, once per sender', async () => {
    fresh().addAccount('a');
    const ids = Array.from({ length: 6 }, (_, i) => box.add('a', 'INBOX', NAMED(i)));
    await box.call('messages.apply', { messageIds: [ids[0]], action: { type: 'markRead', read: true } });
    await del(ids[0]!); // it was read: does not count
    await del(ids[1]!);
    await box.call('messages.apply', { messageIds: [ids[2]], action: { type: 'move', destFolderId: box.folder('a', 'Trash') } }); // dragged
    expect(offers()).toEqual([]);
    await del(ids[3]!);
    expect(offers()).toEqual([{ type: 'cleanup:offer', address: NEWS, name: 'News', count: 3, accountId: 'a' }]);
    t += 2 * 60_000;
    await del(ids[4]!, ids[5]!);
    expect(offers()).toHaveLength(1);
  });

  it('at most one a day; a sender that was not offered because of that can be offered later', async () => {
    fresh().addAccount('a');
    const three = (address: string) => [1, 2, 3].map((i) => box.add('a', 'INBOX', NAMED(i, address)));
    await del(...three('a@x.example'));
    t += 23 * 3_600_000;
    await del(...three('b@x.example'));
    expect(offers()).toMatchObject([{ address: 'a@x.example' }]);
    t += 2 * 3_600_000;
    await del(box.add('a', 'INBOX', NAMED(4, 'b@x.example')));
    expect(offers()).toMatchObject([{ address: 'a@x.example' }, { address: 'b@x.example', count: 4 }]);
  });

  it('counts three ticked mails as one action and takes the sender with most of them; 30 days', async () => {
    fresh().addAccount('a');
    const a = [1, 2].map((i) => box.add('a', 'INBOX', NAMED(i, 'a@x.example')));
    await del(...a);
    t += 31 * DAY;
    await del(box.add('a', 'INBOX', NAMED(3, 'a@x.example')));
    expect(offers()).toEqual([]);
    const b = [1, 2, 3, 4].map((i) => box.add('a', 'INBOX', NAMED(i, 'b@x.example')));
    const c = [1, 2, 3, 4].map((i) => box.add('a', 'INBOX', NAMED(i, 'c@x.example')));
    await del(...b.slice(0, 2), c[0]!);
    await del(b[2]!, ...c.slice(1));
    expect(offers()).toMatchObject([{ address: 'c@x.example', count: 4 }]);
  });

  it('not for clean-up, choices, people, own mail, a sender with a choice, or when it is off', async () => {
    fresh().addAccount('a');
    const three = (address: string) => [1, 2, 3].map((i) => box.add('a', 'INBOX', NAMED(i, address)));
    three('clean@x.example');
    await run({ addresses: ['clean@x.example'] });
    const ana = three('ana@x.example');
    box.engine.ctx.contacts.recordSent('a', [{ address: 'ana@x.example' }], null);
    await del(...ana);
    await del(...three('me@a.example'));
    await setChoice({ mode: 'age', days: 30 }, { addresses: ['has@x.example'] });
    await del(...three('has@x.example'));
    box.settings.offerCleanup = false;
    await del(...three('off@x.example'));
    expect(offers()).toEqual([]);
    box.settings.offerCleanup = true;
    await del(box.add('a', 'INBOX', NAMED(9, 'off@x.example')));
    expect(offers()).toMatchObject([{ address: 'off@x.example', count: 4 }]);
  });

  it('an undo lowers the count; right after the offer it takes the offer back', async () => {
    fresh().addAccount('a');
    const ids = [1, 2, 3, 4].map((i) => box.add('a', 'INBOX', NAMED(i)));
    const first = await del(ids[0]!, ids[1]!);
    await undo(first.undoToken);
    await del(ids[2]!);
    expect(offers()).toEqual([]);
    const second = await del(ids[0]!, ids[1]!);
    expect(offers()).toHaveLength(1);
    await undo(second.undoToken);
    expect(eventsOf('cleanup:offerWithdrawn')).toEqual([{ type: 'cleanup:offerWithdrawn', address: NEWS }]);
    await del(ids[0]!, ids[1]!);
    expect(offers()).toHaveLength(2);
  });

  it('an offer that was taken back does not use up the day: the next sender can be offered', async () => {
    fresh().addAccount('a');
    const three = (address: string) => [1, 2, 3].map((i) => box.add('a', 'INBOX', NAMED(i, address)));
    const first = await del(...three('a@x.example'));
    await undo(first.undoToken);
    await del(...three('b@x.example'));
    expect(offers()).toMatchObject([{ address: 'a@x.example' }, { address: 'b@x.example' }]);
    // This one stays, so the day is used up.
    await del(...three('c@x.example'));
    expect(offers()).toHaveLength(2);
  });

  // It made one offer before ("You deleted 55 messages from ..."). But who empties a list says nothing about a sender.
  it.each([1100, 3])('a "Select all" delete (%i messages) makes no offer, and the offer of that day is still free', async (n) => {
    fresh().addAccount('a');
    for (let i = 0; i < n; i++) box.add('a', 'INBOX', NAMED(i, n === 3 ? NEWS : `s${i % 7}@x.example`));
    const s = await box.call<{ selectionId: string }>('selection.create', { scope: { kind: 'unifiedInbox' }, unreadOnly: false, grouped: false });
    expect(await box.job('selection.apply', { selectionId: s.selectionId, action: { type: 'delete' }, excludeIds: [] })).toMatchObject({ done: n });
    expect(offers()).toEqual([]);
    // Nothing of it was counted: the next two do not make it three.
    const from = n === 3 ? NEWS : 's1@x.example';
    const more = [1, 2, 3].map((i) => box.add('a', 'INBOX', NAMED(5000 + i, from)));
    await del(more[0]!);
    await del(more[1]!);
    expect(offers()).toEqual([]);
    await del(more[2]!);
    expect(offers()).toMatchObject([{ address: from, count: 3 }]);
  });

  it('up to 5 ticked mails count, more in one action do not; the last part of a big action does not either', async () => {
    fresh().addAccount('a');
    const some = (n: number, address: string) => Array.from({ length: n }, (_, i) => box.add('a', 'INBOX', NAMED(i, address)));
    await del(...some(6, 'six@x.example'));
    const rest = some(3, 'rest@x.example');
    await box.call('messages.apply', { messageIds: rest, action: { type: 'delete' }, partOfMore: true });
    const thread = (i: number) => news({ messageId: `<t${i}@x>`, references: i > 0 ? '<t0@x>' : null, from: { name: 'T', address: 'thread@x.example' } });
    for (let i = 0; i < 6; i++) box.add('a', 'INBOX', thread(i));
    const conv = (await box.call<ListConversationsRes>('conversations.list', { scope: { kind: 'unifiedInbox' }, cursor: null, limit: 50 })).items[0]!;
    await box.call('conversations.act', { threadIds: [conv.threadId], scope: { kind: 'unifiedInbox' }, action: { type: 'delete' } });
    expect(rows().filter((r) => r.role === 'trash')).toHaveLength(15);
    expect(offers()).toEqual([]);
    await del(...some(5, 'five@x.example'));
    expect(offers()).toMatchObject([{ address: 'five@x.example', count: 5 }]);
  });
});
