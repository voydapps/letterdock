// A move between "sent" and "answered", a folder that was rebuilt or deleted, a second device: undo, the
// History and the rows here must say what is true on the server, and no mail may be lost.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { notBackNow } from '../../src/engine/messages/actionService';
import { Resting } from '../../src/engine/messages/heldOps';
import type { AppEvent, ApplyActionRes, CleanupLogRes, CleanupUndoRes, JobProgress, UndoRes } from '../../src/shared/ipc';
import { remember } from '../../src/engine/messages/identity';
import { createHarness, reuseIds, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { DEFAULT_PLUGINS, rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer, type SeedMessage } from '../fakes/fakeImapServer';

const NEWS = 'news@shop.example';
let server: FakeImapServer | null = null;
let h: Harness | null = null;
let acc = '';
const dirs: string[] = [];
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

let clock = Date.now() - 3_600_000;
const mail = (subject: string, o: { flags?: string[]; id?: string | null; from?: string } = {}) => {
  const raw = rawMessage({ subject, messageId: o.id ?? `<${subject.replace(/\W/g, '')}@x>`, from: o.from ?? `News <${NEWS}>`, date: new Date((clock += 1000)) });
  return { raw: o.id === null ? raw.replace(/^Message-ID:.*\r\n/im, '') : raw, flags: o.flags ?? [] };
};
const subjectOf = (raw: unknown) => /Subject: (.*)\r?\n/.exec(String(raw))![1]!;
const on = (path: string) => (server!.raw.getMailbox(path)?.messages ?? []).map((m) => subjectOf(m.raw)).sort();
const exists = (path: string) => server!.raw.getMailbox(path) !== undefined;
const uidOn = (path: string, subject: string) => server!.mailbox(path).messages.find((m) => subjectOf(m.raw) === subject)!.uid;
const flagsOn = (path: string, subject: string) => server!.mailbox(path).messages.find((m) => subjectOf(m.raw) === subject)!.flags;
const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;
const folder = (path: string) => h!.folderByPath(acc, path).id;
const rows = (path: string) => h!.folderMessages(folder(path));
const here = (path: string) => rows(path).map((m) => m.subject).sort();
const idOf = (path: string, subject: string) => rows(path).find((m) => m.subject === subject)!.id;
const act = (ids: number[], action: object) => call<{ undoToken?: string }>('messages.apply', { messageIds: ids, action });
const undo = (undoToken?: string) => call<UndoRes>('messages.undo', { undoToken });
const history = async () => (await call<CleanupLogRes>('cleanupLog.list', {})).items;
const undoLog = (id?: number) => call<CleanupUndoRes>('cleanupLog.undo', { id });
const count = () => h!.engine.actions.count(acc);
const state = () => h!.engine.sessions.statuses()[0]?.state;
const sync = (path: string) => h!.engine.sessions.get(acc).syncFolderById(folder(path));

async function ready(): Promise<void> {
  await waitFor('all folders synced', () => {
    const f = h!.engine.ctx.folders.rowsForAccount(acc);
    return f.length > 5 && f.every((x) => x.uidvalidity !== null);
  });
  await waitForInboxCursors(h!, [acc]);
  await waitFor('online', () => state() === 'online');
}
async function boot(o: FakeImapOptions, ho: HarnessOptions = {}): Promise<void> {
  server = await startFakeImap(o);
  h = await createHarness(server, ho);
  acc = (await h.addAccount()).id;
  await ready();
}
const offline = async () => {
  await call('system.networkChanged', { online: false });
  await waitFor('offline', () => state() === 'offline');
};
const online = async () => {
  await call('system.networkChanged', { online: true });
  await waitFor('online', () => state() === 'online' || state() === 'syncing');
};
const sent = () =>
  waitFor('queue empty', async () => {
    await h!.engine.actions.flush(acc);
    return count() === 0;
  });
let n = 0;
async function clean(o: object = {}): Promise<JobProgress> {
  const jobId = `m${++n}`;
  await call('cleanup.run', { jobId, addresses: [NEWS], includeProtected: false, ...o });
  return waitFor('job finished', () => h!.events.find((e): e is AppEvent & { type: 'job:progress' } => e.type === 'job:progress' && e.jobId === jobId && e.finished));
}
/** Every row here has the number that the same mail has on the server. */
function rowsAreTrue(path: string): void {
  const server_ = new Map(server!.mailbox(path).messages.map((m) => [m.uid, subjectOf(m.raw)]));
  for (const m of rows(path)) {
    const uid = h!.engine.ctx.messages.row(m.id)!.uid;
    if (uid > 0) expect([uid, server_.get(uid)]).toEqual([uid, m.subject]);
  }
}
const conflicts = () => h!.eventsOfType('folder:conflict').map((e) => [e.op, e.folderName]);

describe('a folder that is deleted while moves out of it wait', () => {
  it('mail flagged on the phone goes to Trash; it does not die with its folder', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two'), mail('Three')] } });
    await offline();
    expect(await clean()).toMatchObject({ done: 3 });
    await call('folders.delete', { folderId: folder('Projects') });
    await server!.setFlags('Projects', uidOn('Projects', 'Two'), { add: ['\\Flagged'] });
    await online();
    await sent();
    expect(on('Trash')).toEqual(['One', 'Three', 'Two']);
    expect(exists('Projects')).toBe(false);
    await waitFor('here too', () => here('Trash').length === 3);
    expect((await history())[0]).toMatchObject({ count: 3 });
  });

  it('a refused move keeps the folder: it comes back with the mail, and the user is told', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    await offline();
    await act([idOf('Projects', 'One')], { type: 'move', destFolderId: folder('Archive') });
    await call('folders.delete', { folderId: folder('Projects') });
    server!.rejectCommands(['UID MOVE']);
    await online();
    await sent();
    expect(on('Projects')).toEqual(['One', 'Two']);
    expect(conflicts()).toEqual([['delete', 'Projects']]);
    await waitFor('the folder is back', () => here('Projects').length === 2);
    expect(here('Archive')).toEqual([]);
    // (Its row is gone with the folder; the notice has its subject all the same.)
    expect(h!.eventsOfType('action:failed').map((e) => e.messageIds.map((id) => e.subjects?.[id]))).toEqual([['One']]);
    rowsAreTrue('Projects');
  });

  it('Empty Trash does not delete mail that the user took out before, when the server refused that move', async () => {
    await boot({ folders: { Trash: [mail('Back'), mail('Gone')] } });
    await offline();
    await act([idOf('Trash', 'Back')], { type: 'move', destFolderId: folder('INBOX') });
    await call('folders.empty', { folderId: folder('Trash') });
    server!.rejectCommands(['UID MOVE']);
    await online();
    await sent();
    expect(on('Trash')).toEqual(['Back']);
    await waitFor('shown again', () => here('Trash').length === 1);
    expect(here('Trash')).toEqual(['Back']);
  });

  it('mail that came into the folder unseen keeps it alive', async () => {
    await boot({ folders: { Projects: [mail('One')] } });
    await offline();
    await call('folders.delete', { folderId: folder('Projects') });
    server!.deliver('Projects', mail('Unseen'));
    await online();
    await sent();
    expect(on('Projects')).toEqual(['One', 'Unseen']);
    expect(conflicts()).toEqual([['delete', 'Projects']]);
    await waitFor('the folder is back', () => here('Projects').length === 2);
  });

  it('the row id of the deleted folder is given to a new folder: the move still comes from the old one', async () => {
    await boot({ folders: { Projects: [mail('One')] } });
    await server!.withClient((c) => c.mailboxCreate('Zed'));
    server!.deliver('Zed', mail('Z'));
    await h!.engine.sessions.get(acc).discoverFolders();
    await sync('Zed');
    await offline();
    const old = folder('Zed');
    await act([idOf('Zed', 'Z')], { type: 'move', destFolderId: folder('Archive') });
    await call('folders.delete', { folderId: old });
    reuseIds(h!);
    await call('folders.create', { accountId: acc, name: 'Fresh', parentPath: null });
    expect(folder('Fresh')).toBe(old);
    await online();
    await sent();
    expect(on('Archive')).toEqual(['Z']);
    expect(exists('Zed')).toBe(false);
  });

  it('undo after the folder was deleted: the mail comes back to the Inbox and is alive on the server', async () => {
    await boot({ folders: { Projects: [mail('One')] } });
    await offline();
    const { undoToken } = await act([idOf('Projects', 'One')], { type: 'delete' });
    await call('folders.delete', { folderId: folder('Projects') });
    expect((await undo(undoToken)).restored).toHaveLength(1);
    expect(here('INBOX')).toEqual(['One']);
    await online();
    await sent();
    expect(on('INBOX')).toEqual(['One']);
    expect(on('Trash')).toEqual([]);
    expect(exists('Projects')).toBe(false);
  });

  it('the folder a mail was moved to is deleted when the server may have the mail there already', async () => {
    await boot({ inbox: [mail('One')] });
    server!.loseAnswers(['UID MOVE']);
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Projects') });
    await waitFor('the server has it', () => on('Projects').length === 1);
    await offline();
    await call('folders.delete', { folderId: folder('Projects') });
    await online();
    await sent();
    expect([...on('INBOX'), ...on('Trash')]).toEqual(['One']);
  });

  it('a folder deleted on another device leaves no ghost row, and the History does not count its mail', async () => {
    await boot({ inbox: [mail('Stay')], folders: { Projects: [mail('One')] } });
    await offline();
    await clean();
    await server!.withClient((c) => c.mailboxDelete('Projects'));
    await online();
    await sent();
    await waitFor('the list is read again', async () => {
      await h!.engine.sessions.get(acc).discoverFolders();
      return h!.engine.ctx.folders.rowByPath(acc, 'Projects') === null;
    });
    await waitFor('no ghost', () => !here('Trash').includes('One'));
    expect(on('Trash')).toEqual(['Stay']);
    expect((await history())[0]).toMatchObject({ count: 1 });
  });
});

describe('a folder that is renamed or made offline, cleaned up and deleted', () => {
  const rename = (path: string, newName: string) => call('folders.rename', { folderId: folder(path), newName });
  const create = (name: string, parentPath: string | null = null) => call('folders.create', { accountId: acc, name, parentPath });
  const remove = (path: string) => call('folders.delete', { folderId: folder(path) });
  const three = () => boot({ inbox: [mail('In')], folders: { Projects: [mail('One'), mail('Two'), mail('Person', { from: 'bob@x.example' })] } });

  it.each(['Fresh', 'Projects'])('renamed, cleaned up, another one made (%s), deleted: it is gone, the mail is in Trash', async (made) => {
    await three();
    await offline();
    await rename('Projects', 'Moved');
    await clean();
    await create(made);
    await remove('Moved');
    await online();
    await sent();
    expect(on('Trash')).toEqual(['In', 'One', 'Two']);
    expect([exists('Moved'), exists('Projects'), exists(made)]).toEqual([false, made === 'Projects', true]);
    expect(on(made)).toEqual([]);
    expect(conflicts()).toEqual([]);
  });

  it('a move out of it that waited since before the rename still finds it', async () => {
    await three();
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1 });
    await offline();
    await act([idOf('Projects', 'One')], { type: 'move', destFolderId: folder('Archive') });
    await rename('Projects', 'Moved');
    await act([idOf('Moved', 'Two')], { type: 'move', destFolderId: folder('INBOX') });
    await create('Fresh');
    await remove('Moved');
    await online();
    await sent();
    expect([on('Archive'), on('INBOX'), exists('Moved'), exists('Projects')]).toEqual([['One'], ['In', 'Two'], false, false]);
  });

  it('the server does not rename it: it is deleted under its old name', async () => {
    await three();
    server!.rejectCommands(['RENAME']);
    await offline();
    await rename('Projects', 'Moved');
    await clean();
    await create('Fresh');
    await remove('Moved');
    await online();
    await sent();
    expect([on('Trash'), exists('Projects'), exists('Moved'), exists('Fresh')]).toEqual([['In', 'One', 'Two'], false, false, true]);
  });

  it('the answer to the rename is lost: nothing is lost with the folder', async () => {
    await three();
    server!.loseAnswers(['RENAME']);
    await offline();
    await rename('Projects', 'Moved');
    await clean();
    await create('Fresh');
    await remove('Moved');
    await online();
    await sent();
    expect([on('Trash'), exists('Projects'), exists('Moved')]).toEqual([['In', 'One', 'Two'], false, false]);
  });

  // "Projects" was made since: the rename has to go first. "Fresh" has nothing to do with it: no rename is sent.
  it.each([['Projects', 'Moved'], ['Fresh', 'Projects']])('a mail that could not come out of it keeps it, also when the rename comes after that move (then: %s)', async (made, name) => {
    await three();
    server!.rejectNext(['UID MOVE'], { times: 1, text: 'No.' });
    await offline();
    await act([idOf('Projects', 'One')], { type: 'move', destFolderId: folder('Archive') });
    await rename('Projects', 'Moved');
    await create(made);
    await remove('Moved');
    await online();
    await sent();
    expect(on(name)).toEqual(['One', 'Person', 'Two']);
    expect(conflicts()).toEqual([['delete', name]]);
    await waitFor('it is back', () => h!.engine.ctx.folders.rowByPath(acc, name) !== null && here(name).length === 3);
  });

  it('made, filled, cleaned up and deleted: the server never sees it', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    await offline();
    await create('Fresh');
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Fresh') });
    const end = await clean();
    expect(end).toMatchObject({ done: 2 });
    await remove('Fresh');
    await online();
    await sent();
    expect([on('INBOX'), on('Trash'), exists('Fresh')]).toEqual([[], ['One', 'Two'], false]);
    expect((await history())[0]).toMatchObject({ count: 2 });
    expect((await undoLog(end.logId)).restored).toBe(2);
    await sent();
    expect(on('INBOX')).toEqual(['One', 'Two']);
  });

  it('mail from Trash goes into a new folder, is cleaned up, and the folder is deleted: it stays in Trash', async () => {
    await boot({ folders: { Trash: [mail('One')] } });
    await offline();
    await create('Fresh');
    await act([idOf('Trash', 'One')], { type: 'move', destFolderId: folder('Fresh') });
    await clean();
    await remove('Fresh');
    expect(here('Trash')).toEqual(['One']);
    await online();
    await sent();
    expect([on('Trash'), exists('Fresh')]).toEqual([['One'], false]);
    rowsAreTrue('Trash');
  });
});

describe('a folder that was rebuilt while a move waits', () => {
  const later = () => server!.rejectNext(['UID MOVE'], { times: 1000, code: 'UNAVAILABLE', text: 'try again later' });
  async function waitingMove(o: { reject?: boolean } = {}) {
    await boot({ inbox: [mail('One'), mail('Two'), mail('Three')] });
    later();
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'delete' });
    await h!.engine.actions.drain();
    expect(count()).toBe(1);
    // "New" has the number that "One" had.
    const box = server!.mailbox('INBOX').messages.map((m) => ({ raw: m.raw }));
    server!.resetMailbox('INBOX', [mail('New'), box[1]!, box[0]!, box[2]!]);
    await sync('INBOX');
    server!.allowCommands();
    if (o.reject) server!.rejectCommands(['UID MOVE']);
    return undoToken;
  }

  it('undo does not put the row on the number of another mail', async () => {
    const token = await waitingMove();
    expect((await undo(token)).restored).toHaveLength(1);
    await waitFor('all here', () => here('INBOX').length === 4);
    rowsAreTrue('INBOX');
    await sent();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect(on('Trash')).toEqual(['One']);
    expect(on('INBOX')).toEqual(['New', 'Three', 'Two']);
  });

  it('a refused move does not either', async () => {
    await waitingMove({ reject: true });
    await sent();
    await waitFor('all here', () => here('INBOX').length === 4);
    rowsAreTrue('INBOX');
  });

  it('a move that worked removes the old row, not the mail that has its number now', async () => {
    await waitingMove();
    await sent();
    expect(on('Trash')).toEqual(['One']);
    expect(here('INBOX')).toEqual(['New', 'Three', 'Two']);
    rowsAreTrue('INBOX');
  });
});

