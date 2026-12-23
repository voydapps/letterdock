// Where the check for missing mail (imap/gapCheck.ts), the check of stored rows (imap/rowCheck.ts) and the clean-up
// meet: mail that is found late is new to the user, and a move that is not over is no missing mail.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { activeWaits } from '../../src/engine/imap/newMail';
import { askGapCheck, gapStep, newGapWork, type GapAnswer } from '../../src/engine/imap/gapCheck';
import { rowKey } from '../../src/engine/messages/identity';
import type { AppEvent, CleanupLogRes, CleanupPreview, JobProgress, SenderChoiceValue } from '../../src/shared/ipc';
import { KNOWN_PROVIDERS } from '../../src/shared/providers';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { DEFAULT_PLUGINS, rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer, type SeedMessage } from '../fakes/fakeImapServer';

const DAY = 86_400_000;
const NEWS = 'news@shop.example';
let server: FakeImapServer | null = null;
let h: Harness | null = null;
let acc = '';
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
});

const mail = (subject: string, daysAgo = 0, flags: string[] = []) => {
  const at = new Date(Date.now() - daysAgo * DAY);
  return { raw: rawMessage({ subject, messageId: `<${subject}@x>`, from: `News <${NEWS}>`, date: at }), internaldate: at, flags };
};
const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;
const folder = (path: string) => h!.folderByPath(acc, path).id;
const db = () => h!.engine.ctx.db;
/** Also pinned mail, which the page lists apart. */
const rows = (path: string) =>
  db().prepare('SELECT id, subject FROM message WHERE folder_id = ? AND flag_deleted = 0 ORDER BY uid').all(folder(path)) as { id: number; subject: string }[];
const here = (path: string) => rows(path).map((m) => m.subject).sort();
const on = (path: string) => server!.mailbox(path).messages.map((m) => /Subject: (.*)\r?\n/.exec(String(m.raw))![1]!).sort();
const idOf = (path: string, subject: string) => rows(path).find((m) => m.subject === subject)!.id;
const step = (path = 'INBOX', work = newGapWork()) =>
  h!.engine.sessions.get(acc).run('background', (c) => gapStep(h!.engine.ctx, c, folder(path), () => 90, work));
async function check(path = 'INBOX'): Promise<number> {
  const work = newGapWork();
  let r: GapAnswer;
  while ((r = await step(path, work)) === 'more');
  expect(r).toBe('done');
  return work.found;
}
/** As if an older version had skipped this mail. `known`: it was seen here before, in another folder. */
function lose(subject: string, known = false): void {
  db().prepare('DELETE FROM message WHERE subject = ? AND folder_id = ?').run(subject, folder('INBOX'));
  if (!known) db().prepare('DELETE FROM sender_mail WHERE mid LIKE ?').run(`<${subject}@x>%`);
}
/** `before`: what the server does wrong from its first answer on. */
async function boot(o: FakeImapOptions, account: object = {}, before?: () => void): Promise<void> {
  server = await startFakeImap(o);
  before?.();
  h = await createHarness(server);
  acc = (await h.addAccount(account)).id;
  await waitFor('all folders synced', () => {
    const f = h!.engine.ctx.folders.rowsForAccount(acc).filter((x) => x.role !== 'all');
    return f.length > 5 && f.every((x) => x.uidnext !== null);
  });
  await waitForInboxCursors(h, [acc]);
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
}
const sent = () =>
  waitFor('queue empty', async () => {
    await h!.engine.actions.flush(acc);
    return h!.engine.actions.count(acc) === 0;
  });
let n = 0;
async function clean(o: object = {}): Promise<JobProgress> {
  const jobId = `l${++n}`;
  await call('cleanup.run', { jobId, addresses: [NEWS], includeProtected: false, ...o });
  return waitFor('job finished', () => h!.events.find((e): e is AppEvent & { type: 'job:progress' } => e.type === 'job:progress' && e.jobId === jobId && e.finished));
}
const passAll = () => h!.engine.senders.choices.passAll();

