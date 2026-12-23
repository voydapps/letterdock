// "Select all" and its undo against a server: moves on their way, refusals, offline and restart, a rebuilt
// mailbox, and a server that does not say where a moved message went.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppEvent, JobProgress, SelectionSnapshot, UndoRes } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { DEFAULT_PLUGINS, rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer | null = null;
let h: Harness | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** One date for all: the same mail in a folder that is rebuilt must be the same, also when the test is slow. */
const AT = new Date();
const mail = (subject: string, o: { flags?: string[]; id?: string } = {}) => ({
  raw: rawMessage({ subject, messageId: o.id ?? `<${subject.replace(/\W/g, '')}@x>`, date: AT }),
  flags: o.flags ?? [],
});
const FLAG = { flags: ['\\Flagged'] };
const on = (path: string) =>
  server!.mailbox(path).messages.map((m) => /Subject: (.*)\r?\n/.exec(String(m.raw))![1]!).sort();
const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;
const here = (accountId: string, role: string) =>
  h!.folderMessages(h!.folderByRole(accountId, role).id).map((m) => m.subject).sort();

async function boot(o: FakeImapOptions, ho: HarnessOptions = {}) {
  server = await startFakeImap(o);
  h = await createHarness(server, ho);
  const acc = await h.addAccount();
  const count = Object.values(o.folders ?? {}).reduce((n, l) => n + l.length, o.inbox?.length ?? 0);
  await waitFor('all folders synced', () => {
    const f = h!.engine.ctx.folders.rowsForAccount(acc.id);
    return f.length > 5 && f.every((x) => x.uidvalidity !== null) && h!.engine.ctx.messages.idsForAccount(acc.id).length === count;
  });
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  return acc;
}

let n = 0;
async function job(scope: object, action: object = { type: 'delete' }): Promise<JobProgress> {
  const s = await call<SelectionSnapshot>('selection.create', { scope, unreadOnly: false, grouped: false });
  const jobId = `j${++n}`;
  await call('selection.apply', { jobId, selectionId: s.selectionId, action, excludeIds: [] });
  return waitFor('job finished', () => h!.events.find((e): e is AppEvent & JobProgress & { type: 'job:progress' } => e.type === 'job:progress' && e.jobId === jobId && e.finished));
}
const sent = (accountId: string) =>
  waitFor('queue empty', async () => {
    await h!.engine.actions.flush(accountId);
    return h!.engine.actions.count(accountId) === 0;
  });

describe('select all, with a server', () => {
  it('undo while one part is on its way and the next one waits brings back all of it', async () => {
    const acc = await boot({
      inbox: [mail('I1', FLAG), mail('I2', FLAG)],
      folders: { Projects: [mail('P1', FLAG), mail('P2', FLAG)], Archive: [mail('A1', FLAG)] },
    });
    const hold = server!.holdCommands(['UID MOVE']);
    const end = await job({ kind: 'unifiedFlagged' });
    expect(end).toMatchObject({ done: 5, undoCount: 5 });
    await waitFor('the first move is on its way', () => hold.held() === 1);
    const back = call<UndoRes>('messages.undo', { undoToken: end.undoToken });
    await new Promise((r) => setTimeout(r, 50));
    hold.release();
    expect((await back).restored).toHaveLength(5);
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['I1', 'I2']);
    expect(on('Projects')).toEqual(['P1', 'P2']);
    expect(on('Archive')).toEqual(['A1']);
    expect(on('Trash')).toEqual([]);
    expect(here(acc.id, 'inbox')).toEqual(['I1', 'I2']);
    expect(here(acc.id, 'trash')).toEqual([]);
  });

  it('a server that refuses: every message is back, and undo does not touch anything', async () => {
    const acc = await boot({ inbox: [mail('One'), mail('Two')], folders: { Trash: [mail('Old', { id: '<One@x>' })] } });
    server!.rejectCommands(['UID MOVE']);
    const end = await job({ kind: 'unifiedInbox' });
    await waitFor('refused', () => h!.eventsOfType('action:failed').length === 1);
    server!.allowCommands();
    expect(here(acc.id, 'inbox')).toEqual(['One', 'Two']);
    // "Old" in Trash has the Message-ID of "One": it was not part of the job and stays.
    await expect(call('messages.undo', { undoToken: end.undoToken })).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
    await sent(acc.id);
    expect(on('Trash')).toEqual(['Old']);
    expect(on('INBOX')).toEqual(['One', 'Two']);
  });

  it('offline, then a restart, then a rebuilt mailbox: only the selected mail goes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'letterdock-sel-'));
    dirs.push(dir);
    const secrets = new Map<string, string>();
    const o: HarnessOptions = { dbFile: join(dir, 'mail.db'), secrets };
    const acc = await boot({ inbox: [mail('One'), mail('Two'), mail('Three')] }, o);
    await call('system.networkChanged', { online: false });
    await waitFor('offline', () => h!.engine.sessions.statuses()[0]?.state === 'offline');
    expect(await job({ kind: 'unifiedInbox' })).toMatchObject({ done: 3, failed: 0 });
    expect(here(acc.id, 'trash')).toEqual(['One', 'Three', 'Two']);
    await h!.cleanup();
    // Same uids, other mail: "New" has the uid that "One" had.
    server!.resetMailbox('INBOX', [mail('New'), mail('Two'), mail('One'), mail('Three')]);
    h = await createHarness(server!, o);
    h.engine.start();
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['New']);
    expect(on('Trash')).toEqual(['One', 'Three', 'Two']);
  });

  it('a server that gives no new uids: undo finds exactly the moved mail again', async () => {
    const acc = await boot({
      plugins: DEFAULT_PLUGINS.filter((p) => p !== 'UIDPLUS'),
      // "Twin" is in Trash already, with the same Message-ID as "One".
      folders: { Trash: [mail('Twin', { id: '<One@x>' })] },
      inbox: [mail('One'), mail('Two'), { ...mail('NoId'), raw: mail('NoId').raw.replace(/^Message-ID:.*\r\n/im, '') }],
    });
    const end = await job({ kind: 'unifiedInbox' });
    await sent(acc.id);
    await waitFor('Trash synced', () => here(acc.id, 'trash').length === 4);
    const res = await call<UndoRes>('messages.undo', { undoToken: end.undoToken });
    expect(res.restored).toHaveLength(3);
    await sent(acc.id);
    await waitFor('back on the server', () => on('INBOX').length === 3);
    expect(on('INBOX')).toEqual(['NoId', 'One', 'Two']);
    expect(on('Trash')).toEqual(['Twin']);
  });

  it('undo finds mail in a Trash folder that was rebuilt and is not completely on this PC', async () => {
    const acc = await boot({ inbox: [mail('One'), mail('Two')] });
    const end = await job({ kind: 'unifiedInbox' });
    await sent(acc.id);
    server!.resetMailbox('Trash', [mail('Other'), mail('Two'), mail('One')]);
    const trash = h!.folderByRole(acc.id, 'trash').id;
    await h!.engine.sessions.get(acc.id).syncFolderById(trash);
    // Only the newest mail of a rebuilt folder is downloaded: here "One" is missing.
    const one = h!.folderMessages(trash).find((m) => m.subject === 'One')!;
    h!.engine.ctx.messages.deleteById(one.id);
    expect((await call<UndoRes>('messages.undo', { undoToken: end.undoToken })).restored).toHaveLength(2);
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['One', 'Two']);
    expect(on('Trash')).toEqual(['Other']);
  });
});