describe('mail is looked for, and the server does not give out one of the mails there', () => {
  const failed = () => h!.eventsOfType('action:failed');
  /** The folder has other numbers now, and this mail cannot be read any more. */
  const rebuiltWithBad = (path: string, bad: string) => {
    const box = server!.mailbox(path).messages.map((m) => ({ raw: String(m.raw) }));
    server!.resetMailbox(path, [mail('First'), ...box.reverse()]);
    server!.refuseMail(uidOn(path, bad));
  };

  it('a few: the others are moved, and so is the bad one, because its Message-ID is enough', async () => {
    await boot({ inbox: [mail('One'), mail('Bad'), mail('Three')] });
    await offline();
    await act(rows('INBOX').map((m) => m.id), { type: 'delete' });
    rebuiltWithBad('INBOX', 'Bad');
    await online();
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['First'], ['Bad', 'One', 'Three']]);
  });

  it.each([true, false])('a clean-up of 25 (the bad one has a Message-ID: %s)', async (withId) => {
    const many = Array.from({ length: 24 }, (_, i) => mail(`M${i}`));
    await boot({ inbox: [...many, mail('Bad', withId ? {} : { id: null })] });
    await offline();
    expect(await clean()).toMatchObject({ done: 25 });
    rebuiltWithBad('INBOX', 'Bad');
    await online();
    await sent();
    expect(on('INBOX')).toEqual(withId ? ['First'] : ['Bad', 'First']);
    expect(on('Trash')).toHaveLength(withId ? 25 : 24);
    expect(failed()).toHaveLength(withId ? 0 : 1);
    expect(h!.eventsOfType('pending:dropped')).toEqual([]);
    expect((await history())[0]).toMatchObject({ count: withId ? 25 : 24 });
  });

  it('it cannot be said which mail is the bad one: its folder is not deleted behind the move', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Bad', { id: null })] } });
    await offline();
    await act(rows('Projects').map((m) => m.id), { type: 'delete' });
    await call('folders.delete', { folderId: folder('Projects') });
    rebuiltWithBad('Projects', 'Bad');
    await online();
    await sent();
    expect([on('Projects'), on('Trash')]).toEqual([['Bad', 'First'], ['One']]);
  });

  it.each(['flag', 'delete for good'])('a waiting change (%s) of that mail is taken back, and the user is told', async (what) => {
    await boot({ inbox: [mail('One'), mail('Bad', { id: null })] });
    await offline();
    const ids = rows('INBOX').map((m) => m.id);
    if (what === 'flag') await act(ids, { type: 'flag', flagged: true });
    else await call('messages.apply', { messageIds: ids, action: { type: 'deletePermanent' }, confirm: true });
    rebuiltWithBad('INBOX', 'Bad');
    // (No sync before the queue: it is asked with the old numbers.)
    await online();
    await sent();
    if (what === 'flag') expect(flagsOn('INBOX', 'One')).toContain('\\Flagged');
    expect(on('INBOX')).toEqual(what === 'flag' ? ['Bad', 'First', 'One'] : ['Bad', 'First']);
    expect(failed()).toHaveLength(1);
  });

  it('the server says that it passes: the change waits', async () => {
    await boot({ inbox: [mail('Bad', { id: null })] });
    await offline();
    await act(rows('INBOX').map((m) => m.id), { type: 'delete' });
    const box = server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw) }));
    server!.resetMailbox('INBOX', box);
    server!.refuseMail(1, { code: 'UNAVAILABLE' });
    await online();
    await h!.engine.actions.flush(acc);
    expect([count(), on('INBOX'), failed()]).toEqual([1, ['Bad'], []]);
    server!.allowCommands();
    await sent();
    expect(on('Trash')).toEqual(['Bad']);
  });

  it.each(['delete', 'flag'])('another mail with the same Message-ID (%s): it is not taken for the wanted one', async (what) => {
    const same = (subject: string, daysAgo: number) => ({
      raw: rawMessage({ subject, messageId: '<same@x>', from: `News <${NEWS}>`, date: new Date(Date.now() - daysAgo * 86_400_000) }),
    });
    await boot({ inbox: [same('Mine', 1), same('Not mine', 9), mail('Two')] });
    await offline();
    await act(['Mine', 'Two'].map((s) => idOf('INBOX', s)), what === 'flag' ? { type: 'flag', flagged: true } : { type: 'delete' });
    // The wanted one is gone, and the other one cannot be read.
    server!.resetMailbox('INBOX', [mail('First'), same('Not mine', 9), mail('Two')]);
    server!.refuseMail(2);
    await online();
    await sent();
    expect(on('INBOX')).toContain('Not mine');
    expect(on('Trash')).not.toContain('Not mine');
    expect(flagsOn('INBOX', 'Not mine')).not.toContain('\\Flagged');
    expect(failed().length).toBeGreaterThan(0);
  });

  it('undo does not say that it is gone', async () => {
    await boot({ inbox: [mail('One'), mail('Bad')] });
    const end = await clean();
    await sent();
    await sync('Trash');
    for (const s of ['One', 'Bad']) h!.engine.ctx.messages.deleteById(idOf('Trash', s));
    server!.refuseMail(uidOn('Trash', 'Bad'));
    expect(await undoLog(end.logId)).toEqual({ asked: 2, restored: 1, gone: 0, later: 0, unsure: 1 });
    server!.allowCommands();
    expect(await undoLog(end.logId)).toEqual({ asked: 1, restored: 1, gone: 0, later: 0, unsure: 0 });
  });
});

describe('a move that waits with a number, but without the UIDVALIDITY it belongs to', () => {
  const waiting = () => [...h!.engine.actions.queue.moveOps()];
  async function unchecked(forget: string[]) {
    await boot({ inbox: [mail('One', { id: forget.length > 0 ? null : undefined }), mail('Two')] });
    await offline();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    const p = waiting()[0]!.p as unknown as Record<string, unknown>;
    p.srcUv = null;
    for (const k of forget) delete p[k];
  }
  it('the folder has other numbers now: the right mail is moved', async () => {
    await unchecked([]);
    const box = server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw) }));
    server!.resetMailbox('INBOX', [mail('New'), ...box]);
    await online();
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['New', 'Two'], ['One']]);
  });
  it('the number is right: it is moved', async () => {
    await unchecked([]);
    await online();
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['Two'], ['One']]);
  });
  it('nothing is known to look for: it is put back, and the user is told', async () => {
    await unchecked(['key', 'date', 'size']);
    await online();
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['One', 'Two'], []]);
    await waitFor('read again', () => here('INBOX').join() === 'One,Two'); // (its old number is not taken for its place)
    rowsAreTrue('INBOX');
    expect(h!.eventsOfType('action:failed')).toHaveLength(1);
  });
});

describe('Trash was rebuilt, and the server counts the sizes in another way now', () => {
  /** The same mails, one line longer. */
  const longer = () => {
    const box = server!.mailbox('Trash').messages.map((m) => ({ raw: `${String(m.raw)}\r\n--\r\n` }));
    server!.resetMailbox('Trash', [mail('First'), ...box.reverse()]);
  };

  it.each(['toast', 'History'])('undo says that it is not certain, and where to look (%s)', async (from) => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    const end = await clean();
    await sent();
    longer();
    await sync('Trash');
    if (from === 'toast') {
      await expect(undo(end.undoToken)).rejects.toMatchObject({
        appError: { retryable: false, message: 'Letterdock could not tell for sure which messages to put back. They may still be in Trash. Please look there.' },
      });
    } else expect(await undoLog(end.logId)).toEqual({ asked: 2, restored: 0, gone: 0, later: 0, unsure: 2, maybe: 2 });
    expect((await history())[0]).toMatchObject({ restored: 0, gone: 0, unsure: 2 });
    expect([here('INBOX'), here('Trash')]).toEqual([[], ['First', 'One', 'Two']]);
  });

  it.each(['toast', 'History'])('an undo that was sent before this was known is taken back, and the user is told (%s)', async (from) => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    const end = await clean();
    await sent();
    await offline();
    longer();
    if (from === 'toast') await undo(end.undoToken);
    else await undoLog(end.logId);
    await online();
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['First', 'One', 'Two']]);
    await waitFor('they are shown where they are', () => here('INBOX').length === 0 && here('Trash').length === 3);
    expect(h!.eventsOfType('action:failed').flatMap((e) => e.messageIds)).toHaveLength(2);
    const { undoToken } = end;
    expect(h!.eventsOfType('undo:changed')).toEqual([{ type: 'undo:changed', notBack: 0, refused: [{ undoToken, count: 2, maybe: 2 }] }]);
    expect((await history())[0]).toMatchObject({ restored: 0, gone: 0, unsure: 2 });
  });

  it('undo before the next sync: what it said is corrected, and a second one says where to look', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    const { undoToken } = await act(rows('INBOX').map((m) => m.id), { type: 'delete' });
    await sent();
    longer();
    await undo(undoToken);
    await waitFor('told', () => h!.eventsOfType('undo:changed').length > 0);
    expect(h!.eventsOfType('undo:changed')).toEqual([{ type: 'undo:changed', notBack: 0, refused: [{ undoToken, count: 2, maybe: 2 }] }]);
    await waitFor('they are shown where they are', () => here('INBOX').length === 0 && here('Trash').length === 3);
    await expect(undo(undoToken)).rejects.toMatchObject({ appError: { message: expect.stringContaining('may still be in Trash') } });
  });
});

describe('without the MOVE command: the copy is made, and the server does not let us delete the first one now', () => {
  const noMove = DEFAULT_PLUGINS.filter((p) => p !== 'MOVE');
  async function half() {
    await boot({ inbox: [mail('One'), mail('Two')], folders: { Trash: [mail('One', { id: '<other@x>' })] }, plugins: noMove });
    server!.rejectNext(['UID STORE', 'UID EXPUNGE'], { code: 'INUSE', times: 1e6 });
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await h!.engine.actions.drain();
    expect([count(), on('INBOX'), on('Trash')]).toEqual([1, ['One', 'Two'], ['One', 'One']]);
  }

  it('the mail is shown once, in the target', async () => {
    await half();
    await sync('INBOX');
    await sync('Trash');
    expect([here('INBOX'), here('Trash')]).toEqual([['Two'], ['One', 'One']]);
    server!.allowCommands();
    await sent();
    await sync('Trash');
    await sync('INBOX');
    expect([on('INBOX'), on('Trash')]).toEqual([['Two'], ['One', 'One']]);
    expect([here('INBOX'), here('Trash')]).toEqual([['Two'], ['One', 'One']]);
    rowsAreTrue('Trash');
  });

  it('the user takes it back in the meantime: it is shown once, in the Inbox', async () => {
    await half();
    await sync('Trash');
    await act([(h!.engine.actions.queue.forAccount(acc)[0]!.p as { msgId: number }).msgId], { type: 'move', destFolderId: folder('INBOX') });
    await sync('Trash');
    await sync('INBOX');
    expect([here('INBOX'), here('Trash')]).toEqual([['One', 'Two'], ['One']]);
    server!.allowCommands();
    await sent();
    await sync('Trash');
    await sync('INBOX');
    expect([on('INBOX'), on('Trash')]).toEqual([['One', 'Two'], ['One']]);
    expect([here('INBOX'), here('Trash')]).toEqual([['One', 'Two'], ['One']]);
  });

  it('it stays in the end: then both are shown', async () => {
    await half();
    await sync('Trash');
    server!.allowCommands();
    server!.rejectNext(['UID STORE', 'UID EXPUNGE'], { code: 'NOPERM', times: 1e6 });
    await h!.engine.actions.flush(acc);
    server!.allowCommands();
    await waitFor('both are shown', () => here('INBOX').length === 2 && here('Trash').length === 2);
    rowsAreTrue('Trash');
    rowsAreTrue('INBOX');
  });

  it('a mail that looks the same was in the target before: both are shown', async () => {
    const twin = mail('One');
    await boot({ inbox: [twin, mail('Two')], folders: { Trash: [twin] }, plugins: noMove });
    server!.rejectNext(['UID STORE', 'UID EXPUNGE'], { code: 'INUSE', times: 1e6 });
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await h!.engine.actions.drain();
    await sync('Trash');
    expect(here('Trash')).toEqual(['One', 'One']);
    // Not known in the end what became of it.
    server!.allowCommands();
    const op = h!.engine.actions.queue.forAccount(acc)[0]!;
    const { actions } = h!.engine as unknown as { actions: { settleMoves(...a: unknown[]): void } };
    const f = (p: string) => h!.engine.ctx.folders.row(folder(p));
    actions.settleMoves(acc, { src: f('INBOX'), dest: f('Trash') }, [{ op, out: { is: 'moved', uid: null, was: null } }], null, null);
    await waitFor('both', () => here('Trash').length === 2, 8000);
    rowsAreTrue('Trash');
  });

  it('the user deletes the first one on another device: the copy is the mail', async () => {
    await half();
    await sync('Trash');
    server!.allowCommands();
    await server!.expunge('INBOX', uidOn('INBOX', 'One'));
    await sent();
    await sync('Trash');
    expect([here('INBOX'), here('Trash')]).toEqual([['Two'], ['One', 'One']]);
    rowsAreTrue('Trash');
  });
});

describe('undo while the server works', () => {
  it('a server without UIDPLUS: undo in the middle of a move brings the mail back', async () => {
    await boot({ plugins: DEFAULT_PLUGINS.filter((p) => p !== 'UIDPLUS'), inbox: [mail('One'), mail('Two'), mail('NoId', { id: null })] });
    const hold = server!.holdCommands(['UID MOVE']);
    const { undoToken } = await act(rows('INBOX').map((m) => m.id), { type: 'delete' });
    await waitFor('the move is on its way', () => hold.held() === 1);
    const back = undo(undoToken);
    await new Promise((r) => setTimeout(r, 50));
    hold.release();
    expect((await back).restored).toHaveLength(3);
    await sent();
    expect(on('INBOX')).toEqual(['NoId', 'One', 'Two']);
    expect(on('Trash')).toEqual([]);
    expect(here('INBOX')).toEqual(['NoId', 'One', 'Two']);
  });

  it('an undo that finds nothing now can be tried again', async () => {
    await boot({ inbox: [mail('One')] });
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    h!.engine.ctx.messages.deleteById(idOf('Trash', 'One')); // an emptied cache
    await offline();
    await expect(undo(undoToken)).rejects.toMatchObject({ appError: { retryable: true } });
    await online();
    expect((await undo(undoToken)).restored).toHaveLength(1);
    await sent();
    expect(on('INBOX')).toEqual(['One']);
  });
});

describe('an undo says "gone" only when that is known', () => {
  const NOTHING = { restored: [], asked: 0, gone: 0, later: 0, unsure: 0 };

  it('the server refused the move: the mail is where it was, so there is nothing to restore', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    server!.rejectCommands(['UID MOVE']);
    const { undoToken } = await act(rows('INBOX').map((m) => m.id), { type: 'delete' });
    await sent();
    server!.allowCommands();
    expect(here('INBOX')).toEqual(['One', 'Two']);
    expect(await undo(undoToken)).toEqual(NOTHING);
    await sent();
    expect(on('INBOX')).toEqual(['One', 'Two']);
  });

  it('the same when its row is a new one by now', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    server!.rejectCommands(['UID MOVE']);
    const old = Math.min(...rows('INBOX').map((m) => m.id)); // (the highest id would be given out again)
    const { undoToken } = await act([old], { type: 'delete' });
    await sent();
    server!.allowCommands();
    const { messages, folders } = h!.engine.ctx;
    messages.deleteById(old);
    folders.saveSyncState(folder('INBOX'), { uidvalidity: null, uidnext: null, highestmodseq: null });
    await sync('INBOX');
    expect(here('INBOX')).toEqual(['One', 'Two']);
    expect(rows('INBOX').map((m) => m.id)).not.toContain(old);
    expect(await undo(undoToken)).toEqual(NOTHING);
  });

  it('the user took one of them back: only the other one counts', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    const { undoToken } = await act(rows('INBOX').map((m) => m.id), { type: 'delete' });
    await sent();
    await act([idOf('Trash', 'Two')], { type: 'move', destFolderId: folder('INBOX') }); // (the user took it back)
    await sent();
    expect(await undo(undoToken)).toMatchObject({ asked: 1, gone: 0, unsure: 0 });
    await sent();
    expect(on('INBOX')).toEqual(['One', 'Two']);
  });

  it('a clean-up that the server refused: nothing to restore; undone twice: it is over', async () => {
    await boot({ inbox: [mail('One')] });
    server!.rejectCommands(['UID MOVE']);
    const end = await clean();
    await sent();
    server!.allowCommands();
    expect(await history()).toEqual([]);
    expect(await undo(end.undoToken)).toEqual(NOTHING);
    const second = await clean();
    await sent();
    expect(await undo(second.undoToken)).toMatchObject({ asked: 1 });
    await sent();
    await expect(undo(second.undoToken)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
  });

  it.each([
    ['toast', 1],
    ['toast', 2],
    ['clean-up toast', 1],
    ['clean-up toast', 2],
  ])('all of it was deleted in Trash on another device: gone, not "too late" (%s, %i)', async (from, many) => {
    const names = ['One', 'Two'].slice(0, many);
    await boot({ inbox: names.map((s) => mail(s)) });
    const { undoToken } = from === 'toast' ? await act(rows('INBOX').map((m) => m.id), { type: 'delete' }) : await clean();
    await sent();
    for (const s of names) await server!.expunge('Trash', uidOn('Trash', s));
    await sync('Trash');
    expect(await undo(undoToken)).toEqual({ restored: [], asked: many, gone: many, later: 0, unsure: 0 });
    await expect(undo(undoToken)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } }); // (now it is over)
  });

  it('the words for one message and for more', () => {
    const says = (n: object) => notBackNow({ gone: 0, later: 0, unsure: 0, ...n }, 'Trash').appError.message;
    expect(says({ unsure: 1, maybe: 1 })).toBe('The message was not restored. It may still be in Trash. Please look there.');
    expect(says({ unsure: 1, still: 1 })).toBe('The message could not be moved back now. It is still in Trash.');
    expect(says({ unsure: 1 })).toBe('The message could not be looked up on the server now. Try Undo again in a moment.');
    expect(says({ unsure: 1, gone: 1 })).toBe('The messages could not be looked up on the server now. Try Undo again in a moment.');
    expect(says({ unsure: 2, maybe: 2 })).toBe('Letterdock could not tell for sure which messages to put back. They may still be in Trash. Please look there.');
  });

  it.each(['toast', 'History'])('it could not be moved back now: it is said that it is still in Trash (%s)', async (from) => {
    await boot({ inbox: [mail('One'), mail('Two'), mail('Three')] });
    const ids = rows('INBOX').map((m) => m.id);
    const token = from === 'toast' ? (await act(ids, { type: 'delete' })).undoToken : undefined;
    const logId = from === 'History' ? (await clean()).logId : undefined;
    await sent();
    const stuck = idOf('Trash', 'Two');
    const { actions } = h!.engine as unknown as { actions: { targetOf(e: { id: number }): unknown } };
    const real = actions.targetOf.bind(actions);
    actions.targetOf = (e) => (e.id === stuck ? null : real(e));
    const again = () => (from === 'toast' ? undo(token) : undoLog(logId));
    expect(await again()).toMatchObject({ asked: 3, gone: 0, later: 0, unsure: 1, still: 1 });
    if (from === 'toast') {
      await expect(again()).rejects.toMatchObject({ appError: { retryable: true, message: 'The message could not be moved back now. It is still in Trash.' } });
    }
    actions.targetOf = real;
    expect(await again()).not.toHaveProperty('still');
    await sent();
    expect(on('INBOX')).toEqual(['One', 'Three', 'Two']);
  });
});

describe('Resting', () => {
  afterEach(() => void vi.useRealTimers());

  it('a clock that was set back does not make a change wait for hours', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const op = { kind: 'delete', id: 1 } as never;
    const r = new Resting(() => 5000, 5000);
    r.start(false);
    r.add([op]);
    r.addKind('k', 1);
    expect([r.has(op, '', true), r.anyDue, r.next()]).toEqual([true, false, 5000]);
    vi.setSystemTime(Date.now() - 3 * 3_600_000);
    expect(r.next()).toBeLessThanOrEqual(5 * 60_000);
    r.start(false);
    expect([r.has(op, '', true), r.has(op, '', false), r.has({ kind: 'delete', id: 1 } as never, 'k', false)]).toEqual([false, true, false]);
    r.finish([op]); // (it waits behind another one)
    expect(r.next()).toBe(5000);
    r.finish([]);
    expect(r.any).toBe(false);
  });
});

describe('a change that was refused many times before the restart', () => {
  it('is sent once in a pass', async () => {
    await boot({ inbox: [mail('One')] });
    let sentTimes = 0;
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1e6, before: () => sentTimes++ });
    await offline();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    h!.engine.actions.queue.forAccount(acc)[0]!.attempts = 7;
    await online();
    await h!.engine.actions.drain();
    expect([sentTimes, count()]).toEqual([1, 1]);
  });
});