describe('mail that is found late', () => {
  it.each<[string, SenderChoiceValue, string[]]>([
    ['always to Trash', { mode: 'trash' }, ['Late', 'New', 'Old']],
    ['keep only the newest', { mode: 'newest' }, ['Late', 'New']],
    ['to Trash after some days', { mode: 'age', days: 7 }, ['Late', 'New']],
  ])('the choice "%s" leaves it alone, today and later', async (_, choice, left) => {
    await boot({ inbox: [mail('Old', 20), mail('Late', choice.mode === 'trash' ? 0 : 10), mail('New')] });
    lose('Late');
    await call('senderChoice.set', { addresses: [NEWS], choice });
    expect(await check()).toBe(1);
    await passAll();
    await sent();
    expect(here('INBOX')).toEqual(left);
    // Not only for as long as the list of moved mail is kept.
    db().exec('DELETE FROM cleanup_exempt WHERE by_user = 0');
    await passAll();
    expect(here('INBOX')).toEqual(left);
  });

  it.each([false, true])('a clean-up that was counted before does not take it (known from another folder: %s)', async (known) => {
    await boot({ inbox: [mail('One'), mail('Late')] });
    lose('Late', known);
    const p = await call<CleanupPreview>('cleanup.preview', { addresses: [NEWS] });
    expect(p.total).toBe(1);
    await check();
    expect(await clean({ asOf: p.asOf })).toMatchObject({ done: 1, total: 1 });
    expect(here('INBOX')).toEqual(['Late']);
    // The next one shows it, and takes it.
    const next = await call<CleanupPreview>('cleanup.preview', { addresses: [NEWS] });
    expect(next.total).toBe(1);
    expect(await clean({ asOf: next.asOf })).toMatchObject({ done: 1 });
  });
});

const refuse = (uid: number) => server!.refuseMail(uid);

describe('new mail that the server refuses at first (imap/newMail.ts)', () => {
  /** The server lists this mail, and answers every FETCH of it with NO until `allowCommands()`. */
  async function refused(late: SeedMessage = mail('Late')): Promise<void> {
    const uid = server!.mailbox('INBOX').uidnext!;
    refuse(uid);
    server!.deliver('INBOX', late);
    await waitFor('refused', async () => {
      await sync();
      return activeWaits(h!.engine.ctx, folder('INBOX')).has(uid);
    });
    expect(here('INBOX')).not.toContain('Late');
  }
  const sync = () => call('sync.folder', { folderId: folder('INBOX') }).catch(() => undefined);
  const comesIn = () => {
    server!.allowCommands();
    return waitFor('here', async () => {
      await sync();
      return h!.engine.ctx.db.prepare("SELECT 1 FROM message WHERE subject = 'Late'").get() !== undefined;
    });
  };
  /** It was refused so much earlier for the first time. (After some hours a sync asks only once a minute.) */
  function longer(ms: number): void {
    const k = `new_mail:${folder('INBOX')}`;
    const note = JSON.parse(db().prepare('SELECT v FROM kv WHERE k = ?').pluck().get(k) as string) as { waits: Record<string, { since: number; last: number }> };
    for (const w of Object.values(note.waits)) Object.assign(w, { since: w.since - ms, last: Date.now() });
    db().prepare('UPDATE kv SET v = ? WHERE k = ?').run(JSON.stringify(note), k);
  }
  const told = () => h!.eventsOfType('notify:newMail').flatMap((e) => e.messages.map((m) => m.subject));
  const always = () => call('senderChoice.set', { addresses: [NEWS], choice: { mode: 'trash' } });
  /** The mail was seen in the Archive long ago, and another device moves it to the Inbox now. */
  async function bootKnown(late: SeedMessage): Promise<void> {
    await boot({ inbox: [mail('One')], folders: { Archive: [late] } });
    db().prepare('UPDATE sender_mail SET added_ms = 0').run();
    db().prepare("DELETE FROM message WHERE subject = 'Late'").run();
    await server!.expunge('Archive', server!.mailbox('Archive').messages[0]!.uid);
  }

  it('"always to Trash" takes it when it comes in within a day, without a notification', async () => {
    await boot({ inbox: [mail('One')] });
    await always();
    await refused();
    await comesIn();
    await waitFor('in Trash', async () => {
      await h!.engine.actions.flush(acc);
      return on('Trash').join() === 'Late';
    });
    expect(told()).toEqual([]);
  });

  it('after more than a day it is no new mail any more: the choice leaves it alone', async () => {
    await boot({ inbox: [mail('One')] });
    await always();
    await refused();
    longer(DAY + 60_000);
    server!.allowCommands();
    expect(await check()).toBe(1);
    await sync();
    await passAll();
    expect([here('INBOX'), told()]).toEqual([['Late', 'One'], []]);
  });

  it('mail that the user moved to the Inbox on another device stays there, also when it comes in late', async () => {
    const late = mail('Late');
    await bootKnown(late);
    await always();
    await refused(late);
    await comesIn();
    await passAll();
    await sent();
    expect(here('INBOX')).toContain('Late');
  });

  it('a clean-up that was counted before does not take it, also when it was known from another folder', async () => {
    const late = mail('Late');
    await bootKnown(late);
    await refused(late);
    const p = await call<CleanupPreview>('cleanup.preview', { addresses: [NEWS] });
    expect(p.total).toBe(1);
    await comesIn();
    expect(await clean({ asOf: p.asOf })).toMatchObject({ done: 1, total: 1 });
    expect(here('INBOX')).toEqual(['Late']);
  });

  it('found by "search on the server" of a clean-up first: it still gets its rules and its notification', async () => {
    await boot({ inbox: [mail('One')] });
    await refused();
    longer(DAY / 2);
    server!.allowCommands();
    expect(await call('cleanup.searchServer', { jobId: 'look', addresses: [NEWS] })).toMatchObject({ found: 1 });
    expect(here('INBOX')).toEqual(['Late', 'One']);
    await waitFor('announced', async () => {
      await sync();
      return told().length > 0;
    });
    expect(told()).toEqual(['Late']);
  });
});