describe('an undo said "restored", and the server refused the way back', () => {
  const told = () => h!.eventsOfType('undo:changed');
  it.each(['delete', 'clean-up'])('the user is told, and the same undo works again (%s)', async (what) => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    const undoToken = (what === 'delete' ? await act(rows('INBOX').map((m) => m.id), { type: 'delete' }) : await clean()).undoToken!;
    await sent();
    await sync('Trash');
    server!.rejectNext(['UID MOVE'], { code: 'NOPERM', times: 1 });
    expect((await undo(undoToken)).restored).toHaveLength(2);
    await waitFor('told', () => told().length > 0);
    expect(told()).toEqual([{ type: 'undo:changed', notBack: 0, refused: [{ undoToken, count: 2, maybe: 0 }] }]);
    expect([here('INBOX'), here('Trash')]).toEqual([[], ['One', 'Two']]);
    expect(await undo(undoToken)).toMatchObject({ asked: 2, unsure: 0 });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['One', 'Two'], []]);
    expect(told()).toHaveLength(1);
    await expect(undo(undoToken)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
  });

  it.each(['delete', 'clean-up'])('pressed again while the same pass still runs: every message is counted once (%s)', async (what) => {
    await boot({ inbox: [mail('One'), mail('Two'), mail('Other', { from: 'Ana <ana@x.example>' })] });
    const ids = ['One', 'Two'].map((s) => idOf('INBOX', s));
    const undoToken = (what === 'delete' ? await act(ids, { type: 'delete' }) : await clean()).undoToken!;
    await sent();
    await sync('Trash');
    server!.rejectNext(['UID MOVE'], { code: 'NOPERM', times: 2 });
    const hold = server!.holdCommands(['UID STORE']); // (the pass goes on with this one)
    expect((await undo(undoToken)).restored).toHaveLength(2);
    await act([idOf('INBOX', 'Other')], { type: 'flag', flagged: true });
    await waitFor('refused, and the pass still runs', () => hold.held() === 1 && here('Trash').length === 2);
    expect((await undo(undoToken)).restored).toHaveLength(2);
    hold.release();
    await sent();
    await waitFor('told', () => told().length > 0);
    expect(told()).toEqual([{ type: 'undo:changed', notBack: 0, refused: [{ undoToken, count: 2, maybe: 0 }] }]);
    expect(await undo(undoToken)).toMatchObject({ asked: 2 });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['One', 'Other', 'Two'], []]);
  });
});

describe('without the MOVE command: the server never lets us delete the first one, also not on the way back', () => {
  const noMove = DEFAULT_PLUGINS.filter((p) => p !== 'MOVE');
  const told = () => h!.eventsOfType('undo:changed');
  const start = async (from: string) => {
    await boot({ inbox: [mail('One'), mail('Two')], plugins: noMove });
    const end = from === 'delete' ? await act(rows('INBOX').map((m) => m.id), { type: 'delete' }) : await clean();
    await sent();
    await sync('Trash');
    return end.undoToken!;
  };
  const bothAreShown = async () => {
    expect([on('INBOX'), on('Trash')]).toEqual([['One', 'Two'], ['One', 'Two']]);
    await waitFor('both are shown', () => here('INBOX').length === 2 && here('Trash').length === 2, 8000);
    rowsAreTrue('INBOX');
    rowsAreTrue('Trash');
  };

  it('it only marks them as deleted: then they are hidden there, as if they were moved', async () => {
    const undoToken = await start('delete');
    server!.rejectNext(['UID EXPUNGE'], { code: 'NOPERM', times: 1e6 });
    expect((await undo(undoToken)).restored).toHaveLength(2);
    await sent();
    await act([idOf('INBOX', 'Two')], { type: 'delete' });
    await sent();
    await sync('Trash');
    await sync('INBOX');
    expect([here('INBOX'), here('Trash')]).toEqual([['One'], ['Two']]);
    expect([told(), h!.eventsOfType('action:failed')]).toEqual([[], []]);
    await expect(undo(undoToken)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
  });

  it.each(['delete', 'clean-up'])('the mail is back once, and nothing offers the undo again (%s)', async (from) => {
    const undoToken = await start(from);
    server!.rejectNext(['UID STORE'], { code: 'NOPERM', times: 1e6 });
    expect((await undo(undoToken)).restored).toHaveLength(2);
    await waitFor('told', () => told().length > 0);
    for (let i = 0; i < 2; i++) {
      await undo(undoToken).catch(() => undefined);
      await sent();
    }
    expect(on('INBOX')).toEqual(['One', 'Two']);
    expect(told()).toEqual([{ type: 'undo:changed', notBack: 0, copies: [{ undoToken, count: 2 }] }]);
    expect(h!.eventsOfType('action:failed')).toEqual([]);
    await expect(undo(undoToken)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
    if (from === 'clean-up') expect((await history())[0]).toMatchObject({ count: 2, restored: 2, undone: true });
    await bothAreShown();
  });

  it('the same from the History', async () => {
    await start('clean-up');
    const { id } = (await history())[0]!;
    server!.rejectNext(['UID STORE'], { code: 'NOPERM', times: 1e6 });
    expect(await undoLog(id)).toMatchObject({ restored: 2 });
    await waitFor('told', () => told().length > 0);
    await undoLog(id).catch(() => undefined);
    await sent();
    expect(told()).toEqual([{ type: 'undo:changed', notBack: 0, copies: [{ undoToken: `cleanup:${id}`, count: 2 }] }]);
    expect((await history())[0]).toMatchObject({ count: 2, restored: 2, undone: true });
    await bothAreShown();
  });

  it('it says "not now" first, and no in the end', async () => {
    const undoToken = await start('delete');
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1e6 });
    await undo(undoToken);
    await waitFor('the copy is made', () => on('INBOX').length === 2);
    await h!.engine.actions.drain();
    server!.allowCommands();
    server!.rejectNext(['UID STORE'], { code: 'NOPERM', times: 1e6 });
    await sent();
    expect(told()).toEqual([{ type: 'undo:changed', notBack: 0, copies: [{ undoToken, count: 2 }] }]);
    await expect(undo(undoToken)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
    await bothAreShown();
  });
});

describe('an undo said "restored", and the server knew better', () => {
  it.each(['toast', 'History'])('the user is told once when that is known (%s)', async (from) => {
    await boot({ inbox: [mail('One'), mail('Two'), mail('Three')] });
    const end = await clean();
    await sent();
    await offline();
    for (const s of ['Two', 'Three']) await server!.expunge('Trash', uidOn('Trash', s));
    if (from === 'toast') expect((await undo(end.undoToken)).restored).toHaveLength(3);
    else expect(await undoLog(end.logId)).toMatchObject({ restored: 3 });
    expect(h!.eventsOfType('undo:changed')).toEqual([]);
    await online();
    await sent();
    await waitFor('told', () => h!.eventsOfType('undo:changed').length > 0);
    expect(h!.eventsOfType('undo:changed')).toEqual([{ type: 'undo:changed', notBack: 2 }]);
    expect(on('INBOX')).toEqual(['One']);
    if (from === 'History') expect((await history())[0]).toMatchObject({ restored: 1, gone: 2 });
  });

  it('an ordinary move of a mail that is gone says nothing about an undo', async () => {
    await boot({ inbox: [mail('One')] });
    await offline();
    await server!.expunge('INBOX', uidOn('INBOX', 'One'));
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await online();
    await sent();
    expect(h!.eventsOfType('undo:changed')).toEqual([]);
  });
});

describe('the server did the move and its answer was lost', () => {
  for (const plugins of [DEFAULT_PLUGINS, DEFAULT_PLUGINS.filter((p) => p !== 'UIDPLUS')]) {
    const name = plugins === DEFAULT_PLUGINS ? '' : ' (no UIDPLUS)';
    it(`undo brings the mail back on the server too${name}`, async () => {
      await boot({ plugins, inbox: [mail('One'), mail('Two')] });
      server!.loseAnswers(['UID MOVE']);
      const end = await clean();
      await waitFor('the server has it', () => on('Trash').length === 2);
      await waitFor('the engine noticed', () => !h!.engine.actions.queue.hasInFlight(acc, h!.engine.ctx.messages.idsForAccount(acc)));
      await offline();
      expect(await undoLog(end.logId)).toEqual({ asked: 2, restored: 2, gone: 0, later: 0, unsure: 0 });
      expect(here('INBOX')).toEqual(['One', 'Two']);
      await online();
      await sent();
      expect(on('INBOX')).toEqual(['One', 'Two']);
      expect(on('Trash')).toEqual([]);
      rowsAreTrue('INBOX');
      expect((await history())[0]).toMatchObject({ count: 2, restored: 2, gone: 0 });
    });
  }

  it('the same after a crash: the mark is in the database before the command goes out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'letterdock-truth-'));
    dirs.push(dir);
    const o: HarnessOptions = { dbFile: join(dir, 'mail.db'), secrets: new Map() };
    await boot({ inbox: [mail('One')] }, o);
    server!.loseAnswers(['UID MOVE']);
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'delete' });
    expect(undoToken).toBeDefined();
    await waitFor('the server has it', () => on('Trash').length === 1);
    await offline();
    await h!.cleanup();
    h = await createHarness(server!, { ...o, online: false });
    h.engine.start();
    // Moved again before anything was sent: the server has the mail in Trash.
    await act([idOf('Trash', 'One')], { type: 'move', destFolderId: folder('Archive') });
    await online();
    await sent();
    expect(on('Archive')).toEqual(['One']);
    expect([...on('INBOX'), ...on('Trash')]).toEqual([]);
    await waitFor('here too', () => here('Archive').length === 1);
    rowsAreTrue('Archive');
  });

  it('no undo: the change is done once, the rows are right, and nothing is counted as gone', async () => {
    await boot({ inbox: [mail('One'), mail('NoId', { id: null })] });
    server!.loseAnswers(['UID MOVE']);
    const end = await clean();
    await waitFor('the server has it', () => on('Trash').length === 2);
    await sent();
    expect(on('Trash')).toEqual(['NoId', 'One']);
    await waitFor('here too', () => here('Trash').length === 2);
    rowsAreTrue('Trash');
    expect((await history())[0]).toMatchObject({ count: 2, gone: 0 });
    expect(await undoLog(end.logId)).toEqual({ asked: 2, restored: 2, gone: 0, later: 0, unsure: 0 });
    await sent();
    expect(on('INBOX')).toEqual(['NoId', 'One']);
  });

  it('a server without MOVE: the answer to the copy was lost, and there is no second copy', async () => {
    await boot({ plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE'), inbox: [mail('One'), mail('Two')] });
    server!.loseAnswers(['UID COPY']);
    await clean();
    await waitFor('copied', () => on('Trash').length === 2);
    await sent();
    expect(on('Trash')).toEqual(['One', 'Two']);
    expect(on('INBOX')).toEqual([]);
  });
});

describe('what the server really did', () => {
  it('a server that moves only some of the messages: the others are not reported as moved', async () => {
    await boot({ plugins: DEFAULT_PLUGINS.filter((p) => p !== 'UIDPLUS'), inbox: [mail('One'), mail('Two'), mail('Three')] });
    const uid = uidOn('INBOX', 'Two');
    // It says OK, but "Two" stays: a full Trash, a locked message.
    server!.keepOnMove('INBOX', uid);
    await clean();
    await sent();
    expect(on('INBOX')).toEqual(['Two']);
    await waitFor('back here', () => here('INBOX').includes('Two'));
    expect(here('Trash')).toEqual(['One', 'Three']);
    expect((await history())[0]).toMatchObject({ count: 2 });
    rowsAreTrue('INBOX');
  });

  for (const lack of [['MOVE'], ['MOVE', 'UIDPLUS']]) {
    it(`a server without ${lack.join(' and ')}: other mail that is marked as deleted there stays`, async () => {
      await boot({ plugins: DEFAULT_PLUGINS.filter((p) => !lack.includes(p)), inbox: [mail('One'), mail('Marked')], folders: { Trash: [mail('Old'), mail('OldMarked')] } });
      await server!.setFlags('INBOX', uidOn('INBOX', 'Marked'), { add: ['\\Deleted'] });
      await server!.setFlags('Trash', uidOn('Trash', 'OldMarked'), { add: ['\\Deleted'] });
      await act([idOf('INBOX', 'One')], { type: 'delete' });
      await sent();
      expect(on('INBOX').includes('Marked')).toBe(true);
      expect(flagsOn('INBOX', 'Marked')).toContain('\\Deleted');
      expect(on('Trash')).toEqual(['Old', 'OldMarked', 'One']);
      await sync('INBOX');
      expect(here('INBOX')).not.toContain('One');
      await call('messages.apply', { messageIds: [idOf('Trash', 'Old')], action: { type: 'deletePermanent' }, confirm: true });
      await sent();
      expect(on('Trash')).toContain('OldMarked');
      await sync('Trash');
      expect(here('Trash')).not.toContain('Old');
    });
  }

  it('flag and read changes made before a move that waits reach the server', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    await offline();
    const [one, two] = [idOf('INBOX', 'One'), idOf('INBOX', 'Two')];
    await act([one], { type: 'markRead', read: true });
    await act([two], { type: 'flag', flagged: true });
    await act([one, two], { type: 'move', destFolderId: folder('Archive') });
    await act([two], { type: 'markRead', read: true });
    await online();
    await sent();
    expect(on('Archive')).toEqual(['One', 'Two']);
    expect(flagsOn('Archive', 'One')).toContain('\\Seen');
    expect(flagsOn('Archive', 'Two')).toEqual(expect.arrayContaining(['\\Flagged', '\\Seen']));
  });
});

describe('nothing is deleted for good by surprise', () => {
  it('mail that was taken out of Trash and is deleted again goes to Trash again', async () => {
    await boot({ folders: { Trash: [mail('One')] } });
    await offline();
    const id = idOf('Trash', 'One');
    await act([id], { type: 'move', destFolderId: folder('INBOX') });
    const res = await act([id], { type: 'delete' });
    expect(res).not.toHaveProperty('permanent');
    expect(here('Trash')).toEqual(['One']);
    await online();
    await sent();
    expect(on('Trash')).toEqual(['One']);
  });

  it('Empty Trash that waits deletes what was there, not what another device put there later', async () => {
    await boot({ inbox: [mail('Mine')], folders: { Trash: [mail('Old')] } });
    await offline();
    await act([idOf('INBOX', 'Mine')], { type: 'delete' });
    await call('folders.empty', { folderId: folder('Trash') });
    server!.deliver('Trash', mail('Later'));
    await online();
    await sent();
    expect(on('Trash')).toEqual(['Later']);
    await waitFor('here too', () => here('Trash').includes('Later'));
    expect(here('Trash')).toEqual(['Later']);
  });

  it('a server that can only copy: an older mail in Trash that is the same is not taken for the copy', async () => {
    const same = mail('Same');
    await boot({ inbox: [same], folders: { Trash: [same] }, plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE') });
    server!.dropOnCommands(['UID COPY']);
    await act([idOf('INBOX', 'Same')], { type: 'delete' });
    await waitFor('the command went out', () => h!.engine.ctx.db.prepare("SELECT 1 FROM pending_op WHERE payload_json LIKE '%\"sent\"%' AND attempts > 0").get() !== undefined);
    server!.allowCommands();
    await online();
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['Same', 'Same']]);
    await waitFor('here too', () => here('Trash').length === 2);
  });

  it('a permanent delete behind a move that is refused does not happen, and the mail is shown again', async () => {
    await boot({ inbox: [mail('One')] });
    await offline();
    const id = idOf('INBOX', 'One');
    await act([id], { type: 'delete' });
    await call('messages.apply', { messageIds: [id], action: { type: 'deletePermanent' }, confirm: true });
    server!.rejectCommands(['UID MOVE']);
    await online();
    await sent();
    expect(on('INBOX')).toEqual(['One']);
    expect(here('INBOX')).toEqual(['One']);
    expect(h!.eventsOfType('action:failed')).toMatchObject([{ kind: 'delete' }]);
  });
});

describe('two mails with one Message-ID (a direct copy and the copy of a mailing list)', () => {
  const at = new Date(Date.now() - 7_200_000);
  const twin = (subject: string, more = '') => ({
    raw: rawMessage({ subject, messageId: '<twin@x>', from: `News <${NEWS}>`, date: at, ...(more ? { text: more } : {}) }),
    flags: [] as string[],
  });
  const direct = twin('Direct');
  const list = twin('List', 'The same text with the footer of the list.');
  const orders: ['first' | 'last'][] = [['first'], ['last']];
  const order = (o: 'first' | 'last') => (o === 'first' ? [direct, list] : [list, direct]);
  const twoOrders = orders.flatMap(([a]) => orders.map(([b]) => [a, b] as const));
  /** The folder gets new numbers while the server does nothing else for us, and this PC reads it again. */
  const rebuild = async (path: string, mails: { raw: string; flags: string[] }[]) => {
    server!.resetMailbox(path, mails);
    await sync(path);
  };
  const forGood = (id: number) => call('messages.apply', { messageIds: [id], action: { type: 'deletePermanent' }, confirm: true });

  it.each(twoOrders)('a permanent delete that waits hits the right one after the folder was rebuilt (%s, %s)', async (o, then) => {
    await boot({ inbox: [mail('Old'), ...order(o)] });
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1000 });
    await forGood(idOf('INBOX', 'Direct'));
    await rebuild('INBOX', order(then));
    server!.allowCommands();
    await sent();
    expect(on('INBOX')).toEqual(['List']);
    await waitFor('here too', () => here('INBOX').join() === 'List');
  });

  it.each([false, true])('a permanent delete does nothing when its mail is gone and only the other one is left (read again: %s)', async (read) => {
    await boot({ inbox: [direct, list] });
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1000 });
    if (!read) await offline();
    await forGood(idOf('INBOX', 'Direct'));
    server!.resetMailbox('INBOX', [mail('Fresh'), list]);
    if (read) await sync('INBOX');
    server!.allowCommands();
    if (!read) await online();
    await sent();
    expect(on('INBOX')).toEqual(['Fresh', 'List']);
    await sync('INBOX');
    expect(here('INBOX')).toEqual(['Fresh', 'List']);
  });

  it.each([false, true])('two that are the same in everything: a permanent delete that lost its place deletes neither (read again: %s)', async (read) => {
    await boot({ inbox: [direct, mail('Old')] });
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1000 });
    if (!read) await offline();
    await forGood(idOf('INBOX', 'Direct'));
    server!.resetMailbox('INBOX', [direct, direct]);
    if (read) await sync('INBOX');
    server!.allowCommands();
    if (!read) await online();
    await sent();
    expect(on('INBOX')).toEqual(['Direct', 'Direct']);
    await sync('INBOX');
    expect(here('INBOX')).toEqual(['Direct', 'Direct']);
  });

  it('a permanent delete of an older version, which does not know date and size: only in a folder that was not rebuilt', async () => {
    await boot({ inbox: [mail('Old'), direct, list] });
    const old = () => {
      const { db } = h!.engine.ctx;
      const op = db.prepare("SELECT id, payload_json FROM pending_op WHERE kind = 'delete'").get() as { id: number; payload_json: string };
      const { date: _d, size: _s, ...p } = JSON.parse(op.payload_json) as Record<string, unknown>;
      h!.engine.actions.queue.forAccount(acc)[0]!.p = p as never;
      db.prepare('UPDATE pending_op SET payload_json = ? WHERE id = ?').run(JSON.stringify(p), op.id);
    };
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1000 });
    await forGood(idOf('INBOX', 'Old'));
    await waitFor('not running', () => !h!.engine.actions.queue.hasInFlight(acc, h!.engine.actions.queue.forAccount(acc).map((x) => (x.p as { msgId: number }).msgId)));
    old();
    server!.allowCommands();
    await sent();
    expect(on('INBOX')).toEqual(['Direct', 'List']);

    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1000 });
    await forGood(idOf('INBOX', 'Direct'));
    await waitFor('not running', () => !h!.engine.actions.queue.hasInFlight(acc, h!.engine.actions.queue.forAccount(acc).map((x) => (x.p as { msgId: number }).msgId)));
    old();
    await rebuild('INBOX', [list, direct]);
    server!.allowCommands();
    await sent();
    expect(on('INBOX')).toEqual(['Direct', 'List']);
    expect(here('INBOX')).toEqual(['Direct', 'List']);
  });

  it.each(twoOrders)('a flag that waits goes to the right one after the folder was rebuilt (%s, %s)', async (o, then) => {
    await boot({ inbox: [mail('Old'), ...order(o)] });
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1000 });
    await act([idOf('INBOX', 'Direct')], { type: 'flag', flagged: true });
    await rebuild('INBOX', order(then));
    server!.allowCommands();
    await sent();
    expect(flagsOn('INBOX', 'Direct')).toContain('\\Flagged');
    expect(flagsOn('INBOX', 'List')).not.toContain('\\Flagged');
  });

  it('a flag for a mail that is gone does not go to the other one', async () => {
    await boot({ inbox: [direct, list] });
    await offline();
    await act([idOf('INBOX', 'Direct')], { type: 'flag', flagged: true });
    server!.resetMailbox('INBOX', [list]);
    await online();
    await sent();
    expect(flagsOn('INBOX', 'List')).not.toContain('\\Flagged');
  });

  it('a clean-up that waits does not take the other one', async () => {
    await boot({ inbox: [direct], folders: { Projects: [list] } });
    await offline();
    await act([idOf('INBOX', 'Direct')], { type: 'delete' });
    server!.resetMailbox('INBOX', [list]);
    await online();
    await sent();
    expect(on('INBOX')).toEqual(['List']);
  });

  it.each(orders.flatMap(([o]) => [['toast', o], ['History', o]] as const))('undo brings the right one back when Trash was rebuilt (%s, %s)', async (from, o) => {
    await boot({ inbox: [direct], folders: { Trash: [list] } });
    const end = await clean();
    await sent();
    await rebuild('Trash', order(o));
    const r = from === 'toast' ? (await undo(end.undoToken)).restored.length : (await undoLog(end.logId)).restored;
    expect(r).toBe(1);
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['Direct'], ['List']]);
  });

  it.each(['toast', 'History'])('undo says "gone" when only the other one is left in Trash (%s)', async (from) => {
    await boot({ inbox: [direct, mail('Other')], folders: { Trash: [list] } });
    const end = await clean();
    await sent();
    const other = server!.mailbox('Trash').messages.filter((m) => subjectOf(m.raw) === 'Other').map((m) => ({ raw: String(m.raw), flags: [] }));
    await rebuild('Trash', [list, ...other]);
    const r = from === 'toast' ? await undo(end.undoToken) : await undoLog(end.logId);
    expect(r).toMatchObject({ asked: 2, gone: 1, unsure: 0 });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['Other'], ['List']]);
  });
});

describe('Empty Trash next to moves that are not over', () => {
  const empty = () => call('folders.empty', { folderId: folder('Trash') });
  const restoredTo = (path: string) => waitFor(`here in ${path}`, () => here(path).includes('Back'));

  it('the move out is only refused for now: the mail is not deleted', async () => {
    await boot({ folders: { Trash: [mail('Back'), mail('Gone')] } });
    await offline();
    await act([idOf('Trash', 'Back')], { type: 'move', destFolderId: folder('INBOX') });
    await empty();
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000 });
    await online();
    for (let i = 0; i < 5; i++) await h!.engine.actions.flush(acc).catch(() => undefined);
    expect([...on('Trash'), ...on('INBOX')]).toContain('Back');
    server!.allowCommands();
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['Back'], []]);
    await restoredTo('INBOX');
  });

  it.each([true, false])('the answer to the move out is lost (UIDPLUS: %s): the mail is in the Inbox once', async (uidPlus) => {
    await boot({ folders: { Trash: [mail('Back'), mail('Gone')] }, plugins: DEFAULT_PLUGINS.filter((p) => uidPlus || p !== 'UIDPLUS') });
    await offline();
    await act([idOf('Trash', 'Back')], { type: 'move', destFolderId: folder('INBOX') });
    await empty();
    server!.loseAnswers(['UID MOVE']);
    await online();
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['Back'], []]);
    await restoredTo('INBOX');
  });

  it.each<['toast' | 'History', 'offline' | 'online' | 'refused']>([
    ['toast', 'offline'], ['History', 'offline'], ['toast', 'online'], ['History', 'online'], ['toast', 'refused'], ['History', 'refused'],
  ])('an undo after Empty Trash is honest (%s, %s)', async (from, how) => {
    await boot({ inbox: [mail('Back')], folders: { Trash: [mail('Gone')] } });
    const end = await clean();
    await sent();
    expect(on('Trash')).toEqual(['Back', 'Gone']);
    if (how !== 'online') await offline();
    await empty();
    const r = await (from === 'toast'
      ? undo(end.undoToken).then((u) => u.restored.length)
      : undoLog((await history())[0]!.id).then((u) => u.restored)
    ).catch(() => 0);
    if (how === 'refused') server!.rejectCommands(['UID MOVE']);
    if (how !== 'online') await online();
    await sent();
    const saved = on('INBOX').includes('Back');
    if (how === 'refused') {
      expect(saved).toBe(false);
      if (r === 1) expect(on('Trash')).toEqual(['Back']); // said "restored": then it must not be deleted for good
    } else expect([r, saved]).toEqual([saved ? 1 : 0, r === 1]);
  });

  it.each<['Trash' | 'Junk', 'delete' | 'spam', boolean]>([
    ['Trash', 'delete', false], ['Trash', 'delete', true], ['Junk', 'spam', false],
  ])('%s is emptied while a refused move into it still waits: the mail is shown where it is (%s, clean-up: %s)', async (path, type, cleanUp) => {
    await boot({ inbox: [mail('One'), mail('Stays', { from: 'bob@x.example' })], folders: { [path]: [mail('Gone')] } });
    await offline();
    if (cleanUp) await clean();
    else await act([idOf('INBOX', 'One')], { type });
    await call('folders.empty', { folderId: folder(path) });
    server!.rejectCommands(['UID MOVE']);
    await online();
    await sent();
    expect([on('INBOX'), on(path)]).toEqual([['One', 'Stays'], []]);
    expect([here('INBOX'), here(path)]).toEqual([['One', 'Stays'], []]);
    await sync('INBOX');
    expect(here('INBOX')).toEqual(['One', 'Stays']);
    rowsAreTrue('INBOX');
  });

  it.each<[string, (p: Record<string, unknown>) => object]>([
    ['queued by 0.6.20', ({ folderId, ids }) => ({ folderId, ids })],
    ['of a folder whose numbers were not known yet', (p) => ({ ...p, next: null })],
  ])('an Empty Trash %s deletes only what was hidden here', async (_, change) => {
    await boot({ folders: { Trash: [mail('Gone')] } });
    await offline();
    await empty();
    server!.deliver('Trash', mail('Unseen'));
    const { db } = h!.engine.ctx;
    const op = h!.engine.actions.queue.folderOps(acc)[0]!;
    op.p = change(op.p as never) as never;
    db.prepare('UPDATE pending_op SET payload_json = ? WHERE id = ?').run(JSON.stringify(op.p), op.id);
    await online();
    await sent();
    expect(on('Trash')).toEqual(['Unseen']);
    await sync('Trash');
    expect(here('Trash')).toEqual(['Unseen']);
  });

  it('an old Empty Trash does nothing in a folder that was rebuilt since', async () => {
    await boot({ folders: { Trash: [mail('One')] } });
    await offline();
    await empty();
    const op = h!.engine.actions.queue.folderOps(acc)[0]!;
    const { folderId, ids } = op.p as { folderId: number; ids: number[] };
    op.p = { folderId, ids } as never;
    server!.resetMailbox('Trash', [mail('Other')]);
    await online();
    await sent();
    expect(on('Trash')).toEqual(['Other']);
  });

  it.each([true, false])('the row number of a hidden mail was given to a new one: that one is not deleted (CONDSTORE: %s)', async (condstore) => {
    await boot({ folders: { Trash: [mail('Gone')] }, plugins: DEFAULT_PLUGINS.filter((p) => condstore || p !== 'CONDSTORE') });
    const id = idOf('Trash', 'Gone');
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1000 });
    await empty();
    await sync('Trash');
    expect(here('Trash')).toEqual([]); // still hidden, although the server has it
    const box = server!.mailbox('Trash');
    [...server!.raw.connections][0]!.expungeSpecificMessages(box, () => true);
    await sync('Trash');
    reuseIds(h!);
    server!.deliver('Trash', mail('New'));
    await sync('Trash');
    expect(idOf('Trash', 'New')).toBe(id);
    server!.allowCommands();
    await sent();
    expect(on('Trash')).toEqual(['New']);
    expect(here('Trash')).toEqual(['New']);
  });

  it('the folder it was going to is gone from the server: the mail is shown again', async () => {
    await boot({ inbox: [mail('One')], folders: { Junk: [] } });
    await offline();
    await act([idOf('INBOX', 'One')], { type: 'spam' });
    await call('folders.empty', { folderId: folder('Junk') });
    h!.engine.actions.foldersGone(acc, [h!.engine.ctx.folders.row(folder('Junk'))!]);
    expect(here('INBOX')).toEqual(['One']);
  });

  it('mail that was on its way into Trash is deleted with the rest, and an undo of that move does not bring it back by name only', async () => {
    await boot({ inbox: [mail('Back'), mail('Stays')] });
    await offline();
    const { undoToken } = await act([idOf('INBOX', 'Back')], { type: 'delete' });
    await empty();
    const r = await undo(undoToken).then((u) => u.restored.length, () => 0);
    await online();
    await sent();
    expect(on('INBOX')).toEqual(r === 1 ? ['Back', 'Stays'] : ['Stays']);
    expect(on('Trash')).toEqual([]);
  });
});