describe('moves and the check for missing mail', () => {
  it('while a clean-up or its undo is not over, nothing is taken for missing; afterwards nothing is', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    const held = server!.holdCommands(['UID MOVE']);
    const end = await clean();
    expect(end).toMatchObject({ done: 2 });
    await waitFor('the move is with the server', () => held.held() > 0);
    expect(await step()).toBe('later');
    held.release();
    await sent();
    expect([await check(), await check('Trash')]).toEqual([0, 0]);

    server!.loseAnswers(['UID MOVE']);
    await call('messages.undo', { undoToken: end.undoToken });
    if (h!.engine.actions.count(acc) > 0) expect(await step().catch(() => 'later')).toBe('later');
    await sent();
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    expect([await check(), await check('Trash')]).toEqual([0, 0]);
    expect([here('INBOX'), on('INBOX')]).toEqual([['One', 'Two'], ['One', 'Two']]);
    expect((await call<CleanupLogRes>('cleanupLog.list', {})).items[0]).toMatchObject({ asked: 2, restored: 2, unsure: 0 });
  });

  it('a folder with mail that this PC skipped is not deleted; the mail is found instead', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Skipped'), mail('Three')] } });
    await check('Projects');
    db().prepare("DELETE FROM message WHERE subject = 'Skipped'").run();
    await expect(call('folders.delete', { folderId: folder('Projects') })).rejects.toThrow('not seen here yet');
    expect(on('Projects')).toEqual(['One', 'Skipped', 'Three']);
    await waitFor('the folder is back, with all its mail', () => here('Projects').length === 3);
    await waitFor('synced', () => h!.engine.ctx.folders.row(folder('Projects'))!.uidnext !== null);
    // Now the user has seen it.
    await check('Projects');
    await call('folders.delete', { folderId: folder('Projects') });
    await sent();
    expect(server!.raw.getMailbox('Projects')).toBeUndefined();
  });

  it('a folder with mail that the server does not give out is not deleted', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Bad'), mail('Three')] } });
    await check('Projects');
    db().prepare("DELETE FROM message WHERE subject = 'Bad'").run();
    askGapCheck(h!.engine.ctx, h!.engine.ctx.folders.row(folder('Projects'))!);
    refuse(2);
    // After some tries the check goes on without it.
    await waitFor('left out', () => check('Projects').then(() => true, () => false));
    expect(here('Projects')).toEqual(['One', 'Three']);
    await expect(call('folders.delete', { folderId: folder('Projects') })).rejects.toThrow(/not seen here yet.*website of your mail provider/);
    expect(on('Projects')).toEqual(['Bad', 'One', 'Three']);
  });

  it('mail that could not be read again after a move is looked for at the next check', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    await check();
    const row = h!.engine.ctx.messages.row(idOf('INBOX', 'One'))!;
    const open = () => (JSON.parse(db().prepare('SELECT v FROM kv WHERE k = ?').pluck().get(`gap_check:${folder('INBOX')}`) as string) as { open?: boolean }).open;
    expect(open()).toBeUndefined();
    await call('system.networkChanged', { online: false });
    await waitFor('offline', () => h!.engine.sessions.statuses()[0]?.state === 'offline');
    db().prepare('DELETE FROM message WHERE id = ?').run(row.id);
    const f = h!.engine.ctx.folders.row(folder('INBOX'))!;
    (h!.engine.actions as unknown as { fetchAgain(f: object, m: object): void }).fetchAgain(f, { accountId: acc, mid: row.message_id, key: rowKey(row), date: row.date_ms, size: row.size });
    await waitFor('written down', () => open() === true);
    askGapCheck(h!.engine.ctx, f); // (twice is fine)
    await call('system.networkChanged', { online: true });
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    expect(await check()).toBe(1);
    expect(here('INBOX')).toEqual(['One', 'Two']);
  });

  it.each(['first', 'last'])('of two mails that look the same the pinned one (%s) stays when the folder is rebuilt and the other one is on its way', async (which) => {
    const twin = mail('Twin');
    await boot({ inbox: [twin, mail('Old'), twin] });
    const twins = rows('INBOX').filter((m) => m.subject === 'Twin').map((m) => m.id);
    const [stays, goes] = which === 'first' ? twins : twins.reverse();
    db().prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(stays!);
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000 });
    await call('messages.apply', { messageIds: [goes!], action: { type: 'delete' } });
    const again = server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw), flags: [] }));
    server!.resetMailbox('INBOX', again);
    await h!.engine.sessions.get(acc).syncFolderById(folder('INBOX'));
    expect(here('INBOX')).toEqual(['Old', 'Twin']);
    expect(h!.engine.ctx.messages.row(stays!)).toMatchObject({ pinned_at: 5, folder_id: folder('INBOX') });
    server!.allowCommands();
    await sent();
    await h!.engine.sessions.get(acc).syncFolderById(folder('INBOX'));
    expect([on('INBOX'), on('Trash')]).toEqual([['Old', 'Twin'], ['Twin']]);
    expect(here('INBOX')).toEqual(['Old', 'Twin']);
    expect(h!.engine.ctx.messages.row(stays!)).toMatchObject({ pinned_at: 5, folder_id: folder('INBOX') });
  });
});