describe('the server says "not now" to one change', () => {
  const to = (path: string) => (p: { attributes?: { value?: unknown }[] }) => p.attributes?.[1]?.value === path;
  const flag = (path: string, subject: string) => act([idOf(path, subject)], { type: 'flag', flagged: true });
  const tried = () =>
    waitFor('nothing is on its way', async () => {
      await h!.engine.actions.flush(acc);
      return h!.engine.actions.queue.forAccount(acc).every((o) => !o.inFlight) && h!.engine.actions.queue.forAccount(acc).some((o) => o.attempts > 0);
    });

  it('changes of other mails and folders go on; later changes of the same mail wait, in their order', async () => {
    await boot({ inbox: [mail('One'), mail('Two')], folders: { Projects: [mail('Three')], Trash: [mail('Old')] } });
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000, when: to('Trash') });
    await offline();
    const one = idOf('INBOX', 'One');
    await act([one], { type: 'delete' });
    await flag('Trash', 'One');
    await act([idOf('INBOX', 'Two')], { type: 'move', destFolderId: folder('Archive') });
    await flag('Projects', 'Three');
    await call('folders.empty', { folderId: folder('Trash') });
    await call('folders.create', { accountId: acc, name: 'Fresh', parentPath: null });
    await online();
    await tried();
    expect(on('Archive')).toEqual(['Two']);
    expect(flagsOn('Projects', 'Three')).toContain('\\Flagged');
    expect(flagsOn('INBOX', 'One')).not.toContain('\\Flagged');
    expect(on('Trash')).toEqual(['Old']);
    expect(exists('Fresh')).toBe(false); // changes of folders keep their order
    expect(h!.engine.actions.queue.forAccount(acc).map((o) => o.kind)).toEqual(['move', 'flag', 'folderEmpty', 'folderCreate']);
    server!.allowCommands();
    await sent();
    expect([on('INBOX'), on('Trash'), exists('Fresh')]).toEqual([[], [], true]);
  });

  it('a folder that cannot be emptied now: mail for it and folder changes wait, the rest goes on', async () => {
    await boot({ inbox: [mail('One'), mail('Two')], folders: { Trash: [mail('Old')] } });
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1000 });
    await offline();
    await call('folders.empty', { folderId: folder('Trash') });
    await call('folders.create', { accountId: acc, name: 'Fresh', parentPath: null });
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Fresh') });
    await act([idOf('INBOX', 'Two')], { type: 'move', destFolderId: folder('Archive') });
    await online();
    await tried();
    expect([on('INBOX'), on('Archive'), on('Trash'), exists('Fresh')]).toEqual([['One'], ['Two'], ['Old'], false]);
    server!.allowCommands();
    await sent();
    expect([on('INBOX'), on('Trash'), on('Fresh')]).toEqual([[], [], ['One']]);
  });

  it('a folder that cannot be made now is not given up: mail for it waits, the rest goes on', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    server!.rejectNext(['CREATE'], { code: 'INUSE', times: 1000 });
    await offline();
    await call('folders.create', { accountId: acc, name: 'Fresh', parentPath: null });
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Fresh') });
    await act([idOf('INBOX', 'Two')], { type: 'delete' });
    await online();
    await tried();
    expect([on('INBOX'), on('Trash'), exists('Fresh')]).toEqual([['One'], ['Two'], false]);
    server!.allowCommands();
    await sent();
    expect([on('INBOX'), on('Fresh'), conflicts()]).toEqual([[], ['One'], []]);
  });

  it.each(['LIMIT', 'CONTACTADMIN'])('a folder that the server will never make ([%s]) does not hold up the rest for good', async (code) => {
    await boot({ inbox: [mail('Two')] });
    server!.rejectNext(['CREATE'], { code, times: 1000, text: 'Too many folders.' });
    await offline();
    await call('folders.create', { accountId: acc, name: 'Fresh', parentPath: null });
    await act([idOf('INBOX', 'Two')], { type: 'delete' });
    await online();
    await h!.engine.actions.flush(acc);
    await waitFor('deleted', () => on('Trash').length === 1, 5000);
    await waitFor('told', () => conflicts().length === 1);
    expect(conflicts()).toEqual([['create', 'Fresh']]);
  });

  it.each<['create' | 'rename' | 'delete', string]>([
    ['create', 'Too many requests.'], ['rename', 'Please try again later.'], ['delete', 'Rate limit hit, slow down.'], ['create', 'The mailbox is temporarily unavailable'],
  ])('a folder change (%s) that is refused only in words ("%s") waits', async (what, text) => {
    await boot({ folders: { Projects: [] } });
    server!.rejectNext(['CREATE', 'RENAME', 'DELETE'], { times: 1000, text });
    await offline();
    if (what === 'create') await call('folders.create', { accountId: acc, name: 'Fresh', parentPath: null });
    else if (what === 'rename') await call('folders.rename', { folderId: folder('Projects'), newName: 'Fresh' });
    else await call('folders.delete', { folderId: folder('Projects') });
    await online();
    await tried();
    expect([count(), conflicts()]).toEqual([1, []]);
    server!.allowCommands();
    await sent();
    expect([exists('Fresh'), exists('Projects'), conflicts()]).toEqual([what !== 'delete', what === 'create', []]);
  });

  it.each(['A', 'Un', 'e'])('the new name of the folder (%s) does not change what the server said', async (newName) => {
    await boot({ folders: { Projects: [] } });
    server!.rejectNext(['RENAME'], { times: 1000, ...(newName === 'e' ? { text: 'Please try again later.' } : { code: 'UNAVAILABLE', text: 'No' }) });
    await offline();
    await call('folders.rename', { folderId: folder('Projects'), newName });
    await online();
    await tried();
    expect([count(), conflicts()]).toEqual([1, []]);
  });

  it.each(['Temporary failure, try again later', 'too many requests'])('a folder change waits about ten minutes ("%s"), then it is taken back, and the reason was there', async (text) => {
    const SCALE = 0.002; // (1.2 seconds)
    await boot({ folders: { Projects: [] } }, { actionPauseScale: SCALE });
    server!.rejectNext(['RENAME'], { times: 1e6, text });
    const t = performance.now();
    await offline();
    await call('folders.rename', { folderId: folder('Projects'), newName: 'Fresh' });
    await online();
    await waitFor('tried', () => h!.engine.sessions.statuses()[0]?.pendingReason !== undefined);
    expect(h!.eventsOfType('account:status').at(-1)!.status.pendingReason).toBeTruthy();
    await waitFor('told', () => conflicts().length === 1, 10_000);
    const minutes = (performance.now() - t) / SCALE / 60_000;
    expect(minutes).toBeGreaterThan(9);
    expect(count()).toBe(0);
    expect(h!.engine.sessions.statuses()[0]!.pendingReason).toBeUndefined();
    await waitFor('the old name is back', () => h!.engine.ctx.folders.rowByPath(acc, 'Projects') !== null);
  });

  it.each(['renamed back', 'deleted'])('a folder change that waits holds up another one until the folder is %s', async (how) => {
    await boot({ folders: { Projects: [], 'Projects/Sub': [] } });
    server!.rejectNext(['RENAME'], { times: 1e6, text: 'Temporary failure, try again later' });
    await offline();
    const id = folder('Projects');
    await call('folders.rename', { folderId: id, newName: 'Fresh' });
    await call('folders.create', { accountId: acc, name: 'Other', parentPath: null });
    await online();
    await tried();
    expect([count(), exists('Other')]).toEqual([2, false]);
    if (how === 'deleted') await call('folders.delete', { folderId: id });
    else await call('folders.rename', { folderId: id, newName: 'Projects' });
    await waitFor('all of it is done', () => count() === 0, 5000);
    expect([exists('Projects'), exists('Fresh'), exists('Other'), conflicts()]).toEqual([how !== 'deleted', false, true, []]);
    // The folder in it stays, under its old name.
    expect(exists('Projects/Sub')).toBe(true);
    const paths = h!.engine.ctx.folders.rowsForAccount(acc).map((f) => f.path);
    expect(paths.filter((p) => /^(Projects|Fresh)/.test(p)).sort()).toEqual([...(how === 'deleted' ? [] : ['Projects']), 'Projects/Sub']);
  });

  it('a folder that was made since is about the old name: the rename stays in front', async () => {
    await boot({ folders: { Projects: [mail('One')] } });
    await offline();
    const id = folder('Projects');
    await call('folders.rename', { folderId: id, newName: 'Fresh' });
    await call('folders.create', { accountId: acc, name: 'Projects', parentPath: null });
    await call('folders.create', { accountId: acc, name: 'Other', parentPath: null });
    await call('folders.delete', { folderId: id });
    await online();
    await sent();
    expect([exists('Projects'), exists('Fresh'), exists('Other'), on('Projects')]).toEqual([true, false, true, []]);
  });

  it.each(['Too many folders.', 'Cannot create "Temporary, Busy" here', 'Folder Rate limits not allowed', 'Mailbox name not allowed, try again with another one'])('a folder change does not wait for ever ("%s")', async (text) => {
    await boot({});
    server!.rejectNext(['CREATE'], { times: 1000, text });
    await offline();
    await call('folders.create', { accountId: acc, name: text.includes('Rate limits') ? 'Rate limits' : 'Fresh', parentPath: null });
    await online();
    await waitFor('told', () => conflicts().length === 1, 5000);
    expect(count()).toBe(0);
  });

  it('a folder is not deleted while mail that has to come out of it waits', async () => {
    await boot({ inbox: [mail('Two')], folders: { Projects: [mail('One')] } });
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000, when: to('Archive') });
    await offline();
    await act([idOf('Projects', 'One')], { type: 'move', destFolderId: folder('Archive') });
    await call('folders.delete', { folderId: folder('Projects') });
    await act([idOf('INBOX', 'Two')], { type: 'delete' });
    await online();
    await tried();
    expect([on('Projects'), on('Trash')]).toEqual([['One'], ['Two']]);
    server!.allowCommands();
    await sent();
    expect([on('Archive'), exists('Projects')]).toEqual([['One'], false]);
  });

  it('a second mail that is the same in everything waits too', async () => {
    const twin = mail('Twin');
    await boot({ inbox: [twin, twin], plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE') });
    server!.rejectNext(['UID COPY'], { code: 'INUSE', times: 1 });
    await offline();
    for (const m of rows('INBOX')) await act([m.id], { type: 'move', destFolderId: folder('Projects') });
    await online();
    await sent();
    expect([on('INBOX'), on('Projects')]).toEqual([[], ['Twin', 'Twin']]);
  });

  it('too many requests: nothing else is sent for a while', async () => {
    await boot({ inbox: [mail('One')], folders: { Projects: [mail('Three')] } });
    let asked = 0;
    server!.rejectNext(['UID MOVE'], { code: 'THROTTLED', times: 1000, before: () => asked++ });
    await offline();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await flag('Projects', 'Three');
    await online();
    await tried();
    expect(flagsOn('Projects', 'Three')).not.toContain('\\Flagged');
    // Nor when the user does something else.
    const before = asked;
    await act([idOf('Projects', 'Three')], { type: 'markRead', read: true });
    await h!.engine.actions.drain();
    expect([asked, count()]).toEqual([before, 3]);
  });

  it('many of the same kind: after two refusals the rest of them is not tried now', async () => {
    await boot({ inbox: Array.from({ length: 5 }, (_, i) => mail(`M${i}`)), folders: { Projects: [mail('Three')] } });
    let asked = 0;
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000, before: () => asked++ });
    await offline();
    // (A flag in between, so every move is a batch of its own.)
    for (let i = 0; i < 5; i++) {
      await act([idOf('INBOX', `M${i}`)], { type: 'delete' });
      await act([idOf('Projects', 'Three')], { type: 'flag', flagged: i % 2 === 0 });
      if (i < 4) h!.engine.actions.queue.addRaw(acc, 'replied', { msgId: idOf('Projects', 'Three'), mid: '<Three@x>', folderId: folder('Projects'), flag: '\\Answered' });
    }
    (h!.engine.actions as unknown as { flush(a: string): Promise<void> }).flush = () => Promise.resolve();
    await online();
    delete (h!.engine.actions as unknown as { flush?: unknown }).flush;
    asked = 0;
    await h!.engine.actions.flush(acc);
    expect(asked).toBe(2);
    expect(flagsOn('Projects', 'Three')).toContain('\\Answered');

    // A new change goes at once, and nothing of the old ones is tried because of it.
    await act([idOf('Projects', 'Three')], { type: 'markRead', read: true });
    await waitFor('sent', () => flagsOn('Projects', 'Three').includes('\\Seen'));
    await h!.engine.actions.drain();
    expect([asked, count()]).toEqual([2, 5]);
  });

  it('a new change of the user is sent at once; what was refused is not tried again because of it', async () => {
    await boot({ inbox: [mail('One'), mail('Two')], folders: { Projects: [mail('Three')] } });
    let asked = 0;
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000, before: () => asked++, when: to('Archive') });
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Archive') });
    await h!.engine.actions.drain();
    expect([asked, count()]).toEqual([1, 1]);
    await flag('Projects', 'Three');
    await act([idOf('INBOX', 'Two')], { type: 'delete' });
    await waitFor('sent', () => on('Trash').length === 1 && flagsOn('Projects', 'Three').includes('\\Flagged'));
    await h!.engine.actions.drain();
    expect([asked, count()]).toEqual([1, 1]);
    // "Sync now", or a new connection, tries everything.
    await h!.engine.actions.flush(acc);
    expect(asked).toBe(2);
    server!.allowCommands();
    await sent();
    expect(on('Archive')).toEqual(['One']);
  });

  it('what depends on a change that rests waits too, also in a pass that does not try it', async () => {
    await boot({ inbox: [mail('Two')], folders: { Projects: [mail('One')], Other: [mail('Three')] } });
    let asked = 0;
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000, before: () => asked++, when: to('Archive') });
    const one = idOf('Projects', 'One');
    await act([one], { type: 'move', destFolderId: folder('Archive') });
    await h!.engine.actions.drain();
    await act([one], { type: 'flag', flagged: true });
    await call('folders.delete', { folderId: folder('Projects') }).catch(() => undefined);
    await act([idOf('INBOX', 'Two')], { type: 'delete' });
    await waitFor('sent', () => on('Trash').length === 1);
    await h!.engine.actions.drain();
    expect([asked, on('Projects'), flagsOn('Projects', 'One')]).toEqual([1, ['One'], []]);
    expect(h!.engine.actions.queue.forAccount(acc).map((o) => o.kind)).toEqual(['move', 'flag', 'folderDelete']);
    server!.allowCommands();
    await sent();
    expect([on('Archive'), exists('Projects')]).toEqual([['One'], false]);
    expect(flagsOn('Archive', 'One')).toContain('\\Flagged');
  });

  it('after some refusals the pass ends; the next one goes on behind them', async () => {
    const names = Array.from({ length: 9 }, (_, i) => `F${i}`);
    await boot({ inbox: names.map((n) => mail(`to ${n}`)), folders: { ...Object.fromEntries(names.map((n) => [n, []])), Projects: [mail('Three')] } });
    const asked: string[] = [];
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000, when: (p) => (asked.push(String(p.attributes![1]!.value)), true) });
    await offline();
    for (const n of names) await act([idOf('INBOX', `to ${n}`)], { type: 'move', destFolderId: folder(n) });
    await flag('Projects', 'Three');
    const { actions } = h!.engine;
    const real = actions.flush.bind(actions);
    actions.flush = () => Promise.resolve();
    await online();
    actions.flush = real;
    await actions.flush(acc);
    expect(asked).toEqual(names.slice(0, 6));
    expect(flagsOn('Projects', 'Three')).not.toContain('\\Flagged');
    (actions as unknown as { kick(a: string): void }).kick(acc);
    await actions.drain();
    expect(asked).toEqual(names);
    expect(flagsOn('Projects', 'Three')).toContain('\\Flagged');
  });
});

describe('"not now", with the pauses of the real app (all ten times shorter)', () => {
  const SCALE = 0.1;
  const names = Array.from({ length: 14 }, (_, i) => `F${i}`);
  let refusals = 0;
  async function start(many: string[], more: FakeImapOptions = {}): Promise<void> {
    await boot({ ...more, folders: { ...Object.fromEntries(many.map((n) => [n, [mail(`in ${n}`)]])), ...more.folders } }, { actionPauseScale: SCALE });
    refusals = 0;
    // (Flags: a refused STORE fails as an error, like most commands. The folder is seen in its SELECT.)
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1e6, before: () => refusals++, when: (p) => JSON.stringify(p.attributes).includes('Flagged') });
  }
  /** How long a new delete needs to get to the server, as if the pauses were the real ones. */
  async function newDelete(subject: string): Promise<number> {
    const t = performance.now();
    await act([idOf('INBOX', subject)], { type: 'delete' });
    await waitFor(`${subject} deleted`, () => on('Trash').includes(subject), 20_000);
    return (performance.now() - t) / SCALE;
  }
  const tries = () => h!.engine.actions.queue.forAccount(acc).filter((o) => o.kind === 'flag').map((o) => o.attempts);

  it('14 folders are not ready: every one is tried, not too often, and a new change goes at once', { timeout: 40_000 }, async () => {
    const subjects = ['A', 'B', 'C', 'D'];
    await start(names, { inbox: subjects.map((s) => mail(s)) });
    const from = performance.now();
    for (const n of names) await act([idOf(n, `in ${n}`)], { type: 'flag', flagged: true });
    const took: number[] = [];
    for (const s of subjects) {
      took.push(await newDelete(s));
      await new Promise((r) => setTimeout(r, 700));
    }
    expect(Math.max(...took)).toBeLessThan(20_000); // (0.5 to 2 s; more than 45 s when it waits for the others)
    await waitFor('every one was tried', () => tries().every((n) => n > 0), 3000);
    const minutes = (performance.now() - from) / SCALE / 60_000;
    await waitFor('one command for one try', () => refusals === tries().reduce((a, b) => a + b, 0), 3000);
    expect(Math.max(...tries())).toBeLessThanOrEqual(3 + Math.ceil(minutes * 3));
    server!.allowCommands();
    await waitFor('all of them went by themselves', () => count() === 0, 30_000);
    for (const n of names) expect(flagsOn(n, `in ${n}`)).toContain('\\Flagged');
  });

  it('two mails that are never ready do not hold up the others of their folder', { timeout: 40_000 }, async () => {
    const good = ['G0', 'G1', 'G2', 'G3', 'G4'];
    await boot({ inbox: [mail('Bad 1'), mail('Bad 2'), ...good.map((s) => mail(s))] }, { actionPauseScale: SCALE });
    const bad = ['Bad 1', 'Bad 2'].map((s) => uidOn('INBOX', s));
    let refused = 0;
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 1e6, before: () => refused++, when: (p) => bad.some((u) => String(p.attributes?.[0]?.value).split(',').includes(String(u))) });
    await act([idOf('INBOX', 'Bad 1')], { type: 'flag', flagged: true });
    await act([idOf('INBOX', 'Bad 2')], { type: 'markRead', read: true }); // (another command of the same kind)
    await h!.engine.actions.drain();
    for (const s of good) {
      if (s === 'G1') await waitFor('both were refused some times', () => tries().length === 2 && Math.min(...tries()) >= 3, 20_000);
      const t = performance.now();
      await act([idOf('INBOX', s)], { type: 'flag', flagged: true });
      await waitFor(`${s} flagged`, () => flagsOn('INBOX', s).includes('\\Flagged'), 20_000);
      expect((performance.now() - t) / SCALE).toBeLessThan(8000);
    }
    expect(refused).toBeLessThan(20);
    expect(count()).toBe(2);
  });
});

describe('a mail with a move that waits', () => {
  /** The server is there, but it moves nothing for now. */
  const busy = () => server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1000 });

  it('is not shown again by a sync of the folder it leaves, also when that folder was rebuilt', async () => {
    await boot({ inbox: [mail('Old'), mail('One'), mail('Two')] });
    busy();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    const again = server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw), flags: [] }));
    server!.resetMailbox('INBOX', [...again].reverse());
    await sync('INBOX');
    expect(here('INBOX')).toEqual(['Old', 'Two']);
    expect(here('Trash')).toEqual(['One']);
    server!.allowCommands();
    await sent();
    expect(on('INBOX')).toEqual(['Old', 'Two']);
    expect(on('Trash')).toEqual(['One']);
    rowsAreTrue('INBOX');
    rowsAreTrue('Trash');
  });

  it('comes back at its new number when the move is undone after the folder was rebuilt', async () => {
    await boot({ inbox: [mail('Old'), mail('One'), mail('Two')] });
    busy();
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'delete' });
    const again = server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw), flags: [] }));
    server!.resetMailbox('INBOX', [...again].reverse());
    await sync('INBOX');
    await offline();
    expect(await undo(undoToken)).toMatchObject({ asked: 1, later: 0, gone: 0 });
    expect(here('INBOX')).toEqual(['Old', 'One', 'Two']);
    rowsAreTrue('INBOX');
    expect(count()).toBe(0);
  });

  it('two mails that look the same: only the one that leaves is hidden', async () => {
    await boot({ inbox: [mail('Old')] });
    const twin = mail('Twin');
    server!.deliver('INBOX', twin);
    server!.deliver('INBOX', twin);
    await sync('INBOX');
    busy();
    await act([idOf('INBOX', 'Twin')], { type: 'delete' });
    const again = server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw), flags: [] }));
    server!.resetMailbox('INBOX', again);
    await sync('INBOX');
    expect(here('INBOX')).toEqual(['Old', 'Twin']);
    server!.allowCommands();
    await sent();
    expect(on('INBOX')).toEqual(['Old', 'Twin']);
    expect(on('Trash')).toEqual(['Twin']);
    rowsAreTrue('INBOX');
    expect(here('INBOX')).toEqual(['Old', 'Twin']);
  });

  it('a clean-up after an undo that still waits: it is counted, in the History, and can be undone', async () => {
    await boot({ inbox: [mail('One')] });
    await clean();
    await sent();
    await offline();
    await undoLog((await history())[0]!.id);
    expect(here('INBOX')).toEqual(['One']);
    const end = await clean();
    expect(end).toMatchObject({ done: 1, undoCount: 1 });
    expect((await history())[0]).toMatchObject({ count: 1, restored: 0 });
    await online();
    await sent();
    expect(on('Trash')).toEqual(['One']);
    expect((await undo(end.undoToken)).restored).toHaveLength(1);
    await sent();
    expect(on('INBOX')).toEqual(['One']);
  });

  it('a clean-up that finds a flag from the phone leaves the mail where the user was moving it', async () => {
    await boot({ inbox: [mail('One')] });
    await offline();
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Projects') });
    expect(await clean()).toMatchObject({ done: 1 });
    await server!.setFlags('INBOX', uidOn('INBOX', 'One'), { add: ['\\Flagged'] });
    await online();
    await sent();
    expect(on('Projects')).toEqual(['One']);
    expect(here('Projects')).toEqual(['One']);
    expect(on('Trash')).toEqual([]);
    expect(await history()).toEqual([]);
  });

  it('the server can only copy, and the answer was lost: mail that was flagged since is not taken away', async () => {
    await boot({ inbox: [mail('One'), mail('Two')], plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE') });
    server!.loseAnswers(['UID COPY']);
    await clean();
    await waitFor('the copies are there', () => on('Trash').length === 2);
    await offline();
    await server!.setFlags('INBOX', uidOn('INBOX', 'One'), { add: ['\\Flagged'] });
    await online();
    await sent();
    expect(on('INBOX')).toEqual(['One']);
    expect(flagsOn('INBOX', 'One')).toContain('\\Flagged');
    await waitFor('here too', () => here('INBOX').length === 1);
    expect((await history())[0]).toMatchObject({ count: 1 });
  });

  it('Gmail: a clean-up counts a mail once when one of its copies is on its way to another folder', async () => {
    const m = mail('One');
    await boot({ inbox: [m], folders: { Projects: [m] } });
    h!.engine.ctx.db.prepare("UPDATE account SET provider = 'gmail' WHERE id = ?").run(acc);
    await offline();
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Archive') });
    expect(await clean()).toMatchObject({ done: 1 });
    expect([here('Projects'), here('Archive'), here('Trash')]).toEqual([[], [], ['One']]);
    expect(await clean()).toMatchObject({ done: 0 });
    expect(await history()).toHaveLength(1);
  });

  it('undo online while the server does not answer the question: "not sure yet", never "gone"; later it works', async () => {
    const id = `<${'x'.repeat(8)}@x>`;
    await boot({ inbox: [mail('One', { id }), mail('Two'), mail('NoId', { id: null })] });
    const end = await clean();
    await sent();
    await sync('Trash');
    // Older than what is kept of Trash here: only the server knows.
    for (const s of ['One', 'NoId']) h!.engine.ctx.messages.deleteById(idOf('Trash', s));
    server!.rejectCommands(['UID SEARCH', 'UID FETCH'], 'Server error');
    expect(await undoLog(end.logId)).toEqual({ asked: 3, restored: 1, gone: 0, later: 0, unsure: 2 });
    expect((await history())[0]).toMatchObject({ count: 3, asked: 3, restored: 1, gone: 0, unsure: 2, undone: false });
    server!.allowCommands();
    expect(await undoLog(end.logId)).toEqual({ asked: 2, restored: 2, gone: 0, later: 0, unsure: 0 });
    expect((await history())[0]).toMatchObject({ asked: 3, restored: 3, unsure: 0, undone: true });
    await sent();
    expect(on('INBOX')).toEqual(['NoId', 'One', 'Two']);
  });

  it('moves that were sent but not answered are counted; moves that only wait are not', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    server!.loseAnswers(['UID MOVE'], 1000);
    const end = await clean();
    expect(end.unsure).toBe(0);
    await waitFor('sent', () => on('Trash').length === 2);
    await offline();
    const { logId } = end;
    await waitFor('not running', () => h!.engine.actions.unanswered(new Set([logId!])) === 2);
    expect(h!.engine.actions.unanswered(new Set([logId! + 1]))).toBe(0);
  });

  it('undo while a flagged mail is being held back: that one was never moved, so it is in no number', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    await server!.setFlags('INBOX', uidOn('INBOX', 'One'), { add: ['\\Flagged'] });
    const hold = server!.holdCommands(['UID MOVE']);
    const end = await clean();
    expect(end).toMatchObject({ done: 2 });
    await waitFor('the move is on its way', () => hold.held() === 1);
    const undone = undoLog(end.logId);
    await new Promise((r) => setTimeout(r, 50));
    hold.release();
    expect(await undone).toEqual({ asked: 1, restored: 1, gone: 0, later: 0, unsure: 0 });
    expect(await history()).toMatchObject([{ count: 1, asked: 1, restored: 1, gone: 0 }]);
    await sent();
    expect(on('INBOX')).toEqual(['One', 'Two']);
  });
});

describe('rare answers of the server, and nothing is lost without a word', () => {
  const noMove = DEFAULT_PLUGINS.filter((p) => p !== 'MOVE');
  const folderEvents = () => h!.eventsOfType('folder:conflict');
  const trash = () => folder('Trash');
  const make = (name: string) => call<{ id: number }>('folders.create', { accountId: acc, parentPath: null, name });
  const move = (ids: number[], destFolderId: number) => act(ids, { type: 'move', destFolderId });
  const del = (path: string) => call('folders.delete', { folderId: folder(path) });

  // ----- a brand-new folder -----
  it.each(['MOVE and UIDPLUS', 'no UIDPLUS', 'no MOVE', 'none of them'])('mail is moved into a brand-new folder, and the folder is deleted at once (%s)', async (what) => {
    const lack = what === 'no UIDPLUS' ? ['UIDPLUS'] : what === 'no MOVE' ? ['MOVE'] : what === 'none of them' ? ['MOVE', 'UIDPLUS'] : [];
    await boot({ inbox: [mail('One'), mail('Two'), mail('Three')], plugins: DEFAULT_PLUGINS.filter((p) => !lack.includes(p)) });
    const f = await make('New');
    await move([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], f.id);
    await sent();
    expect(h!.engine.ctx.folders.syncState(f.id)!.uidnext).toBeNull(); // (it was never synced)
    await del('New');
    expect([exists('New'), folderEvents()]).toEqual([false, []]);
    await sync('INBOX');
    expect([here('INBOX'), on('INBOX')]).toEqual([['Three'], ['Three']]);
  });

  it.each(['before', 'after'])('the phone puts a mail into the brand-new folder that was never seen here (%s ours): nothing is deleted', async (when) => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    const f = await make('New');
    if (when === 'before') server!.deliver('New', mail('Unseen'));
    await move([idOf('INBOX', 'One')], f.id);
    await sent();
    if (when === 'after') server!.deliver('New', mail('Unseen'));
    await expect(del('New')).rejects.toMatchObject({ appError: { code: 'SERVER_REJECTED' } });
    expect(on('New')).toEqual(['One', 'Unseen']);
    expect(folderEvents()).toMatchObject([{ op: 'delete', folderName: 'New', reason: 'notEmpty' }]);
    await waitFor('it is shown', () => h!.engine.ctx.folders.rowByPath(acc, 'New') !== null && here('New').length === 2);
  });

  it('only the phone put mail into the brand-new folder: nothing is deleted', async () => {
    await boot({ inbox: [mail('One')] });
    await make('New');
    server!.deliver('New', mail('Unseen'));
    await expect(del('New')).rejects.toMatchObject({ appError: { code: 'SERVER_REJECTED' } });
    expect(on('New')).toEqual(['Unseen']);
  });

  // ----- a renamed folder that is gone -----
  it.each(['deleted', 'still there'])('a renamed folder is gone from the server: it is said where the mail for it is now (its old folder is %s)', async (what) => {
    await boot({ folders: { P: [mail('One')], Q: [mail('Two')] } });
    await offline();
    await call('folders.rename', { folderId: folder('Q'), newName: 'R' });
    await move([idOf('P', 'One')], folder('R'));
    if (what === 'deleted') await del('P');
    await server!.withClient((c) => c.mailboxDelete('Q'));
    await online();
    await sent();
    const [e, ...more] = folderEvents();
    expect([e, more]).toMatchObject([{ op: 'rename', folderName: 'Q', reason: 'gone' }, []]);
    if (what === 'deleted') expect([on('Trash'), e!.mailTo, exists('P')]).toEqual([['One'], trash(), false]);
    else expect([on('P'), 'mailTo' in e!]).toEqual([['One'], false]);
  });

  it.each(['deleted', 'still there'])('the same for a folder without a change of its own (its old folder is %s)', async (what) => {
    await boot({ folders: { P: [mail('One')], Q: [mail('Two')] } });
    await offline();
    await move([idOf('P', 'One')], folder('Q'));
    if (what === 'deleted') await del('P');
    await server!.withClient((c) => c.mailboxDelete('Q'));
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1e6 }); // the move still waits when the folder list is read
    await online();
    await h!.engine.sessions.get(acc).discoverFolders();
    expect(h!.engine.ctx.folders.rowByPath(acc, 'Q')).toBeNull();
    server!.allowCommands();
    await sent();
    if (what === 'deleted') {
      expect([on('Trash'), exists('P')]).toEqual([['One'], false]);
      expect(folderEvents()).toMatchObject([{ folderName: 'Q', reason: 'gone', mailTo: trash() }]);
    } else expect([on('P'), here('P'), folderEvents()]).toEqual([['One'], ['One'], []]);
  });

  // ----- pins and snoozes of mail that comes back by itself -----
  it.each(['the move', 'the new folder', 'the move after a second one', 'the folder is gone', 'the folder is gone while the move is sent'])('the server refuses %s: the mail is back with its pin and its snooze', async (what) => {
    await boot({ inbox: [mail('One'), mail('Two')], folders: { Q: [] } });
    const [one, two] = [idOf('INBOX', 'One'), idOf('INBOX', 'Two')];
    const until = Date.now() + 86_400_000;
    h!.engine.ctx.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(one);
    await call('snooze.set', { messageIds: [two], until });
    await offline();
    if (what === 'the new folder') await move([one, two], (await make('New')).id);
    else if (what.startsWith('the folder is gone')) await move([one, two], folder('Q'));
    else await act([one, two], { type: 'delete' });
    if (what === 'the move after a second one') await move([one, two], folder('Archive'));
    server!.rejectNext(['UID MOVE', 'CREATE'], { code: what === 'the folder is gone' ? 'INUSE' : 'NOPERM', times: 1e6 });
    if (what === 'the folder is gone') await server!.withClient((c) => c.mailboxDelete('Q'));
    if (what === 'the folder is gone while the move is sent') {
      server!.allowCommands();
      const held = server!.holdCommands(['UID MOVE']);
      await online();
      await waitFor('it is sent', () => held.held() > 0);
      h!.engine.actions.foldersGone(acc, [h!.engine.ctx.folders.rowByPath(acc, 'Q')!]); // (the folder list was read just now)
      held.release();
    } else await online();
    if (what === 'the folder is gone') await h!.engine.sessions.get(acc).discoverFolders();
    await sent();
    expect(on('INBOX')).toEqual(['One', 'Two']);
    const marks = h!.engine.ctx.db.prepare('SELECT subject, pinned_at, snoozed_until FROM message WHERE folder_id = ? ORDER BY subject').raw();
    expect(marks.all(folder('INBOX'))).toEqual([['One', 5, null], ['Two', null, until]]);
    await waitFor('counted', async () => (await call<{ total: number }>('snooze.count')).total === 1);
  });

  const DAY = 86_400_000;
  type Marks = [pinned: boolean, snoozedDays: number | null];
  type Mine = [string, Marks, (id: number) => Promise<unknown>, Marks];
  const pin = (pinned: boolean) => (id: number) => call('pin.set', { messageIds: [id], pinned });
  const snooze = (days: number) => (id: number) => call('snooze.set', { messageIds: [id], until: now + days * DAY });
  const now = Date.now();
  const marksCases: Mine[] = [
    ['a pin', [false, null], pin(true), [true, null]],
    ['a snooze', [false, null], snooze(2), [false, 2]],
    ['another snooze', [false, 1], snooze(2), [false, 2]],
    ['a pin, and the snooze from before stays', [false, 1], pin(true), [true, 1]],
    ['no pin any more', [true, null], async (id) => (await pin(true)(id), await pin(false)(id)), [false, null]],
    ['no snooze any more', [true, 1], async (id) => (await snooze(2)(id), await call('snooze.clear', { messageIds: [id] })), [true, null]],
  ];
  for (const when of ['while the move waits', 'while it is sent']) {
    it.each(marksCases)(`what the user puts on the mail in its new folder counts, when the move is refused: %s (${when})`, async (_what, [pinned, days], change, expected) => {
      await boot({ inbox: [mail('One')], folders: { P: [] } });
      const id = idOf('INBOX', 'One');
      if (pinned) await pin(true)(id);
      if (days !== null) await snooze(days)(id);
      await offline();
      await move([id], folder('P'));
      if (when === 'while the move waits') await change(id);
      let after = Promise.resolve<unknown>(null);
      server!.rejectNext(['UID MOVE'], { code: 'NOPERM', before: () => (when === 'while it is sent' ? (after = change(id)) : null) });
      await online();
      await sent();
      await after;
      expect([on('INBOX'), h!.engine.ctx.messages.row(id)?.folder_id]).toEqual([['One'], folder('INBOX')]);
      const row = h!.engine.ctx.messages.row(id)!;
      expect([row.pinned_at !== null, row.snoozed_until]).toEqual([expected[0], expected[1] === null ? null : now + expected[1] * DAY]);
    });
  }

  it.each([['Trash', 'is still there'], ['Trash', 'is rebuilt'], ['Archive', 'is still there'], ['Archive', 'is rebuilt']])('a mail that could not leave %s is not hidden there by its new snooze (the folder %s)', async (from, what) => {
    const one = mail('One');
    await boot({ folders: { [from]: [one], P: [] } });
    const id = idOf(from, 'One');
    await offline();
    await move([id], folder('P'));
    await snooze(2)(id);
    await pin(true)(id);
    if (what === 'is rebuilt') server!.resetMailbox(from, [one]);
    server!.rejectNext(['UID MOVE'], { code: 'NOPERM' });
    await online();
    await sent();
    const marks = () => h!.engine.ctx.db.prepare('SELECT pinned_at IS NOT NULL, snoozed_until FROM message WHERE folder_id = ?').raw().get(folder(from));
    await waitFor('it is here', () => marks() !== undefined);
    expect([on(from), marks()]).toEqual([['One'], [from === 'Trash' ? 0 : 1, null]]);
  });

  // ----- no MOVE command, and the server never lets us delete the first one -----
  const refuse = () => server!.rejectNext(['UID STORE'], { code: 'NOPERM', times: 1e6, when: (c) => JSON.stringify(c.attributes).includes('\\\\Deleted') });
  const failed = () => h!.eventsOfType('action:failed');

  it.each(['UIDPLUS', 'no UIDPLUS'])('Delete is pressed again and again: one copy in Trash, and the user is told (%s)', async (what) => {
    const plugins = noMove.filter((p) => what === 'UIDPLUS' || p !== 'UIDPLUS');
    await boot({ inbox: [mail('One'), mail('Two')], plugins });
    refuse();
    for (let i = 1; i <= 3; i++) {
      await act([idOf('INBOX', 'One')], { type: 'delete' });
      await sent();
      expect([on('INBOX'), on('Trash')]).toEqual([['One', 'Two'], ['One']]);
      expect(failed()).toHaveLength(i);
      expect(failed()[i - 1]).toMatchObject({ kind: 'delete', copyIn: trash() });
      if (i === 2) await sync('Trash');
    }
    await waitFor('both are shown', () => here('INBOX').length === 2 && here('Trash').length === 1);
    // Allowed again: it goes, and there is still one.
    server!.allowCommands();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['Two'], ['One']]);
    await sync('Trash');
    await sync('INBOX');
    expect([here('INBOX'), here('Trash')]).toEqual([['Two'], ['One']]);
  });

  it.each(['UIDPLUS', 'no UIDPLUS'])('an undo left a copy in Trash: Delete makes no second one there (%s)', async (what) => {
    await boot({ inbox: [mail('One')], plugins: noMove.filter((p) => what === 'UIDPLUS' || p !== 'UIDPLUS') });
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    await sync('Trash');
    refuse();
    await undo(undoToken);
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['One'], ['One']]);
    await waitFor('it is shown', () => here('INBOX').length === 1);
    for (let i = 0; i < 2; i++) {
      await act([idOf('INBOX', 'One')], { type: 'delete' });
      await sent();
      expect([on('INBOX'), on('Trash')]).toEqual([['One'], ['One']]);
    }
  });

  it('the copy is taken out of Trash: the next Delete makes a new one', async () => {
    await boot({ inbox: [mail('One')], plugins: noMove });
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    server!.mailbox('Trash').messages.length = 0; // (the phone may delete there)
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['One'], ['One']]);
  });

  it.each(['set', 'taken away'])('the copy in Trash is older than what the user did since (a star that is %s)', async (what) => {
    await boot({ inbox: [mail('One', { flags: what === 'set' ? [] : ['\\Flagged'] })], plugins: noMove });
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    await act([idOf('INBOX', 'One')], { type: 'flag', flagged: what === 'set' });
    await act([idOf('INBOX', 'One')], { type: 'markRead', read: true });
    await sent();
    server!.allowCommands();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['One']]);
    expect(flagsOn('Trash', 'One').filter((f) => f !== '\\Recent').sort()).toEqual(what === 'set' ? ['\\Flagged', '\\Seen'] : ['\\Seen']);
  });

  it('the server refuses the star on the older copy: the mail is moved all the same', async () => {
    await boot({ inbox: [mail('One')], plugins: noMove });
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    server!.allowCommands();
    await act([idOf('INBOX', 'One')], { type: 'flag', flagged: true });
    await sent();
    server!.rejectNext(['UID STORE'], { times: 1e6, when: (c) => JSON.stringify(c.attributes).includes('\\\\Flagged') });
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['One']]);
    expect(here('INBOX')).toEqual([]);
  });

  it('the folder is rebuilt while its copy gets the star: no other mail is deleted for it', async () => {
    await boot({ inbox: [mail('One')], plugins: noMove });
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    server!.allowCommands();
    await act([idOf('INBOX', 'One')], { type: 'flag', flagged: true });
    await sent();
    const uid = server!.mailbox('INBOX').messages[0]!.uid;
    server!.rejectNext(['UID STORE'], {
      when: (c) => JSON.stringify(c.attributes).includes('\\\\Flagged'),
      // Another mail has the number now.
      before: () => server!.resetMailbox('INBOX', [mail('Other'), mail('One')]),
    });
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect(uid).toBe(1);
    expect(on('INBOX')).toContain('Other');
    expect(on('Trash')).toEqual(['One']);
    // (What the rebuilt folder still has is shown.)
    await sync('INBOX');
    await sync('Trash');
    expect([here('INBOX'), here('Trash')]).toEqual([on('INBOX'), on('Trash')]);
  });

  /** One is starred since its copy was made. Right after Letterdock looked for the copy, this happens. */
  async function whenCopyIsFound(target: string, then: (one: SeedMessage) => void): Promise<void> {
    const one = mail('One');
    await boot({ inbox: [one], folders: { P: [] }, plugins: noMove });
    refuse();
    const again = () => move([idOf('INBOX', 'One')], folder(target));
    await again();
    await sent();
    await act([idOf('INBOX', 'One')], { type: 'flag', flagged: true });
    await sent();
    expect([on('INBOX'), on(target)]).toEqual([['One'], ['One']]);
    server!.allowCommands();
    /** What each connection opened (a sync opens the target too, on another one). */
    const opened = new Map<unknown, unknown[]>();
    let over = false;
    for (const name of ['SELECT', 'EXAMINE']) {
      const open = server!.raw.getCommandHandler(name);
      if (!open) throw new Error(name);
      server!.raw.setCommandHandler(name, (conn, parsed, data, callback) => {
        const path = (parsed as { attributes?: { value?: unknown }[] }).attributes?.[0]?.value;
        const list = [...(opened.get(conn) ?? []), path].slice(-3);
        opened.set(conn, list);
        if (over || list.join() !== ['INBOX', target, 'INBOX'].join()) return open(conn, parsed, data, callback);
        over = true;
        then(one);
        return open(conn, parsed, data, callback);
      });
    }
    await again();
    await sent();
    expect(over).toBe(true);
  }

  it('the target is rebuilt before its copy gets the star: no other mail gets it', async () => {
    await whenCopyIsFound('P', (one) => server!.resetMailbox('P', [mail('Other'), one]));
    expect([on('INBOX'), on('P')]).toEqual([[], ['One', 'Other']]);
    expect([flagsOn('P', 'Other'), flagsOn('P', 'One')].map((l) => l.includes('\\Flagged'))).toEqual([false, true]);
  });

  it('the target is deleted before its copy gets the star: the mail is not lost', async () => {
    await whenCopyIsFound('P', () => (server!.raw as unknown as { deleteMailbox(path: string): void }).deleteMailbox('P'));
    expect([...on('INBOX'), ...(exists('P') ? on('P') : [])]).toEqual(['One']);
  });

  /** What the user does, with the mail in the Inbox and with its copy in Trash; then the flags in Trash. */
  type Both = [string, string[], Record<string, unknown> | null, Record<string, unknown>, string[]];
  it.each<Both>([
    ['a star', [], null, { type: 'flag', flagged: true }, ['\\Flagged']],
    ['a star that is taken away', ['\\Flagged'], null, { type: 'flag', flagged: false }, []],
    ['read', [], null, { type: 'markRead', read: true }, ['\\Seen']],
    ['unread', ['\\Seen'], null, { type: 'markRead', read: false }, []],
    ['read, and a star on the first one', [], { type: 'flag', flagged: true }, { type: 'markRead', read: true }, ['\\Flagged', '\\Seen']],
  ])('what the user did with the copy in Trash stays (%s)', async (_what, flags, first, copy, expected) => {
    await boot({ inbox: [mail('One', { flags })], plugins: noMove });
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    await sync('Trash');
    if (first) await act([idOf('INBOX', 'One')], first);
    await act([idOf('Trash', 'One')], copy);
    await sent();
    server!.allowCommands();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['One']]);
    expect(flagsOn('Trash', 'One').filter((f) => f !== '\\Recent').sort()).toEqual(expected);
  });

  it('the copy got the star, and the user takes it away there: it stays away', async () => {
    await boot({ inbox: [mail('One')], plugins: noMove });
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    await act([idOf('INBOX', 'One')], { type: 'flag', flagged: true });
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect(flagsOn('Trash', 'One')).toContain('\\Flagged');
    await sync('Trash');
    await act([idOf('Trash', 'One')], { type: 'flag', flagged: false });
    await sent();
    server!.allowCommands();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['One']]);
    expect(flagsOn('Trash', 'One')).not.toContain('\\Flagged');
  });

  it.each(['the copy', 'the first one'])('the connection breaks after the copy was made, and another device puts a star on %s', async (which) => {
    await boot({ inbox: [mail('One')], plugins: noMove });
    let broke = false;
    server!.rejectNext(['UID STORE'], {
      when: (c) => JSON.stringify(c.attributes).includes('\\\\Deleted'),
      before: () => {
        broke = true;
        server!.mailbox(which === 'the copy' ? 'Trash' : 'INBOX').messages[0]!.flags.push('\\Flagged');
        server!.dropConnections();
      },
    });
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await waitFor('it broke', () => broke);
    await waitFor('connected again', () => state() === 'online');
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['One']]);
    expect(flagsOn('Trash', 'One')).toContain('\\Flagged');
  });

  it.each(['', ', and Trash is emptied'])('the copy in Trash is moved out, and then the first one is deleted: one of them is not the other%s', async (more) => {
    await boot({ inbox: [mail('One')], plugins: noMove });
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    await waitFor('both are shown', () => here('INBOX').length === 1 && here('Trash').length === 1);
    server!.allowCommands();
    await offline();
    const copy = idOf('Trash', 'One');
    await act([copy], { type: 'move', destFolderId: folder('Archive') });
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    if (more) await call('folders.empty', { folderId: folder('Trash') });
    await act([copy], { type: 'move', destFolderId: folder('Junk') }); // (this move is behind the others now)
    await online();
    await sent();
    const all = () => ['INBOX', 'Archive', 'Junk', 'Trash'];
    expect(all().map(on)).toEqual([[], [], ['One'], more ? [] : ['One']]);
    for (const p of all()) await sync(p);
    expect(all().map(here)).toEqual(all().map(on));
  });

  it('it was not written down which flags the copy had: nothing is taken away from it', async () => {
    await boot({ inbox: [mail('One')], plugins: noMove });
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    h!.engine.ctx.db.prepare("UPDATE kv SET v = json_remove(v, '$.flags') WHERE k LIKE 'copied:%'").run();
    await sync('Trash');
    await act([idOf('Trash', 'One')], { type: 'flag', flagged: true });
    await act([idOf('INBOX', 'One')], { type: 'markRead', read: true });
    await sent();
    server!.allowCommands();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['One']]);
    expect(flagsOn('Trash', 'One')).toEqual(expect.arrayContaining(['\\Flagged', '\\Seen']));
  });

  it('two mails that look the same: each one has its copy', async () => {
    const twin = mail('One');
    await boot({ inbox: [twin, twin], folders: { Trash: [twin] }, plugins: noMove });
    const [a, b] = rows('INBOX').map((m) => m.id);
    refuse();
    await act([a!], { type: 'delete' });
    await sent();
    expect(on('Trash')).toHaveLength(2);
    await act([a!], { type: 'delete' });
    await sent();
    expect(on('Trash')).toHaveLength(2);
    server!.allowCommands();
    await act([a!, b!], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([[], ['One', 'One', 'One']]);
  });

  it('the same mail in two folders, with the same number in both: each one has its copy', async () => {
    const twin = mail('One');
    await boot({ inbox: [twin], folders: { P: [twin] }, plugins: noMove });
    refuse();
    for (const p of ['INBOX', 'P', 'INBOX', 'P']) {
      await act([idOf(p, 'One')], { type: 'delete' });
      await sent();
    }
    expect([on('INBOX'), on('P'), on('Trash')]).toEqual([['One'], ['One'], ['One', 'One']]);
  });

  it('after a restart the copy is still known', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'letterdock-copy-'));
    dirs.push(dir);
    const o = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map<string, string>() };
    await boot({ inbox: [mail('One')], plugins: noMove }, o);
    refuse();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    await h!.cleanup();
    h = await createHarness(server!, o);
    h.engine.start();
    await ready();
    await act([idOf('INBOX', 'One')], { type: 'delete' });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['One'], ['One']]);
  });
});