describe('a folder is deleted before its check for missing mail ever ended', () => {
  const note = () => JSON.parse((db().prepare('SELECT v FROM kv WHERE k = ?').pluck().get(`gap_check:${folder('Projects')}`) as string | undefined) ?? '{}') as { at?: number; want?: string };
  const remove = () => {
    expect(note().at ?? 0).toBe(0);
    return call('folders.delete', { folderId: folder('Projects') });
  };
  const stays = async (left: string[]) => {
    await expect(remove()).rejects.toThrow('not seen here yet');
    expect(on('Projects')).toEqual(left);
  };
  const three = () => ({ folders: { Projects: [mail('One'), mail('Bad'), mail('Three')] } });
  const skipped = () => db().prepare("DELETE FROM message WHERE subject = 'Bad'").run();
  const sync = () => call('sync.folder', { folderId: folder('Projects') });

  it('mail that was refused in the first sync keeps it', async () => {
    await boot(three(), {}, () => refuse(2));
    expect(here('Projects')).toEqual(['One', 'Three']);
    await stays(['Bad', 'One', 'Three']);
  });

  it('that mail is written down, so it still counts when it is older than the window', async () => {
    await boot(three(), {}, () => refuse(2));
    expect(note()).toMatchObject({ at: 0, want: '2' });
  });

  it.each([0, 200])('new mail that is refused keeps it, also mail that is %s days old', async (days) => {
    await boot({ folders: { Projects: [mail('Ancient', 300), mail('One')] } });
    refuse(3);
    server!.deliver('Projects', mail('Late', days));
    await waitFor('refused', async () => {
      await sync();
      return activeWaits(h!.engine.ctx, folder('Projects')).has(3);
    });
    await stays(['Ancient', 'Late', 'One']);
  });

  it('mail that an older version skipped keeps it: before the check, when the check fails, and when it has to wait', async () => {
    await boot({ ...three(), inbox: [mail('Busy')] });
    skipped();
    await stays(['Bad', 'One', 'Three']);

    await waitFor('the folder is back', () => here('Projects').length === 3);
    await waitFor('synced', () => h!.engine.ctx.folders.row(folder('Projects'))!.uidnext !== null);
    skipped();
    refuse(2);
    await expect(step('Projects')).rejects.toThrow();
    await stays(['Bad', 'One', 'Three']);

    server!.allowCommands();
    await waitFor('the folder is back again', () => h!.engine.ctx.folders.rowByPath(acc, 'Projects')?.uidnext != null);
    await waitFor('with all its mail', () => sync().then(() => here('Projects').length === 3));
    skipped();
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000 });
    await call('messages.apply', { messageIds: [idOf('INBOX', 'Busy')], action: { type: 'delete' } });
    await waitFor('the move waits', () => [...h!.engine.actions.queue.moveOps()].some((o) => o.attempts > 0));
    expect(await step('Projects')).toBe('later');
    await stays(['Bad', 'One', 'Three']);
  });

  it('new mail that was refused and then forgotten, because the app was closed for days, still counts', async () => {
    await boot({ folders: { Projects: [mail('Ancient', 300), mail('One')] } });
    refuse(3);
    server!.deliver('Projects', mail('Late', 200));
    const waits = () => activeWaits(h!.engine.ctx, folder('Projects'));
    await waitFor('refused', () => sync().then(() => waits().has(3)));
    db().prepare("UPDATE kv SET v = replace(v, '\"since\":', '\"since\":1, \"x\":') WHERE k = ?").run(`new_mail:${folder('Projects')}`);
    server!.allowCommands();
    refuse(4);
    server!.deliver('Projects', mail('Later'));
    await waitFor('refused too', () => sync().then(() => waits().has(4)));
    expect([...waits()]).toEqual([4]);
    server!.allowCommands();
    await waitFor('here', () => sync().then(() => here('Projects').includes('Later')));
    expect(here('Projects')).toEqual(['Later', 'One']);
    await stays(['Ancient', 'Late', 'Later', 'One']);
  });

  it('a check by an older version did not say which mail was refused: it keeps the folder', async () => {
    await boot(three());
    await check('Projects');
    skipped();
    const old = { ...note(), left: '2' } as { unseen?: string };
    delete old.unseen;
    db().prepare('UPDATE kv SET v = ? WHERE k = ?').run(JSON.stringify(old), `gap_check:${folder('Projects')}`);
    await expect(call('folders.delete', { folderId: folder('Projects') })).rejects.toThrow('not seen here yet');
    expect(on('Projects')).toEqual(['Bad', 'One', 'Three']);
  });

  it('older mail that is not downloaded does not keep it, whatever its number is', async () => {
    await boot({ folders: { Projects: [mail('Ancient', 300), mail('One'), mail('Moved here', 200), mail('Two')] } });
    expect(here('Projects')).toEqual(['One', 'Two']);
    await remove();
    await sent();
    expect(server!.raw.getMailbox('Projects')).toBeUndefined();
  });

  it('a server that does not tell UIDNEXT is asked for new mail', async () => {
    await boot(three(), {}, () => server!.leaveOut('UIDNEXT'));
    server!.deliver('Projects', mail('New'));
    await stays(['Bad', 'New', 'One', 'Three']);
  });

  it.each(['seen', 'here'])('a delete that an older version left in the queue (no "%s") does nothing', async (lacks) => {
    await boot(three());
    await call('system.networkChanged', { online: false });
    await waitFor('offline', () => h!.engine.sessions.statuses()[0]?.state === 'offline');
    await remove();
    const [op] = h!.engine.actions.queue.folderOps(acc);
    const p = op!.p as { seen?: { here?: unknown } };
    if (lacks === 'seen') delete p.seen;
    else delete p.seen!.here;
    await call('system.networkChanged', { online: true });
    await sent();
    expect(on('Projects')).toEqual(['Bad', 'One', 'Three']);
    expect(h!.eventsOfType('folder:conflict')).toMatchObject([{ op: 'delete', reason: 'notChecked' }]);
  });

  it('a server without UIDVALIDITY: the text says why it cannot be deleted', async () => {
    await boot(three(), {}, () => server!.leaveOut('UIDVALIDITY'));
    await expect(remove()).rejects.toThrow('cannot check');
    expect(on('Projects')).toEqual(['Bad', 'One', 'Three']);
    expect(h!.eventsOfType('folder:conflict')).toMatchObject([{ op: 'delete', reason: 'notChecked' }]);
  });
});

describe('a mail in Trash that was not shown while a move waited, and that is older than the "keep mail" days', () => {
  const twin = mail('Old', 200);
  async function old(o: FakeImapOptions): Promise<void> {
    await boot({ inbox: [twin, mail('Two')], ...o }, { syncDays: 365 });
    await waitFor('both are here', () => here('INBOX').length === 2);
    db().prepare('UPDATE folder SET history_complete = 0, oldest_synced_uid = 1').run();
  }
  /** As after a restart: what was only planned is not done. */
  const forget = () => ((h!.engine.actions as unknown as { fetchNow(): void }).fetchNow = () => undefined);
  const trash = () => h!.engine.sessions.get(acc).syncFolderById(folder('Trash'));

  it('the first one stays in the end: the copy is found by the next check', async () => {
    await old({ plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE') });
    server!.rejectNext(['UID STORE', 'UID EXPUNGE'], { code: 'INUSE', times: 1e6 });
    await call('messages.apply', { messageIds: [idOf('INBOX', 'Old')], action: { type: 'delete' } });
    await h!.engine.actions.drain();
    await trash();
    expect([on('Trash'), here('Trash')]).toEqual([['Old'], ['Old']]);
    forget();
    server!.allowCommands();
    server!.rejectNext(['UID STORE', 'UID EXPUNGE'], { code: 'NOPERM', times: 1e6 });
    await sent();
    server!.allowCommands();
    expect([here('INBOX'), here('Trash')]).toEqual([['Old', 'Two'], []]);
    await check('Trash');
    expect(here('Trash')).toEqual(['Old']);
  });

  it('it was another one that is the same: both are shown', async () => {
    await old({});
    server!.dropOnCommands(['UID MOVE']);
    await call('messages.apply', { messageIds: [idOf('INBOX', 'Old')], action: { type: 'delete' } });
    await waitFor('sent, no answer', () => {
      const [op] = h!.engine.actions.queue.forAccount(acc);
      return op?.kind === 'move' && op.p.sent !== undefined && !op.inFlight;
    });
    const hold = server!.holdCommands(['UID MOVE']);
    server!.deliver('Trash', twin);
    await waitFor('seen', async () => {
      await trash().catch(() => undefined);
      const [op] = h!.engine.actions.queue.forAccount(acc);
      return op?.kind === 'move' && op.p.sent?.copy !== undefined;
    });
    hold.release();
    server!.allowCommands();
    await sent();
    await h!.engine.actions.drain();
    expect(on('Trash')).toEqual(['Old', 'Old']);
    await check('Trash');
    expect(here('Trash')).toEqual(['Old', 'Old']);
  });
});

describe('a folder change after one that was refused offline', () => {
  const offline = async () => {
    await call('system.networkChanged', { online: false });
    await waitFor('offline', () => h!.engine.sessions.statuses()[0]?.state === 'offline');
  };
  const online = async () => {
    await call('system.networkChanged', { online: true });
    await sent();
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    expect(h!.eventsOfType('folder:conflict')).toHaveLength(1);
  };

  it('delete: the second one works, and nothing old is said', async () => {
    await boot({ folders: { Projects: [mail('One')] } });
    await offline();
    await call('folders.delete', { folderId: folder('Projects') });
    server!.deliver('Projects', mail('New'));
    await online();
    // (Its first sync is over too: before that Letterdock does not know what is seen, and keeps the folder.)
    await waitFor('the folder is back', () => here('Projects').length === 2 && h!.engine.ctx.folders.syncState(folder('Projects'))?.uidnext != null);
    await call('folders.delete', { folderId: folder('Projects') });
    expect(server!.raw.getMailbox('Projects')).toBeUndefined();
  });

  it('rename and Empty Trash: the same', async () => {
    await boot({ folders: { Projects: [], Trash: [mail('Old')] } });
    await offline();
    await call('folders.rename', { folderId: folder('Projects'), newName: 'Work' });
    server!.rejectCommands(['RENAME']);
    await online();
    server!.allowCommands();
    await call('folders.rename', { folderId: folder('Projects'), newName: 'Work' });
    expect(server!.raw.getMailbox('Work')).toBeDefined();
    h!.events.length = 0;
    await offline();
    await call('folders.empty', { folderId: folder('Trash') });
    server!.rejectCommands(['UID STORE']);
    await online();
    server!.allowCommands();
    await call('folders.empty', { folderId: folder('Trash') });
    expect(on('Trash')).toEqual([]);
  });

  it('renamed and deleted before it was sent: a refusal reaches the caller', async () => {
    await boot({ folders: { Projects: [mail('One')] } });
    server!.deliver('Projects', mail('New'));
    // (The rename still waits: a folder change before it is held.)
    h!.engine.actions.queue.addRaw(acc, 'folderRename', { folderId: folder('Projects'), fromPath: 'Projects', toPath: 'Work' });
    h!.engine.ctx.folders.renamePath(acc, 'Projects', 'Work', '/');
    await expect(call('folders.delete', { folderId: folder('Work') })).rejects.toThrow('not seen here yet');
    expect(on('Projects')).toEqual(['New', 'One']);
  });
});

describe('a server without UIDVALIDITY', () => {
  const told = () => h!.eventsOfType('notify:newMail').flatMap((e) => e.messages.map((m) => m.subject));
  const sync = () => h!.engine.sessions.get(acc).syncFolderById(folder('INBOX'));

  it('new mail is announced once, and mail that was there before is not', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] }, {}, () => server!.leaveOut('UIDVALIDITY'));
    await sync();
    lose('One'); // (it comes back, and it is not new)
    await sync();
    expect([here('INBOX'), told()]).toEqual([['One', 'Two'], []]);
    server!.deliver('INBOX', mail('New'));
    await sync();
    await sync();
    expect(told()).toEqual(['New']);
    // The folder was rebuilt: the same mail has other numbers. That is no new mail.
    server!.resetMailbox('INBOX', ['x', 'y', 'New', 'Two', 'One'].map((s) => mail(s, s.length === 1 ? 5 : 0)));
    await sync();
    expect(here('INBOX')).toEqual(['New', 'One', 'Two', 'x', 'y']);
    expect(told()).toEqual(['New']);
  });

  it('a choice for the sender is applied to new mail', async () => {
    await boot({ inbox: [mail('One')] }, {}, () => server!.leaveOut('UIDVALIDITY'));
    await call('senderChoice.set', { addresses: [NEWS], choice: { mode: 'trash' } });
    server!.deliver('INBOX', mail('New'));
    await sync();
    await waitFor('moved', () => on('Trash').includes('New'));
    expect([on('INBOX'), told()]).toEqual([['One'], []]);
  });
});