describe('what the user put on a mail that has to be read from the server again', () => {
  const notes = (): unknown[] => h!.engine.ctx.db.prepare("SELECT k FROM kv WHERE k LIKE 'marks_wait%'").pluck().all();
  const flagList = (path: string, subject: string) =>
    server!.mailbox(path).messages.filter((m) => subjectOf(m.raw) === subject).flatMap((m) => m.flags.filter((f) => f !== '\\Recent')).sort();
  const local = (path: string): unknown =>
    h!.engine.ctx.db.prepare('SELECT flag_flagged, flag_seen, flag_answered, pinned_at, snoozed_until FROM message WHERE folder_id = ? AND subject = ?').raw().get(folder(path), 'One');
  const until = Date.now() + 86_400_000;
  /** Offline: One is moved to P, gets the mark there, and P is rebuilt on the server before the move is sent. */
  const moveIntoRebuilt = async (flags: string[], mark: (id: number) => unknown, o?: HarnessOptions): Promise<void> => {
    await boot({ inbox: [{ ...mail('One'), flags }], folders: { P: [mail('Old')] } }, o);
    await offline();
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('P') });
    await mark(idOf('P', 'One'));
    server!.resetMailbox('P', [mail('Old')]);
  };
  const done = async (path: string): Promise<void> => {
    await waitFor('it is back', () => local(path) !== undefined && notes().length === 0);
    await sent();
    await sync(path);
  };
  const star = (flagged: boolean) => (id: number) => act([id], { type: 'flag', flagged });
  /** What, the flags at first, what the user does; then the flags on the server, and what is here. */
  type Case = [string, string[], (id: number) => unknown, string[], (number | null)[]];

  it.each<Case>([
    ['a star', [], star(true), ['\\Flagged'], [1, 0, 0, null, null]],
    ['a star that was taken away', ['\\Flagged'], star(false), [], [0, 0, 0, null, null]],
    ['read', [], (id: number) => act([id], { type: 'markRead', read: true }), ['\\Seen'], [0, 1, 0, null, null]],
    ['unread', ['\\Seen'], (id: number) => act([id], { type: 'markRead', read: false }), [], [0, 0, 0, null, null]],
    ['answered', [], (id: number) => h!.engine.actions.markReplied(id, 'answered'), ['\\Answered'], [0, 0, 1, null, null]],
    ['a pin', [], (id: number) => void h!.engine.ctx.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(id), [], [0, 0, 0, 5, null]],
    ['a snooze', [], (id: number) => call('snooze.set', { messageIds: [id], until }), [], [0, 0, 0, null, until]],
  ])('%s waits until the mail is here again', async (_what, flags, mark, onServer, onPc) => {
    await moveIntoRebuilt(flags, mark);
    await online();
    await sent();
    await done('P');
    expect([flagList('P', 'One'), local('P')]).toEqual([onServer, onPc]);
    expect([h!.eventsOfType('action:failed'), h!.eventsOfType('pending:dropped')]).toEqual([[], []]);
  });

  it('a star that was taken away again before that is not sent', async () => {
    await moveIntoRebuilt([], async (id) => {
      await star(true)(id);
      await star(false)(id);
    });
    await online();
    await sent();
    await waitFor('it is back', () => here('P').includes('One'));
    await sent();
    expect([flagList('P', 'One'), notes()]).toEqual([[], []]);
  });

  it('the app is closed before the mail could be read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'letterdock-marks-'));
    dirs.push(dir);
    const o = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map<string, string>() };
    await moveIntoRebuilt([], star(true), o);
    server!.rejectNext(['UID FETCH'], { code: 'UNAVAILABLE', times: 1e6 });
    await online();
    await waitFor('it waits', () => notes().length === 1 && count() === 0);
    await h!.cleanup();
    server!.allowCommands();
    h = await createHarness(server!, o);
    h.engine.start();
    await ready();
    await sync('P');
    await done('P');
    expect([flagList('P', 'One'), local('P')]).toEqual([['\\Flagged'], [1, 0, 0, null, null]]);
  });

  it('the mail is gone for good: nothing waits, and nothing is sent', async () => {
    await moveIntoRebuilt([], star(true));
    server!.rejectNext(['UID FETCH'], { code: 'UNAVAILABLE', times: 1e6 }); // (it cannot be read yet)
    await online();
    await waitFor('it waits', () => notes().length === 1 && count() === 0);
    server!.mailbox('P').messages.length = 1; // the phone deletes it
    server!.allowCommands();
    h!.engine.actions['fetchAgain'](h!.engine.ctx.folders.rowByPath(acc, 'P')!, h!.engine.actions['keptMarks'](`marks_wait:${folder('P')}`)[0]!.mail as never);
    await waitFor('nothing waits', () => notes().length === 0);
    await sent();
    expect([on('P'), here('P')]).toEqual([['Old'], ['Old']]);
  });

  it.each(['refused', 'done'])('the folder with the mail is deleted here (%s)', async (what) => {
    await boot({ inbox: [mail('Other')], folders: { P: [mail('One')] } });
    await offline();
    const id = idOf('P', 'One');
    await star(true)(id);
    await act([id], { type: 'markRead', read: true });
    h!.engine.actions.markReplied(id, 'answered');
    h!.engine.ctx.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(id);
    await call('folders.delete', { folderId: folder('P') });
    if (what === 'refused') server!.rejectNext(['DELETE'], { code: 'NOPERM', times: 1 });
    await online();
    await sent();
    if (what === 'done') {
      expect([exists('P'), notes()]).toEqual([false, []]);
      return;
    }
    await waitFor('the folder is back', () => h!.engine.ctx.folders.rowByPath(acc, 'P') !== null);
    await done('P');
    expect([flagList('P', 'One'), local('P')]).toEqual([['\\Answered', '\\Flagged', '\\Seen'], [1, 1, 1, 5, null]]);
  });
});

describe('a folder comes back, and it is renamed before its mail could be read', () => {
  const notes = (): string[] => h!.engine.ctx.db.prepare("SELECT k FROM kv WHERE k LIKE 'marks_wait%'").pluck().all() as string[];
  it.each<[string, string, string, string, string]>([
    ['the folder itself', 'P', 'P', 'Q', 'Q'],
    ['the folder above it', 'A/P', 'A', 'B', 'B/P'],
    ['to a name that is in use on the server', 'P', 'P', 'Taken', 'Taken (2)'],
  ])('%s: the mail keeps its pin and its star', async (_what, path, rename, name, now) => {
    await boot({ inbox: [mail('Other'), mail('One')] });
    for (const p of path === 'A/P' ? ['A', 'A/P'] : [path]) await server!.withClient((c) => c.mailboxCreate(p));
    await server!.withClient(async (c) => {
      await c.mailboxOpen('INBOX');
      await c.messageMove('2', path);
    });
    await h!.engine.sessions.get(acc).discoverFolders();
    await sync(path);
    await offline();
    const id = idOf(path, 'One');
    await act([id], { type: 'flag', flagged: true });
    h!.engine.ctx.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(id);
    await call('folders.delete', { folderId: folder(path) });
    server!.rejectNext(['DELETE'], { code: 'NOPERM', times: 1 });
    server!.rejectNext(['UID FETCH'], { code: 'UNAVAILABLE', times: 1e6 });
    await online();
    await sent();
    await waitFor('the folder is back', () => h!.engine.ctx.folders.rowByPath(acc, path) !== null);
    expect(notes()).toEqual([`marks_wait_at:${acc}:${path}`]);
    if (name === 'Taken') await server!.withClient((c) => c.mailboxCreate('Taken'));
    await call('folders.rename', { folderId: folder(rename), newName: name });
    await sent();
    expect(exists(now)).toBe(true);
    server!.allowCommands();
    await sync(now);
    const row = () => h!.engine.ctx.db.prepare('SELECT pinned_at, flag_flagged FROM message WHERE folder_id = ?').raw().get(folder(now));
    await waitFor('it is read', () => row() !== undefined);
    await sent();
    expect([row(), notes()]).toEqual([[5, 1], []]);
    expect(flagsOn(now, 'One')).toContain('\\Flagged');
  });
});

describe('a folder is rebuilt, and a mail comes back into it while its rows are checked', () => {
  /** INBOX: a pinned mail (so there is a row to check), `names`, `more`. The names are on their way out, and wait. */
  async function rebuilt(names: string[], more: string[]) {
    const seeds = ['Pinned', ...names, ...more].map((n) => mail(n));
    await boot({ inbox: seeds });
    await call('pin.set', { messageIds: [idOf('INBOX', 'Pinned')], pinned: true });
    server!.rejectNext(['UID MOVE'], { times: 1e6, code: 'UNAVAILABLE' });
    const undos: (string | undefined)[] = [];
    for (const n of names) undos.push((await act([idOf('INBOX', n)], { type: 'move', destFolderId: folder('Archive') })).undoToken);
    await offline();
    server!.resetMailbox('INBOX', [...seeds].reverse()); // every number is of another mail now
    return undos;
  }
  const inCheck = () => h!.engine.ctx.folders.syncState(folder('INBOX'))!.uidnext === null;
  const holdCheck = () => server!.holdCommands(['UID SEARCH', 'UID FETCH'], inCheck);
  /** Pinned mail is listed apart. */
  const both = async () => {
    await sent();
    await sync('INBOX');
    return [on('INBOX'), here('INBOX')];
  };

  it.each([
    ['Delete', { type: 'delete' }, 'Trash'],
    ['Move', { type: 'move' }, 'Projects'],
    ['Delete for good', { type: 'deletePermanent' }, null],
  ] as const)('%s is for the mail that is shown, not for the one that has its old number now', async (_n, action, to) => {
    const [token] = await rebuilt(['One'], ['Two', 'Three', 'Four']); // (One had number 2. That is Three now.)
    const hold = holdCheck();
    await online();
    await waitFor('the rows are being checked', () => hold.held() > 0);
    await undo(token);
    hold.release();
    server!.allowCommands();
    await sent();
    await sync('INBOX');
    // Every row that says "One": there was a second one, with the number of Three.
    const ids = rows('INBOX').filter((m) => m.subject === 'One').map((m) => m.id);
    await call('messages.apply', { messageIds: ids, action: action.type === 'move' ? { ...action, destFolderId: folder('Projects') } : action, confirm: true });
    expect(await both()).toEqual([['Four', 'Pinned', 'Three', 'Two'], ['Four', 'Three', 'Two']]);
    if (to) expect(on(to)).toEqual(['One']);
  });

  it('one mail after the other comes back, in every round of the check: it ends, and every row is true', async () => {
    const names = ['One', 'Two', 'Three', 'Four'];
    const undos = await rebuilt(names, ['Last']);
    let hold = holdCheck();
    await online();
    for (const token of undos) {
      await waitFor('the rows are being checked', () => hold.held() > 0);
      await undo(token);
      hold.release();
      hold = holdCheck(); // (before the next command can come)
    }
    hold.release();
    server!.allowCommands();
    const all = ['Four', 'Last', 'One', 'Three', 'Two'];
    expect(await both()).toEqual([[...all, 'Pinned'].sort(), all]);
    rowsAreTrue('INBOX');
  });
});

describe('a server that gives a folder a new UIDVALIDITY every time it is opened', () => {
  /** From now on, for INBOX. */
  function alwaysNew(): void {
    for (const name of ['SELECT', 'EXAMINE']) {
      const open = server!.raw.getCommandHandler(name);
      if (!open) throw new Error(name);
      server!.raw.setCommandHandler(name, (conn, parsed, data, callback) => {
        if ((parsed as { attributes?: { value?: unknown }[] }).attributes?.[0]?.value === 'INBOX') server!.mailbox('INBOX').uidvalidity++;
        return open(conn, parsed, data, callback);
      });
    }
  }
  const all = () => [...on('INBOX'), ...on('Trash')].sort();
  const failed = () => h!.eventsOfType('action:failed').map((e) => e.error.message);
  /** The move is over, and a change of another folder was not held up. */
  async function over(): Promise<void> {
    await act([idOf('Archive', 'Other')], { type: 'markRead', read: true });
    for (let i = 0; i < 4 && count() > 0; i++) await h!.engine.actions.flush(acc);
    expect(count()).toBe(0);
    expect(flagsOn('Archive', 'Other')).toContain('\\Seen');
  }

  for (const lack of [[], ['UIDPLUS'], ['MOVE'], ['MOVE', 'UIDPLUS']]) {
    const plugins = DEFAULT_PLUGINS.filter((p) => !lack.includes(p));
    const send = lack.includes('MOVE') ? 'UID COPY' : 'UID MOVE';
    const start = async () => {
      await boot({ inbox: [mail('One'), mail('Two'), mail('Stays')], folders: { Archive: [mail('Other')] }, plugins });
      alwaysNew();
    };
    describe(lack.length > 0 ? `without ${lack.join(' and ')}` : 'with MOVE and UIDPLUS', () => {
      it('with a pinned mail there, and Undo while the folder is read: the reading ends, and the rows are true', async () => {
        await boot({ inbox: [mail('Pinned'), mail('One'), mail('Stays')], plugins });
        await call('pin.set', { messageIds: [idOf('INBOX', 'Pinned')], pinned: true });
        await offline();
        const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Archive') });
        alwaysNew();
        server!.rejectNext([send], { times: 1e6, code: 'UNAVAILABLE' });
        const hold = server!.holdCommands(['UID SEARCH', 'UID FETCH'], () => h!.engine.ctx.folders.syncState(folder('INBOX'))!.uidnext === null);
        await online();
        await waitFor('the rows are being checked', () => hold.held() > 0);
        await undo(undoToken);
        hold.release();
        server!.allowCommands();
        alwaysNew();
        await sent();
        for (let i = 0; i < 3; i++) await sync('INBOX');
        expect([...on('INBOX'), ...on('Archive')].sort()).toEqual(['One', 'Pinned', 'Stays']);
        rowsAreTrue('INBOX');
      });

      it('a move is done', async () => {
        await start();
        await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'delete' });
        await over();
        expect([on('INBOX'), on('Trash')]).toEqual([['Stays'], ['One', 'Two']]);
        expect(failed()).toEqual([]);
      });

      it('the answer to a move was lost: it ends, and no mail is lost', async () => {
        await start();
        server!.loseAnswers([send]);
        await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'delete' });
        await waitFor('connected again', () => state() === 'online');
        await over();
        expect(on('Trash')).toEqual(['One', 'Two']);
        // Without MOVE only the copies were made. The first ones stay, and the user is told.
        expect(on('INBOX')).toEqual(lack.includes('MOVE') ? ['One', 'Stays', 'Two'] : ['Stays']);
        expect(failed()).toHaveLength(lack.includes('MOVE') ? 1 : 0);
      });

      it('the connection broke before the move: it ends, no mail is lost, and the user is told', async () => {
        await start();
        let broke = false;
        server!.rejectNext([send], {
          before: () => {
            broke = true;
            server!.dropConnections();
          },
        });
        await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'delete' });
        await waitFor('disconnected', () => broke);
        await waitFor('connected again', () => state() === 'online');
        await over();
        expect(all()).toEqual(['One', 'Stays', 'Two']);
        expect(on('Trash')).toEqual([]);
        expect(failed()).toEqual([expect.stringContaining('could not tell for sure')]);
        // They are shown again, and a new try works.
        await sync('INBOX');
        await waitFor('shown', () => here('INBOX').length === 3);
        await act([idOf('INBOX', 'One')], { type: 'delete' });
        await over();
        expect(on('Trash')).toEqual(['One']);
      });
    });
  }
});