describe('a folder that is never synced (All Mail)', () => {
  // For the engine this server is Gmail.
  const gmail = KNOWN_PROVIDERS.find((p) => p.id === 'gmail')!;
  beforeEach(() => void KNOWN_PROVIDERS.push({ ...gmail, imap: { ...gmail.imap, host: '127.0.0.1' } }));
  afterEach(() => void KNOWN_PROVIDERS.pop());

  it.each([false, true])('a pinned mail from a search keeps its pin and gets its new number when the folder was rebuilt (connection lost: %s)', async (lost) => {
    const rest = [mail('Three'), mail('Two'), mail('One')];
    await boot({ gmailLayout: true, omitFolders: ['Archive'], folders: { 'All Mail': [mail('One'), mail('Two'), mail('Three')] } }, { email: 'me@gmail.com' });
    expect(h!.engine.ctx.folders.row(folder('All Mail'))!.uidnext).toBeNull();
    const search = () => call('search.server', { query: 'from:news' }).catch(() => undefined);
    await search();
    await waitFor('found', () => here('All Mail').length === 3);
    const id = idOf('All Mail', 'One');
    db().prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(id);
    server!.resetMailbox('All Mail', rest);
    if (lost) server!.dropConnections();
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    await waitFor('found again', async () => {
      await search();
      return here('All Mail').length === 3 && h!.engine.ctx.folders.row(folder('All Mail'))!.uidvalidity! > 1000;
    });
    const row = h!.engine.ctx.messages.row(id)!;
    expect(row).toMatchObject({ pinned_at: 5, subject: 'One' });
    const real = server!.mailbox('All Mail');
    expect(String(real.messages.find((m) => m.uid === row.uid)!.raw)).toContain('Subject: One');
    expect(h!.engine.ctx.folders.row(folder('All Mail'))!.uidvalidity).toBe(Number((real as unknown as { uidvalidity: number }).uidvalidity));
  });
});