describe('what the server did and did not say, and what the user takes back then', () => {
  it('a star was set and the answer was lost; it is taken away again before the next try', async () => {
    await boot({ inbox: [mail('One')] });
    server!.loseAnswers(['UID STORE']);
    await act([idOf('INBOX', 'One')], { type: 'flag', flagged: true });
    await waitFor('the server has it', () => flagsOn('INBOX', 'One').includes('\\Flagged'));
    await offline();
    await act([idOf('INBOX', 'One')], { type: 'flag', flagged: false });
    await online();
    await sent();
    expect(flagsOn('INBOX', 'One')).not.toContain('\\Flagged');
    await sync('INBOX');
    expect(rows('INBOX').map((m) => m.flagged)).toEqual([false]);
  });

  it('a star on a mail that was moved and is back: its folder is read anew before the star is sent', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    await offline();
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Projects') });
    await act([idOf('Projects', 'One')], { type: 'flag', flagged: true });
    await undo(undoToken);
    const seeds = server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw), flags: [] }));
    server!.resetMailbox('INBOX', seeds.reverse());
    server!.rejectNext(['UID STORE'], { code: 'INUSE', times: 2 });
    await online();
    await sync('INBOX');
    await sent();
    expect(flagsOn('INBOX', 'One')).toContain('\\Flagged');
    await sync('INBOX');
    expect(rows('INBOX').filter((m) => m.flagged).map((m) => m.subject)).toEqual(['One']);
    rowsAreTrue('INBOX');
  });

  const live = (path: string) => server!.mailbox(path).messages.filter((m) => ![...m.flags].includes('\\Deleted')).map((m) => subjectOf(m.raw));

  it('without MOVE: "not now" to the second half, and then Undo: the mail is not marked as deleted', async () => {
    await boot({ inbox: [mail('One')], plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE') });
    server!.rejectNext(['UID EXPUNGE', 'EXPUNGE'], { code: 'INUSE', times: 1 });
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Projects') });
    await waitFor('refused', () => h!.engine.actions.queue.forAccount(acc)[0]?.attempts === 1);
    expect(live('INBOX')).toEqual(['One']);
    await undo(undoToken);
    await sent();
    for (const p of ['INBOX', 'Projects']) await sync(p);
    expect(here('INBOX')).toEqual(['One']);
    expect(live('INBOX')).toEqual(['One']);
  });

  it('without MOVE: the copy was made before, the line breaks in the middle of the second half, and then Undo', async () => {
    await boot({ inbox: [mail('One')], plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE') });
    server!.rejectCommands(['UID STORE'], 'No.');
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Projects') });
    await sent();
    server!.allowCommands();
    expect([on('INBOX'), on('Projects')]).toEqual([['One'], ['One']]);
    server!.dropOnCommands(['UID EXPUNGE', 'EXPUNGE']);
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Projects') });
    await waitFor('marked', () => live('INBOX').length === 0);
    await offline();
    server!.allowCommands();
    await undo(undoToken);
    await online();
    await sent();
    for (const p of ['INBOX', 'Projects']) await sync(p);
    expect(live('INBOX')).toEqual(['One']);
    expect([here('INBOX'), here('Projects')]).toEqual([on('INBOX'), on('Projects')]);
  });

  it('Undo in a folder that has new numbers, and Delete right after it: the mail goes to Trash', async () => {
    await boot({ inbox: [mail('One'), mail('Two')] });
    const id = idOf('INBOX', 'One');
    await offline();
    const { undoToken } = await act([id], { type: 'move', destFolderId: folder('Projects') });
    server!.resetMailbox('INBOX', server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw), flags: [] })).reverse());
    server!.rejectNext(['UID MOVE'], { code: 'INUSE', times: 1e6 });
    const hold = server!.holdCommands(['UID SEARCH'], () => h!.engine.ctx.folders.syncState(folder('INBOX'))!.uidnext === null);
    await online();
    await waitFor('the folder is being read again', () => hold.held() > 0);
    await undo(undoToken);
    expect(h!.engine.ctx.messages.row(id)).toBeNull(); // (its mail is read again)
    const click = call<ApplyActionRes>('messages.apply', { messageIds: [id], action: { type: 'delete' } });
    await new Promise((r) => setTimeout(r, 50));
    server!.allowCommands();
    hold.release();
    const res = await click;
    expect(res).toMatchObject({ succeeded: [id], failed: [], undoCount: 1 });
    await sent();
    expect([on('INBOX'), on('Trash')]).toEqual([['Two'], ['One']]);
    await undo(res.undoToken);
    await sent();
    expect(on('INBOX')).toEqual(['One', 'Two']);
  });

  it('without MOVE, the first one stays behind marked as deleted, and the folder has new numbers: Undo brings the pin back', async () => {
    await boot({ inbox: [mail('One')], plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE') });
    const id = idOf('INBOX', 'One');
    await call('pin.set', { messageIds: [id], pinned: true });
    server!.rejectNext(['UID EXPUNGE'], { code: 'NOPERM', times: 1e6 });
    const { undoToken } = await act([id], { type: 'move', destFolderId: folder('Projects') });
    await sent();
    server!.resetMailbox('INBOX', server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw), flags: [...m.flags] })));
    await undo(undoToken);
    server!.allowCommands();
    await sent();
    await sync('INBOX');
    const shown = () => h!.engine.ctx.db.prepare('SELECT pinned_at IS NOT NULL FROM message WHERE folder_id = ? AND flag_deleted = 0').pluck().all(folder('INBOX'));
    await waitFor('it is here', () => shown().length === 1);
    expect(shown()).toEqual([1]);
  });

  // (Not a real full disk: writing about a waiting change fails as it does then.)
  it.each([['a move', { type: 'delete' }], ['a star', { type: 'flag', flagged: true }]])('the disk is full when %s is sent: it goes on by itself when there is space again', async (_what, action) => {
    await boot({ inbox: [mail('One')] }, { actionPauseScale: 0.002 });
    const { db } = h!.engine.ctx;
    let full = true;
    let asked = 0;
    db.function('disk_is_full', () => {
      asked++;
      if (full) throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      return 0;
    });
    db.exec('CREATE TEMP TRIGGER no_space_1 BEFORE UPDATE ON main.pending_op BEGIN SELECT disk_is_full(); END');
    db.exec('CREATE TEMP TRIGGER no_space_2 BEFORE DELETE ON main.pending_op BEGIN SELECT disk_is_full(); END');
    await act([idOf('INBOX', 'One')], action);
    await waitFor('more tries than an unknown error gets', () => asked > 14);
    expect([count(), h!.eventsOfType('action:failed')]).toEqual([1, []]);
    expect(h!.engine.sessions.get(acc).getStatus().pendingReason).toBe('Your disk is full. Free some space and try again.');
    full = false;
    await waitFor('sent', () => count() === 0);
    if (action.type === 'delete') expect([on('INBOX'), on('Trash')]).toEqual([[], ['One']]);
    else expect(flagsOn('INBOX', 'One')).toContain('\\Flagged');
    expect(h!.eventsOfType('action:failed')).toEqual([]);
  });

  it('a star waits until its mail is read again, and that cannot be written down at first: it is sent once', async () => {
    await boot({ inbox: [mail('One')] });
    const row = h!.engine.ctx.messages.row(idOf('INBOX', 'One'))!;
    const actions = h!.engine.actions as unknown as { keepMarks(note: string, l: unknown[]): void; mailStored(f: unknown): void };
    actions.keepMarks(`marks_wait:${row.folder_id}`, [{ mail: remember(row), col: 'flag_flagged', value: true }]);
    h!.engine.ctx.messages.deleteById(row.id);
    h!.engine.ctx.folders.resetSyncState(row.folder_id);
    const stored = actions.mailStored.bind(actions);
    actions.mailStored = (f) => {
      stored(f);
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    };
    await sync('INBOX').catch(() => undefined);
    expect([count(), here('INBOX')]).toEqual([0, []]);
    actions.mailStored = stored;
    await sync('INBOX');
    await sent();
    expect(flagsOn('INBOX', 'One')).toContain('\\Flagged');
  });

  it.each([['its old number is another mail now', ['New'], ['1', '1:2']], ['its number is free', [], ['1', '2']]])('a mail comes back into a folder whose rows are being checked (%s): it keeps its row, and nothing is checked twice without need', async (_what, first, questions) => {
    await boot({ inbox: [mail('Pinned'), mail('One')] });
    const one = idOf('INBOX', 'One');
    await call('pin.set', { messageIds: [idOf('INBOX', 'Pinned')], pinned: true });
    await offline();
    const { undoToken } = await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Archive') });
    server!.resetMailbox('INBOX', [...first.map((s) => mail(s)), ...server!.mailbox('INBOX').messages.map((m) => ({ raw: String(m.raw), flags: [] }))]);
    server!.rejectNext(['UID MOVE'], { times: 1e6, code: 'INUSE' });
    const checking = () => h!.engine.ctx.folders.syncState(folder('INBOX'))!.uidnext === null;
    /** The questions "which of these numbers are there?", one per round. */
    const asked: string[] = [];
    const search = server!.raw.getCommandHandler('UID SEARCH') as (...a: unknown[]) => void;
    server!.raw.setCommandHandler('UID SEARCH', ((conn: unknown, c: { attributes?: unknown }, ...more: unknown[]) => {
      const text = JSON.stringify(c.attributes);
      if (checking() && !/SINCE|HEADER/i.test(text)) asked.push(text.match(/"(\d[\d:,]*)"/)?.[1] ?? text);
      search(conn, c, ...more);
    }) as never);
    const hold = server!.holdCommands(['UID SEARCH'], checking);
    await online();
    await waitFor('the rows are being checked', () => hold.held() > 0);
    await undo(undoToken);
    hold.release();
    await sent();
    await sync('INBOX');
    expect(on('Archive')).toEqual([]);
    rowsAreTrue('INBOX');
    expect(idOf('INBOX', 'One')).toBe(one);
    expect(asked).toEqual(questions); // (the numbers they had before: Pinned, then One)
  });

  it.each([0, 25])('a folder that the server does not let us delete, twice: all of its mail is shown (each answer takes up to %i ms)', async (ms) => {
    const five = ['One', 'Two', 'Three', 'Four', 'Five'];
    await boot({ inbox: five.map((s) => mail(s)), folders: { B: [] } });
    if (ms > 0) {
      for (const [i, key] of ['SELECT', 'UID FETCH', 'UID SEARCH', 'UID MOVE', 'DELETE', 'LIST'].entries()) {
        const run = server!.raw.getCommandHandler(key) as (...a: unknown[]) => void;
        server!.raw.setCommandHandler(key, ((...a: unknown[]) => void setTimeout(() => run(...a), (ms * (i + 1)) / 6)) as never);
      }
    }
    const ids = five.map((s) => idOf('INBOX', s));
    await act(ids.slice(0, 3), { type: 'move', destFolderId: folder('B') });
    await sent();
    await act(ids.slice(3), { type: 'move', destFolderId: folder('B') });
    server!.rejectNext(['DELETE'], { times: 2, text: 'No.' });
    for (let i = 0; i < 2; i++) {
      const b = await waitFor('the folder is here', () => h!.engine.ctx.folders.rowByPath(acc, 'B'));
      await call('folders.delete', { folderId: b.id }).catch(() => undefined);
      await sent();
    }
    await waitFor('the folder is back', () => h!.engine.ctx.folders.rowByPath(acc, 'B')?.uidnext != null);
    await h!.engine.actions.drain();
    for (const p of ['INBOX', 'B', 'Trash']) await sync(p);
    expect([...on('INBOX'), ...on('B'), ...on('Trash')].sort()).toEqual([...five].sort());
    expect([here('INBOX'), here('B'), here('Trash')]).toEqual([on('INBOX'), on('B'), on('Trash')]);
  });

  it('a folder is deleted while it is read for the first time, and the server refuses: all of its mail is shown again', async () => {
    const five = ['One', 'Two', 'Three', 'Four', 'Five'];
    await boot({ inbox: [] });
    // (The newest folder: in older versions the next one got its number, and the end of the first reading counted for it.)
    await server!.withClient((c) => c.mailboxCreate('B'));
    for (const s of five) server!.deliver('B', mail(s));
    await h!.engine.sessions.get(acc).discoverFolders();
    const old = folder('B');
    const hold = server!.holdCommands(['UID FETCH'], (c) => !JSON.stringify(c.attributes).includes('ENVELOPE'));
    void sync('B').catch(() => undefined);
    await waitFor('the mail is listed, and the beginnings of the texts are read', () => hold.held() > 0 && here('B').length === 5);
    server!.rejectNext(['DELETE'], { times: 1, text: 'No.' });
    void call('folders.delete', { folderId: old }).catch(() => undefined);
    await waitFor('refused', () => conflicts().length === 1);
    await waitFor('the folder is back', () => h!.engine.ctx.folders.rowByPath(acc, 'B') !== null);
    hold.release();
    await waitFor('read', () => h!.engine.ctx.folders.rowByPath(acc, 'B')!.uidnext !== null);
    await h!.engine.actions.drain();
    await sync('B');
    expect(on('B')).toHaveLength(5);
    await waitFor('all of it is shown', () => here('B').length === 5);
  });
});

describe('the server builds the source folder anew in the middle of a move: the numbers are of other mail then', () => {
  /** Run `fn` right before the server opens INBOX for writing for the `nth` time from now. */
  function atSelect(nth: number, fn: () => void): () => boolean {
    let seen = 0;
    let done = false;
    const hold = server!.holdCommands(['SELECT'], (c) => c.attributes?.[0]?.value === 'INBOX' && ++seen === nth);
    waitFor('INBOX opened again', () => hold.held() > 0)
      .then(() => {
        fn();
        done = true;
        hold.release();
      })
      .catch(() => undefined); // (the test asks if it was done)
    return () => done;
  }
  /** Another device takes this mail out of INBOX. */
  const takeAway = (subject: string) => {
    const { messages } = server!.raw.getMailbox('INBOX')!;
    messages.splice(messages.findIndex((m) => subjectOf(m.raw) === subject), 1);
  };
  const others = () => [mail('Other 1'), mail('Other 2')];
  /** No other mail was touched, and what is shown here is what the server has. */
  async function nothingElse(trash: string[]): Promise<void> {
    expect(on('INBOX')).toEqual(['Other 1', 'Other 2']);
    expect(on('Trash')).toEqual(trash);
    expect(server!.mailbox('INBOX').messages.flatMap((m) => m.flags)).not.toContain('\\Deleted');
    await sync('INBOX');
    await sync('Trash');
    expect([here('INBOX'), here('Trash')]).toEqual([on('INBOX'), on('Trash')]);
  }

  for (const lack of [[], ['UIDPLUS'], ['MOVE'], ['MOVE', 'UIDPLUS']]) {
    const plugins = DEFAULT_PLUGINS.filter((p) => !lack.includes(p));
    const send = lack.includes('MOVE') ? 'UID COPY' : 'UID MOVE';
    describe(lack.length > 0 ? `without ${lack.join(' and ')}` : 'with MOVE and UIDPLUS', () => {
      it('while the app looks in the target for a mail that is gone', async () => {
        const [one, two] = [mail('One'), mail('Two')];
        await boot({ inbox: [one, two], plugins });
        await offline();
        await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'delete' });
        takeAway('One');
        const done = atSelect(2, () => server!.resetMailbox('INBOX', [...others(), two]));
        await online();
        await sent();
        expect(done()).toBe(true);
        await nothingElse(['Two']);
      });

      it('after the connection broke at the first try', async () => {
        const [one, two] = [mail('One'), mail('Two')];
        await boot({ inbox: [one, two], plugins });
        let done = () => false;
        server!.rejectNext([send], {
          before: () => {
            server!.dropConnections();
            done = atSelect(2, () => server!.resetMailbox('INBOX', [...others(), one, two]));
          },
        });
        await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'delete' });
        await sent();
        expect(done()).toBe(true);
        await nothingElse(['One', 'Two']);
      });

      it('after the server refused, because one of the mails was gone', async () => {
        const [one, two] = [mail('One'), mail('Two')];
        await boot({ inbox: [one, two], plugins });
        let done = () => false;
        server!.rejectNext([send], {
          before: () => {
            takeAway('One');
            done = atSelect(1, () => server!.resetMailbox('INBOX', [...others(), two]));
          },
        });
        await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'delete' });
        await sent();
        expect(done()).toBe(true);
        await nothingElse(['Two']);
      });

      it('together with a broken connection, before the command is done', async () => {
        const [one, two] = [mail('One'), mail('Two')];
        await boot({ inbox: [one, two], plugins });
        server!.rejectNext([send], {
          before: () => {
            server!.resetMailbox('INBOX', [...others(), one, two]);
            server!.dropConnections();
          },
        });
        await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'delete' });
        await sent();
        await nothingElse(['One', 'Two']);
      });

      if (lack.includes('MOVE')) {
        for (const later of [false, true]) {
          it(`between the copy and the delete${later ? ', while the app looks for the copy' : ', together with a broken connection'}`, async () => {
            const [one, two] = [mail('One'), mail('Two')];
            await boot({ inbox: [one, two], plugins });
            const rebuild = () => server!.resetMailbox('INBOX', [...others(), one, two]);
            let done = () => true;
            server!.rejectNext(['UID STORE'], {
              before: () => {
                if (later) done = atSelect(2, rebuild);
                else rebuild();
                server!.dropConnections();
              },
            });
            await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'delete' });
            await sent();
            expect(done()).toBe(true);
            await nothingElse(['One', 'Two']);
          });
        }
      }
    });
  }
});
