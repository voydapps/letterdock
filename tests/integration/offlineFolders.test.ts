// Offline queue, part 2 (ARCHITECTURE 5.6): folder create / rename / delete / empty, Archive without
// an Archive folder, "replied" marks, and reading a message whose move still waits. Every case that
// matters for data safety also runs with an app restart in between.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApplyActionRes, Folder, MessageBody } from '../../src/shared/ipc';
import {
  createHarness,
  waitFor,
  waitForInboxCursors,
  type Harness,
  type HarnessOptions,
} from '../fakes/engineHarness';
import {
  rawMessage,
  startFakeImap,
  type FakeImapOptions,
  type FakeImapServer,
} from '../fakes/fakeImapServer';

let server: FakeImapServer | null = null;
const harnesses: Harness[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
  await server?.close().catch(() => undefined);
  server = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const mid = (n: number) => `<folders-${n}@fake.test>`;
const seed = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    raw: rawMessage({ subject: `Msg ${i + 1}`, messageId: mid(i + 1), text: `Body of message ${i + 1}` }),
  }));

async function boot(opts: FakeImapOptions = {}, hOpts: HarnessOptions = {}) {
  server = await startFakeImap({ inbox: seed(4), ...opts });
  const h = await createHarness(server, hOpts);
  harnesses.push(h);
  const acc = await h.addAccount();
  await waitFor('inbox synced', () => h.inboxMessages(acc.id).length === 4);
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('trash row', () => h.engine.ctx.folders.rowByRole(acc.id, 'trash'));
  await waitFor('projects row', () => h.engine.ctx.folders.rowByPath(acc.id, 'Projects'));
  // Wait until every folder has had its first sync, so nothing is half done when we go offline.
  await waitFor('folders synced', () =>
    h.engine.ctx.folders
      .rowsForAccount(acc.id)
      .filter((f) => f.selectable === 1)
      .every((f) => f.uidvalidity !== null),
  );
  await h.engine.actions.drain();
  return { h, server: server!, acc };
}

const apply = (h: Harness, messageIds: number[], action: object) =>
  h.engine.handle('messages.apply', { messageIds, action }) as Promise<ApplyActionRes>;
const net = (h: Harness, online: boolean) => h.engine.handle('system.networkChanged', { online });
const subj = (srv: FakeImapServer, path: string) =>
  srv
    .mailbox(path)
    .messages.map((m) => /Subject: (.*)\r?\n/.exec(String(m.raw))?.[1] ?? '?')
    .sort();
const flagsOf = (srv: FakeImapServer, path: string, subject: string) =>
  srv.mailbox(path).messages.find((m) => String(m.raw).includes(`Subject: ${subject}\r\n`))?.flags ?? [];
const byTitle = (h: Harness, accountId: string, subject: string) =>
  h.inboxMessages(accountId).find((m) => m.subject === subject)!;
const statusOf = async (h: Harness, accountId: string) =>
  ((await h.engine.handle('accounts.statuses', undefined)) as {
    accountId: string;
    state: string;
    pendingCount: number;
  }[]).find((s) => s.accountId === accountId)!;
const goOffline = async (h: Harness, accountId: string) => {
  await net(h, false);
  await waitFor('offline', async () => (await statusOf(h, accountId)).state === 'offline');
};
const goOnline = async (h: Harness, accountId: string) => {
  await net(h, true);
  await waitFor('queue empty', async () => (await statusOf(h, accountId)).pendingCount === 0);
  await waitFor('account online', async () => (await statusOf(h, accountId)).state === 'online');
  await h.engine.actions.drain();
};
const hasMailbox = (srv: FakeImapServer, path: string) => srv.raw.getMailbox(path) !== undefined;
const createFolder = (h: Harness, accountId: string, name: string, parentPath: string | null = null) =>
  h.engine.handle('folders.create', { accountId, parentPath, name }) as Promise<Folder>;
const renameFolder = (h: Harness, folderId: number, newName: string) =>
  h.engine.handle('folders.rename', { folderId, newName }) as Promise<Folder>;
const deleteFolder = (h: Harness, folderId: number) => h.engine.handle('folders.delete', { folderId });
const emptyFolder = (h: Harness, folderId: number) =>
  h.engine.handle('folders.empty', { folderId }) as Promise<{ deleted: number }>;
const pending = (h: Harness, accountId: string) => h.engine.actions.count(accountId);

/** "Quit" the app and start it again on the same data. */
async function restart(h: Harness, srv: FakeImapServer, dir: string, dbFile: string, secrets: Map<string, string>) {
  await h.engine.shutdown();
  harnesses.splice(harnesses.indexOf(h), 1);
  const h2 = await createHarness(srv, { dbFile, dataDir: dir, secrets });
  harnesses.push(h2);
  return h2;
}

async function persistent() {
  const dir = await mkdtemp(join(tmpdir(), 'letterdock-folders-'));
  dirs.push(dir);
  return { dir, dbFile: join(dir, 'mail.db'), secrets: new Map<string, string>() };
}

describe('folder changes made offline', () => {
  it('create, rename and delete wait in the queue and are sent in order', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    h.events.length = 0;

    const created = await createFolder(h, acc.id, 'Work');
    expect(created.path).toBe('Work');
    expect(h.folderByPath(acc.id, 'Work').id).toBe(created.id);
    expect(pending(h, acc.id)).toBe(1);
    expect(h.eventsOfType('folders:changed').length).toBeGreaterThan(0);

    const projects = h.folderByPath(acc.id, 'Projects');
    const renamed = await renameFolder(h, projects.id, 'Clients');
    expect(renamed.path).toBe('Clients');
    expect(renamed.id).toBe(projects.id);
    expect(pending(h, acc.id)).toBe(2);

    const junk = await createFolder(h, acc.id, 'Scratch');
    await deleteFolder(h, junk.id);
    expect(h.engine.ctx.folders.rowByPath(acc.id, 'Scratch')).toBeNull();
    expect(pending(h, acc.id)).toBe(2); // create + delete of a local-only folder cancel out

    expect(hasMailbox(srv, 'Work')).toBe(false);
    expect(hasMailbox(srv, 'Projects')).toBe(true);

    await goOnline(h, acc.id);
    expect(hasMailbox(srv, 'Work')).toBe(true);
    expect(hasMailbox(srv, 'Clients')).toBe(true);
    expect(hasMailbox(srv, 'Projects')).toBe(false);
    expect(hasMailbox(srv, 'Scratch')).toBe(false);
    expect(h.folderByPath(acc.id, 'Clients').id).toBe(projects.id);
    expect(h.engine.ctx.folders.rowByPath(acc.id, 'Projects')).toBeNull();
    expect(h.eventsOfType('folder:conflict')).toEqual([]);
  });

  it('create then rename sends one create with the final name; rename and back sends nothing', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const f = await createFolder(h, acc.id, 'Draft name');
    await renameFolder(h, f.id, 'Final name');
    expect(pending(h, acc.id)).toBe(1);
    const projects = h.folderByPath(acc.id, 'Projects');
    await renameFolder(h, projects.id, 'Other');
    expect(pending(h, acc.id)).toBe(2);
    await renameFolder(h, projects.id, 'Projects');
    expect(pending(h, acc.id)).toBe(1);

    await goOnline(h, acc.id);
    expect(hasMailbox(srv, 'Final name')).toBe(true);
    expect(hasMailbox(srv, 'Draft name')).toBe(false);
    expect(hasMailbox(srv, 'Projects')).toBe(true);
    expect(hasMailbox(srv, 'Other')).toBe(false);
  });

  it('create then delete sends nothing at all', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const f = await createFolder(h, acc.id, 'Gone soon');
    await deleteFolder(h, f.id);
    expect(pending(h, acc.id)).toBe(0);
    await goOnline(h, acc.id);
    expect(hasMailbox(srv, 'Gone soon')).toBe(false);
    expect(h.engine.ctx.folders.rowByPath(acc.id, 'Gone soon')).toBeNull();
  });

  it('a nested folder under a folder that is still local is created after its parent', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const parent = await createFolder(h, acc.id, 'Parent');
    await createFolder(h, acc.id, 'Child', 'Parent');
    await renameFolder(h, parent.id, 'Renamed');
    expect(h.engine.ctx.folders.rowByPath(acc.id, 'Renamed/Child')).not.toBeNull();
    expect(pending(h, acc.id)).toBe(2);
    await goOnline(h, acc.id);
    expect(hasMailbox(srv, 'Renamed')).toBe(true);
    expect(hasMailbox(srv, 'Renamed/Child')).toBe(true);
    expect(hasMailbox(srv, 'Parent')).toBe(false);
  });

  it('a local-only folder is not synced and a folder refresh keeps all waiting changes', async () => {
    const { h, server: srv, acc } = await boot();
    // Online, but nothing is sent: the queue is stopped. A refresh must not undo the local changes.
    h.engine.actions.stop();
    const local = await createFolder(h, acc.id, 'Local only');
    const projects = h.folderByPath(acc.id, 'Projects');
    await renameFolder(h, projects.id, 'Renamed');
    const doomed = await createFolder(h, acc.id, 'Doomed');
    // Make a server folder and delete it locally.
    await srv.withClient((c) => c.mailboxCreate('Old stuff'));
    await h.engine.sessions.get(acc.id).discoverFolders();
    const old = h.folderByPath(acc.id, 'Old stuff');
    await deleteFolder(h, old.id);
    await h.engine.sessions.get(acc.id).syncAll();
    await h.engine.sessions.get(acc.id).discoverFolders();
    expect(h.folderByPath(acc.id, 'Local only').id).toBe(local.id);
    expect(h.folderByPath(acc.id, 'Renamed').id).toBe(projects.id);
    expect(h.engine.ctx.folders.rowByPath(acc.id, 'Projects')).toBeNull();
    expect(h.engine.ctx.folders.rowByPath(acc.id, 'Old stuff')).toBeNull();
    expect(h.folderByPath(acc.id, 'Doomed').id).toBe(doomed.id);
    expect(hasMailbox(srv, 'Local only')).toBe(false);
  });

  it('moves to a folder that is only local wait for its create and use the real path', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const f = await createFolder(h, acc.id, 'Fresh');
    const m1 = byTitle(h, acc.id, 'Msg 1');
    const m2 = byTitle(h, acc.id, 'Msg 2');
    await apply(h, [m1.id], { type: 'move', destFolderId: f.id });
    await apply(h, [m2.id], { type: 'move', destFolderId: f.id });
    expect(h.folderMessages(f.id).map((m) => m.id).sort()).toEqual([m1.id, m2.id].sort());
    expect(pending(h, acc.id)).toBe(3);
    await renameFolder(h, f.id, 'Fresher'); // still local: just a new name
    expect(pending(h, acc.id)).toBe(3);

    await goOnline(h, acc.id);
    expect(subj(srv, 'Fresher')).toEqual(['Msg 1', 'Msg 2']);
    expect(hasMailbox(srv, 'Fresh')).toBe(false);
    expect(subj(srv, 'INBOX')).toEqual(['Msg 3', 'Msg 4']);
    expect(h.engine.ctx.messages.row(m1.id)!.uid).toBeGreaterThan(0);
    expect(h.engine.ctx.messages.row(m1.id)!.folder_id).toBe(f.id);
    expect(h.eventsOfType('action:failed')).toEqual([]);
  });

  it('deleting a local-only folder puts the messages moved into it back', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const f = await createFolder(h, acc.id, 'Temp');
    const m1 = byTitle(h, acc.id, 'Msg 1');
    await apply(h, [m1.id], { type: 'move', destFolderId: f.id });
    await deleteFolder(h, f.id);
    expect(pending(h, acc.id)).toBe(0);
    expect(h.engine.ctx.messages.row(m1.id)).toMatchObject({
      folder_id: h.folderByRole(acc.id, 'inbox').id,
    });
    await goOnline(h, acc.id);
    expect(subj(srv, 'INBOX')).toHaveLength(4);
    expect(hasMailbox(srv, 'Temp')).toBe(false);
  });

  it('moves queued before a rename use the old name; messages moved out of a deleted folder still move', async () => {
    const { h, server: srv, acc } = await boot({ folders: { Projects: seed(1).map((m) => ({ raw: m.raw.replace('Msg 1', 'Proj 1').replace(mid(1), '<p1@x>') })) } });
    await waitFor('projects synced', () => h.folderMessages(h.folderByPath(acc.id, 'Projects').id).length === 1);
    await goOffline(h, acc.id);
    const projects = h.folderByPath(acc.id, 'Projects');
    const inbox = h.folderByRole(acc.id, 'inbox');
    const m1 = byTitle(h, acc.id, 'Msg 1');
    const p1 = h.folderMessages(projects.id)[0]!;
    await apply(h, [m1.id], { type: 'move', destFolderId: projects.id }); // Inbox to Projects
    await apply(h, [p1.id], { type: 'move', destFolderId: inbox.id }); // Projects to Inbox
    await renameFolder(h, projects.id, 'Moved away');
    await deleteFolder(h, projects.id);
    expect(h.engine.ctx.folders.rowByPath(acc.id, 'Moved away')).toBeNull();
    await goOnline(h, acc.id);
    expect(hasMailbox(srv, 'Projects')).toBe(false);
    expect(hasMailbox(srv, 'Moved away')).toBe(false);
    // Msg 1 was waiting to move into the folder: it goes back, it is not lost with the folder.
    // Proj 1 left the folder first and arrives in the Inbox.
    expect(subj(srv, 'INBOX')).toEqual(['Msg 1', 'Msg 2', 'Msg 3', 'Msg 4', 'Proj 1']);
    expect(h.eventsOfType('action:failed')).toEqual([]);
  });

  it('the wanted name is taken on the server: the folder keeps a numbered name and the UI is told', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const projects = h.folderByPath(acc.id, 'Projects');
    await renameFolder(h, projects.id, 'Taken');
    const f = await createFolder(h, acc.id, 'Child', 'Taken');
    h.events.length = 0;
    await srv.withClient((c) => c.mailboxCreate('Taken'));
    await goOnline(h, acc.id);
    expect(hasMailbox(srv, 'Taken')).toBe(true);
    expect(hasMailbox(srv, 'Taken (2)')).toBe(true);
    expect(hasMailbox(srv, 'Taken (2)/Child')).toBe(true);
    expect(hasMailbox(srv, 'Projects')).toBe(false);
    expect(h.folderByPath(acc.id, 'Taken (2)').id).toBe(projects.id);
    expect(h.folderByPath(acc.id, 'Taken (2)/Child').id).toBe(f.id);
    const conflicts = h.eventsOfType('folder:conflict');
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      accountId: acc.id,
      op: 'rename',
      reason: 'exists',
      folderName: 'Taken',
      resolvedName: 'Taken (2)',
    });
  });

  it('the folder is gone on the server: the rename is dropped and the local folder removed', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const projects = h.folderByPath(acc.id, 'Projects');
    await renameFolder(h, projects.id, 'Whatever');
    h.events.length = 0;
    await srv.withClient((c) => c.mailboxDelete('Projects'));
    await goOnline(h, acc.id);
    expect(h.engine.ctx.folders.rowByPath(acc.id, 'Whatever')).toBeNull();
    expect(h.engine.ctx.folders.row(projects.id)).toBeNull();
    expect(hasMailbox(srv, 'Whatever')).toBe(false);
    expect(h.eventsOfType('folder:conflict')).toMatchObject([{ op: 'rename', reason: 'gone' }]);
  });

  it('deleting a folder that is already gone on the server is fine', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    await deleteFolder(h, h.folderByPath(acc.id, 'Projects').id);
    await srv.withClient((c) => c.mailboxDelete('Projects'));
    await goOnline(h, acc.id);
    expect(hasMailbox(srv, 'Projects')).toBe(false);
    expect(h.eventsOfType('folder:conflict')).toEqual([]);
  });

  it('creating a folder somebody else created meanwhile uses that folder', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const f = await createFolder(h, acc.id, 'Shared');
    await srv.withClient((c) => c.mailboxCreate('Shared'));
    await goOnline(h, acc.id);
    expect(h.folderByPath(acc.id, 'Shared').id).toBe(f.id);
    expect(h.engine.ctx.folders.rowsForAccount(acc.id).filter((r) => r.path === 'Shared')).toHaveLength(1);
    expect(h.eventsOfType('folder:conflict')).toEqual([]);
  });

  it('create, move into it, rename and delete survive a restart', async () => {
    const { dir, dbFile, secrets } = await persistent();
    const { h, server: srv, acc } = await boot({}, { dbFile, dataDir: dir, secrets });
    await goOffline(h, acc.id);
    const f = await createFolder(h, acc.id, 'Keep');
    const m1 = byTitle(h, acc.id, 'Msg 1');
    await apply(h, [m1.id], { type: 'move', destFolderId: f.id });
    const projects = h.folderByPath(acc.id, 'Projects');
    await renameFolder(h, projects.id, 'Clients');
    const tmp = await createFolder(h, acc.id, 'Tmp');
    expect(tmp.path).toBe('Tmp');
    expect(pending(h, acc.id)).toBe(4);

    const h2 = await restart(h, srv, dir, dbFile, secrets);
    expect(pending(h2, acc.id)).toBe(4);
    expect(h2.folderByPath(acc.id, 'Keep').id).toBe(f.id);
    await deleteFolder(h2, h2.folderByPath(acc.id, 'Tmp').id); // after the restart: cancels the create
    expect(pending(h2, acc.id)).toBe(4 - 1);
    h2.engine.start();
    await waitFor('queue empty', () => pending(h2, acc.id) === 0);
    await h2.engine.actions.drain();
    expect(subj(srv, 'Keep')).toEqual(['Msg 1']);
    expect(hasMailbox(srv, 'Clients')).toBe(true);
    expect(hasMailbox(srv, 'Projects')).toBe(false);
    expect(hasMailbox(srv, 'Tmp')).toBe(false);
    expect(h2.engine.ctx.messages.row(m1.id)!.uid).toBeGreaterThan(0);
  });
});

describe('folder names that are used again while the changes wait', () => {
  const row = (h: Harness, accountId: string, path: string) => h.engine.ctx.folders.rowByPath(accountId, path);
  const id = (h: Harness, accountId: string, path: string) => row(h, accountId, path)!.id;
  const start = () => boot({ folders: { P: seed(2) } });
  const conflicts = (h: Harness) => h.eventsOfType('folder:conflict').map((e) => [e.op, e.folderName, e.reason]);
  /** The folders here and on the server, of these names. */
  const both = (h: Harness, srv: FakeImapServer, accountId: string, names: string[]) => [
    names.filter((x) => row(h, accountId, x)?.selectable === 1),
    names.filter((x) => hasMailbox(srv, x)),
  ];

  it('a new folder gets the old name of a renamed one, and the renamed one is deleted', async () => {
    const { h, server: srv, acc } = await start();
    await goOffline(h, acc.id);
    const c = await createFolder(h, acc.id, 'C');
    await renameFolder(h, id(h, acc.id, 'P'), 'Q');
    await renameFolder(h, c.id, 'P');
    await deleteFolder(h, id(h, acc.id, 'Q'));
    expect(row(h, acc.id, 'P')!.id).toBe(c.id);
    await goOnline(h, acc.id);
    expect(both(h, srv, acc.id, ['C', 'P', 'Q'])).toEqual([['P'], ['P']]);
    expect([subj(srv, 'P'), conflicts(h)]).toEqual([[], []]);
  });

  it.each(['renamed', 'deleted'])('a new folder gets the name of one that was %s', async (what) => {
    const { h, server: srv, acc } = await start();
    await goOffline(h, acc.id);
    const c = await createFolder(h, acc.id, 'C');
    if (what === 'renamed') await renameFolder(h, id(h, acc.id, 'P'), 'Q');
    else await deleteFolder(h, id(h, acc.id, 'P'));
    await renameFolder(h, c.id, 'P');
    // (Mail for it would make the folder too.)
    if (what === 'deleted') await apply(h, [byTitle(h, acc.id, 'Msg 1').id], { type: 'move', destFolderId: c.id });
    await goOnline(h, acc.id);
    expect(both(h, srv, acc.id, ['C', 'P', 'Q'])).toEqual(what === 'renamed' ? [['P', 'Q'], ['P', 'Q']] : [['P'], ['P']]);
    expect(subj(srv, 'P')).toEqual(what === 'renamed' ? [] : ['Msg 1']);
    if (what === 'renamed') expect(subj(srv, 'Q')).toEqual(['Msg 1', 'Msg 2']);
    expect(conflicts(h)).toEqual([]);
  });

  it('a new folder in a folder that is renamed keeps its place, and mail for it gets there', async () => {
    const { h, server: srv, acc } = await start();
    await goOffline(h, acc.id);
    const t = await createFolder(h, acc.id, 't', 'P');
    await renameFolder(h, id(h, acc.id, 'P'), 'Q');
    await apply(h, [byTitle(h, acc.id, 'Msg 1').id], { type: 'move', destFolderId: t.id });
    await goOnline(h, acc.id);
    expect(both(h, srv, acc.id, ['P', 'P/t', 'Q', 'Q/t'])).toEqual([['Q', 'Q/t'], ['Q', 'Q/t']]);
    expect(subj(srv, 'Q/t')).toEqual(['Msg 1']);
  });

  it('a new folder with the name of a renamed one: its mail goes into the new one', async () => {
    const { h, server: srv, acc } = await start();
    await goOffline(h, acc.id);
    const p = id(h, acc.id, 'P');
    await renameFolder(h, p, 'Q');
    await createFolder(h, acc.id, 'P');
    await renameFolder(h, p, 'Z');
    const q = await createFolder(h, acc.id, 'Q');
    expect(h.engine.actions.serverPath(row(h, acc.id, 'Q')!)).toBe('Q');
    await apply(h, [byTitle(h, acc.id, 'Msg 1').id], { type: 'move', destFolderId: q.id });
    await goOnline(h, acc.id);
    expect(both(h, srv, acc.id, ['P', 'Q', 'Z'])).toEqual([['P', 'Q', 'Z'], ['P', 'Q', 'Z']]);
    expect([subj(srv, 'P'), subj(srv, 'Q'), subj(srv, 'Z')]).toEqual([[], ['Msg 1'], ['Msg 1', 'Msg 2']]);
  });

  it('the server has one of the names already: only the folder that wanted it gets a number', async () => {
    const { h, server: srv, acc } = await start();
    await goOffline(h, acc.id);
    await srv.withClient((c) => c.mailboxCreate('Q'));
    const p = id(h, acc.id, 'P');
    await renameFolder(h, p, 'Q');
    await createFolder(h, acc.id, 'P');
    await renameFolder(h, p, 'Z');
    await createFolder(h, acc.id, 'Q');
    await goOnline(h, acc.id);
    const names = ['P', 'Q', 'Q (2)', 'Z'];
    expect(both(h, srv, acc.id, names)).toEqual([['P', 'Q', 'Z'], ['P', 'Q', 'Z']]);
    expect(subj(srv, 'Z')).toEqual(['Msg 1', 'Msg 2']);
    expect(row(h, acc.id, 'Z')!.id).toBe(p);
  });

  describe('the server refuses the rename, and the old name is in use here again', () => {
    const marks = (h: Harness, accountId: string, path: string) =>
      h.engine.ctx.db
        .prepare('SELECT subject, pinned_at, snoozed_until, flag_flagged FROM message WHERE folder_id = ? ORDER BY subject')
        .raw()
        .all(id(h, accountId, path));
    const until = Date.now() + 86_400_000;
    /** P is renamed to Q; its first mail is pinned and flagged, its second one sleeps. */
    const marked = async () => {
      const { h, server: srv, acc } = await start();
      const p = id(h, acc.id, 'P');
      const [one, two] = ['Msg 1', 'Msg 2'].map((s) => h.folderMessages(p).find((m) => m.subject === s)!.id);
      await goOffline(h, acc.id);
      h.engine.ctx.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(one);
      await h.engine.handle('snooze.set', { messageIds: [two], until });
      await renameFolder(h, p, 'Q');
      await apply(h, [one!], { type: 'flag', flagged: true });
      srv.rejectNext(['RENAME'], { code: 'NOPERM', times: 1 });
      const same = () => {
        expect(marks(h, acc.id, 'P')).toEqual([['Msg 1', 5, null, 1], ['Msg 2', null, until, 0]]);
        expect(id(h, acc.id, 'P')).toBe(p);
        expect([subj(srv, 'P'), [...flagsOf(srv, 'P', 'Msg 1')]]).toEqual([['Msg 1', 'Msg 2'], expect.arrayContaining(['\\Flagged'])]);
        expect([h.eventsOfType('action:failed'), h.eventsOfType('pending:dropped')]).toEqual([[], []]);
      };
      return { h, srv, acc, p, same };
    };
    const names = ['P', 'P (2)', 'P (2)/t', 'P/t', 'Q', 'X'];

    it.each(['at once', 'after a sync'])('by a new folder: both stay, and each one keeps its mail (%s)', async (when) => {
      const { h, srv, acc, same } = await marked();
      const n = await createFolder(h, acc.id, 'P');
      const t = await createFolder(h, acc.id, 't', 'P');
      const [three, four] = ['Msg 3', 'Msg 4'].map((s) => byTitle(h, acc.id, s).id);
      await apply(h, [three!], { type: 'move', destFolderId: n.id });
      h.engine.ctx.db.prepare('UPDATE message SET pinned_at = 7 WHERE id = ?').run(three);
      await apply(h, [four!], { type: 'move', destFolderId: t.id });
      await goOnline(h, acc.id);
      const check = () => {
        expect(both(h, srv, acc.id, names)).toEqual([['P', 'P (2)', 'P (2)/t'], ['P', 'P (2)', 'P (2)/t']]);
        same();
        expect([marks(h, acc.id, 'P (2)'), subj(srv, 'P (2)')]).toEqual([[['Msg 3', 7, null, 0]], ['Msg 3']]);
        expect([id(h, acc.id, 'P (2)'), id(h, acc.id, 'P (2)/t'), subj(srv, 'P (2)/t')]).toEqual([n.id, t.id, ['Msg 4']]);
        expect(h.eventsOfType('folder:conflict')).toMatchObject([
          { op: 'rename', folderName: 'Q', reason: 'refused' },
          { op: 'create', folderName: 'P', reason: 'exists', resolvedName: 'P (2)' },
        ]);
      };
      check();
      if (when === 'at once') return;
      await h.engine.sessions.get(acc.id).discoverFolders();
      for (const p of names) if (row(h, acc.id, p)) await h.engine.sessions.get(acc.id).syncFolderById(id(h, acc.id, p));
      check();
    });

    it('by another folder that was renamed to it', async () => {
      const { h, srv, acc, same } = await marked();
      const x = id(h, acc.id, 'Projects');
      await renameFolder(h, x, 'P');
      await apply(h, [byTitle(h, acc.id, 'Msg 3').id], { type: 'move', destFolderId: x });
      await goOnline(h, acc.id);
      expect(both(h, srv, acc.id, [...names, 'Projects'])).toEqual([['P', 'P (2)'], ['P', 'P (2)']]);
      same();
      expect([id(h, acc.id, 'P (2)'), subj(srv, 'P (2)')]).toEqual([x, ['Msg 3']]);
      expect(h.eventsOfType('folder:conflict')).toMatchObject([
        { op: 'rename', folderName: 'Q', reason: 'refused' },
        { op: 'rename', folderName: 'P', reason: 'exists', resolvedName: 'P (2)' },
      ]);
    });

    it('and the old one was renamed once more since: it gets that name', async () => {
      const { h, srv, acc, p } = await marked();
      const n = await createFolder(h, acc.id, 'P');
      await renameFolder(h, p, 'X');
      await goOnline(h, acc.id);
      const there = [['P (2)', 'X'], ['P (2)', 'X']];
      expect(both(h, srv, acc.id, names)).toEqual(there);
      expect([id(h, acc.id, 'X'), id(h, acc.id, 'P (2)'), subj(srv, 'X'), subj(srv, 'P (2)')]).toEqual([p, n.id, ['Msg 1', 'Msg 2'], []]);
    });

    it('and the new one is renamed or deleted again: nothing takes the place of the old one', async () => {
      const { h, srv, acc, same } = await marked();
      const n = await createFolder(h, acc.id, 'P');
      await renameFolder(h, n.id, 'X');
      const again = await createFolder(h, acc.id, 'P');
      await deleteFolder(h, again.id);
      await goOnline(h, acc.id);
      expect(both(h, srv, acc.id, names)).toEqual([['P', 'X'], ['P', 'X']]);
      same();
      expect(conflicts(h)).toEqual([['rename', 'Q', 'refused']]);
    });
  });

  it('the server puts a new folder somewhere else: the changes behind it follow', async () => {
    const { h, server: srv, acc } = await start();
    await goOffline(h, acc.id);
    const n = await createFolder(h, acc.id, 'N');
    const t = await createFolder(h, acc.id, 't', 'N');
    await renameFolder(h, id(h, acc.id, 'P'), 'Q');
    await renameFolder(h, n.id, 'P'); // (waits behind the other rename)
    await renameFolder(h, t.id, 'u');
    await apply(h, [byTitle(h, acc.id, 'Msg 3').id], { type: 'move', destFolderId: t.id });
    // The server answers CREATE N with another path.
    const session = h.engine.sessions.get(acc.id);
    const run = session.run.bind(session);
    const made: string[] = [];
    session.run = ((lane: never, fn: (c: { mailboxCreate(p: string): Promise<unknown> }) => Promise<unknown>) =>
      run(lane, ((c: { mailboxCreate(p: string): Promise<unknown> }) => {
        const create = c.mailboxCreate.bind(c);
        c.mailboxCreate = (p) => {
          made.push(p);
          return create(p === 'N' ? 'Box N' : p);
        };
        return fn(c).finally(() => void (c.mailboxCreate = create));
      }) as never)) as never;
    await goOnline(h, acc.id);
    expect(made).toEqual(['N', 'Box N/t']);
    expect(both(h, srv, acc.id, ['N', 'Box N', 'P', 'P/t', 'P/u', 'Q'])).toEqual([['P', 'P/u', 'Q'], ['P', 'P/u', 'Q']]);
    expect([id(h, acc.id, 'P'), id(h, acc.id, 'P/u'), subj(srv, 'P/u'), conflicts(h)]).toEqual([n.id, t.id, ['Msg 3'], []]);
  });

  it('a name that only stands above other folders is taken: a rename cannot collide with them', async () => {
    const { h, server: srv, acc } = await start();
    await srv.withClient(async (c) => {
      for (const p of ['P/t', 'Q', 'Q/t']) await c.mailboxCreate(p);
    });
    await h.engine.sessions.get(acc.id).discoverFolders();
    await goOffline(h, acc.id);
    await deleteFolder(h, id(h, acc.id, 'P'));
    await expect(renameFolder(h, id(h, acc.id, 'Q'), 'P')).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
    // A new folder can have it: the server makes it a real folder again.
    const p = await createFolder(h, acc.id, 'P');
    await apply(h, [byTitle(h, acc.id, 'Msg 1').id], { type: 'move', destFolderId: p.id });
    await goOnline(h, acc.id);
    expect([subj(srv, 'P'), conflicts(h)]).toEqual([['Msg 1'], []]);
    expect(both(h, srv, acc.id, ['P', 'P/t', 'Q', 'Q/t'])).toEqual([['P', 'P/t', 'Q', 'Q/t'], ['P', 'P/t', 'Q', 'Q/t']]);
  });

  it.each(['done', 'refused'])('a new folder that took a folder of the server along, and is deleted again: the other one goes where it is here (rename %s)', async (what) => {
    const { h, server: srv, acc } = await start();
    await srv.withClient((c) => c.mailboxCreate('P/t'));
    await h.engine.sessions.get(acc.id).discoverFolders();
    await apply(h, [byTitle(h, acc.id, 'Msg 3').id], { type: 'move', destFolderId: id(h, acc.id, 'P/t') });
    await h.engine.actions.flush(acc.id);
    await goOffline(h, acc.id);
    const t = id(h, acc.id, 'P/t');
    await deleteFolder(h, id(h, acc.id, 'P'));
    const p = await createFolder(h, acc.id, 'P');
    await renameFolder(h, p.id, 'X');
    await renameFolder(h, t, 'u');
    await deleteFolder(h, p.id);
    expect(id(h, acc.id, 'X/u')).toBe(t);
    if (what === 'refused') srv.rejectNext(['RENAME'], { code: 'NOPERM', times: 1 });
    await goOnline(h, acc.id);
    const path = what === 'done' ? 'X/u' : 'P/u';
    expect([id(h, acc.id, path), subj(srv, path), h.folderMessages(t).map((m) => m.subject)]).toEqual([t, ['Msg 3'], ['Msg 3']]);
    expect(conflicts(h)).toEqual(what === 'done' ? [] : [['rename', 'X', 'refused']]);
    expect(pending(h, acc.id)).toBe(0);
  });

  it('the folder list is read between the delete of a folder with folders in it and the new one of that name: it can be opened', async () => {
    const { h, server: srv, acc } = await start();
    await srv.withClient((c) => c.mailboxCreate('P/t'));
    await h.engine.sessions.get(acc.id).discoverFolders();
    await goOffline(h, acc.id);
    await deleteFolder(h, id(h, acc.id, 'P'));
    const p = await createFolder(h, acc.id, 'P');
    const hold = srv.holdCommands(['CREATE']);
    await net(h, true);
    await waitFor('the new folder is being made', () => hold.held() > 0);
    // The server has P only as a name above P/t now.
    await h.engine.sessions.get(acc.id).discoverFolders();
    const during = row(h, acc.id, 'P');
    hold.release();
    expect(during).toMatchObject({ id: p.id, selectable: 1 });
    await goOnline(h, acc.id);
    expect(both(h, srv, acc.id, ['P', 'P/t'])).toEqual([['P', 'P/t'], ['P', 'P/t']]);
    expect(row(h, acc.id, 'P')).toMatchObject({ id: p.id, selectable: 1 });
  });

  it('new folders are ready one after the other while the folder list is read: none of them goes away', async () => {
    const { h, acc } = await start();
    const session = h.engine.sessions.get(acc.id) as unknown as { run(...a: unknown[]): Promise<unknown>; discoverFolders(): Promise<void> };
    const real = session.run.bind(session);
    const names = ['N1', 'N2', 'N3'];
    const left = [...names];
    session.run = async (...a) => {
      const got = await real(...a);
      const isList = typeof got === 'object' && got !== null && 'entries' in got;
      // The answer of the server is on its way, and the next new folder is finished before it is here.
      const next = isList ? left.shift() : undefined;
      if (next) {
        await createFolder(h, acc.id, next);
        await waitFor(`${next} is made`, () => h.engine.ctx.db.prepare("SELECT count(*) FROM pending_op WHERE kind = 'folderCreate'").pluck().get() === 0);
      }
      return got;
    };
    await session.discoverFolders();
    expect(names.map((n) => row(h, acc.id, n)?.path)).toEqual(names);
    expect(left).toEqual([]);
  });

  it('a folder that was only on this PC and is deleted again is not made by the mail that was to go there', async () => {
    const { h, server: srv, acc } = await start();
    await goOffline(h, acc.id);
    const [one, two] = h.folderMessages(id(h, acc.id, 'P'));
    const c = await createFolder(h, acc.id, 'C');
    await apply(h, [one!.id, two!.id], { type: 'move', destFolderId: c.id });
    await deleteFolder(h, id(h, acc.id, 'P'));
    await apply(h, [two!.id], { type: 'delete' }); // (this one goes on to Trash by itself)
    await deleteFolder(h, c.id);
    await goOnline(h, acc.id);
    expect(both(h, srv, acc.id, ['C', 'P'])).toEqual([[], []]);
    expect(subj(srv, 'Trash')).toEqual(['Msg 1', 'Msg 2']);
    expect(subj(srv, 'INBOX')).toHaveLength(4);
  });

  it.each(['deleted', 'still there'])('the server refuses the new folder: it is said where the mail for it is now (old folder %s)', async (what) => {
    const { h, server: srv, acc } = await start();
    await goOffline(h, acc.id);
    const [one] = h.folderMessages(id(h, acc.id, 'P'));
    const d = await createFolder(h, acc.id, 'D');
    await apply(h, [one!.id], { type: 'move', destFolderId: d.id });
    if (what === 'deleted') await deleteFolder(h, id(h, acc.id, 'P'));
    srv.rejectNext(['CREATE'], { code: 'NOPERM', times: 1 });
    await goOnline(h, acc.id);
    const e = h.eventsOfType('folder:conflict').find((x) => x.op === 'create')!;
    expect(e).toMatchObject({ folderName: 'D', reason: 'refused' });
    const trash = h.engine.ctx.folders.rowByRole(acc.id, 'trash')!.id;
    if (what === 'deleted') {
      expect(subj(srv, 'Trash')).toContain(one!.subject);
      expect(e.mailTo).toBe(trash);
    } else {
      expect(subj(srv, 'P')).toContain(one!.subject);
      expect(e).not.toHaveProperty('mailTo');
    }
  });

  it('a new folder took over the folders of another one and is deleted: they keep their place', async () => {
    const { h, server: srv, acc } = await start();
    await srv.withClient((c) => c.mailboxCreate('P/t'));
    await h.engine.sessions.get(acc.id).discoverFolders();
    await goOffline(h, acc.id);
    await deleteFolder(h, id(h, acc.id, 'P'));
    const p = await createFolder(h, acc.id, 'P');
    await renameFolder(h, id(h, acc.id, 'P/t'), 'u');
    await renameFolder(h, p.id, 'Q');
    await deleteFolder(h, p.id);
    const there = ['P/u', 'Q/u'].filter((x) => row(h, acc.id, x));
    expect(there).toHaveLength(1);
    await goOnline(h, acc.id);
    expect(both(h, srv, acc.id, ['P/t', 'P/u', 'Q/t', 'Q/u'])).toEqual([there, there]);
  });
});

describe('Empty Trash while moves into Trash wait', () => {
  it('queued moves to Trash are sent first and then deleted; nothing comes back after a sync', async () => {
    const { h, server: srv, acc } = await boot({ folders: { Trash: seed(1).map((m) => ({ raw: m.raw.replace('Msg 1', 'Old trash').replace(mid(1), '<old@x>') })) } });
    const trash = h.folderByRole(acc.id, 'trash');
    await waitFor('trash synced', () => h.folderMessages(trash.id).length === 1);
    await goOffline(h, acc.id);
    const m1 = byTitle(h, acc.id, 'Msg 1');
    const m2 = byTitle(h, acc.id, 'Msg 2');
    await apply(h, [m1.id, m2.id], { type: 'delete' }); // to Trash
    expect(h.folderMessages(trash.id)).toHaveLength(3);
    const res = await emptyFolder(h, trash.id);
    expect(res.deleted).toBe(3);
    expect(h.folderMessages(trash.id)).toHaveLength(0);
    expect(h.folderByRole(acc.id, 'trash').totalCount).toBe(0);
    expect(subj(srv, 'Trash')).toEqual(['Old trash']); // the server has not been told yet

    await goOnline(h, acc.id);
    expect(subj(srv, 'Trash')).toEqual([]);
    expect(subj(srv, 'INBOX')).toEqual(['Msg 3', 'Msg 4']);
    await h.engine.sessions.get(acc.id).syncAll();
    await h.engine.actions.drain();
    expect(h.folderMessages(trash.id)).toHaveLength(0);
    expect(h.inboxMessages(acc.id).map((m) => m.subject).sort()).toEqual(['Msg 3', 'Msg 4']);
    expect(h.engine.ctx.messages.idsForFolder(trash.id)).toEqual([]);
    expect(h.eventsOfType('action:failed')).toEqual([]);
  });

  it('a sync while the empty still waits does not bring the old mail back, and a restart in between is fine', async () => {
    const { dir, dbFile, secrets } = await persistent();
    const { h, server: srv, acc } = await boot(
      { folders: { Trash: seed(2).map((m, i) => ({ raw: m.raw.replace(`Msg ${i + 1}`, `Dead ${i + 1}`).replace(mid(i + 1), `<d${i}@x>`) })) } },
      { dbFile, dataDir: dir, secrets },
    );
    const trash = h.folderByRole(acc.id, 'trash');
    await waitFor('trash synced', () => h.folderMessages(trash.id).length === 2);
    await goOffline(h, acc.id);
    const m1 = byTitle(h, acc.id, 'Msg 1');
    await apply(h, [m1.id], { type: 'delete' });
    await emptyFolder(h, trash.id);
    expect(pending(h, acc.id)).toBe(2);

    const h2 = await restart(h, srv, dir, dbFile, secrets);
    expect(pending(h2, acc.id)).toBe(2);
    expect(h2.folderMessages(trash.id)).toHaveLength(0);
    h2.engine.start();
    await waitFor('queue empty', () => pending(h2, acc.id) === 0);
    await h2.engine.actions.drain();
    await h2.engine.sessions.get(acc.id).syncAll();
    expect(subj(srv, 'Trash')).toEqual([]);
    expect(subj(srv, 'INBOX')).toEqual(['Msg 2', 'Msg 3', 'Msg 4']);
    expect(h2.folderMessages(trash.id)).toHaveLength(0);
    expect(h2.inboxMessages(acc.id)).toHaveLength(3);
  });

  it('a refusal by the server brings the hidden mail back', async () => {
    const { h, server: srv, acc } = await boot({ folders: { Trash: seed(1).map((m) => ({ raw: m.raw.replace('Msg 1', 'Keepme').replace(mid(1), '<k@x>') })) } });
    const trash = h.folderByRole(acc.id, 'trash');
    await waitFor('trash synced', () => h.folderMessages(trash.id).length === 1);
    srv.rejectCommands(['UID STORE', 'STORE']);
    h.events.length = 0;
    await emptyFolder(h, trash.id).catch((e) => e);
    await waitFor('failure reported', () => h.eventsOfType('action:failed').length > 0);
    expect(h.folderMessages(trash.id)).toHaveLength(1);
    expect(h.eventsOfType('folder:conflict')).toMatchObject([{ op: 'empty', reason: 'refused' }]);
    expect(pending(h, acc.id)).toBe(0);
  });

  it('online, folders.empty still finishes before it returns', async () => {
    const { h, server: srv, acc } = await boot({ folders: { Trash: seed(2) } });
    const trash = h.folderByRole(acc.id, 'trash');
    await waitFor('trash synced', () => h.folderMessages(trash.id).length === 2);
    const res = await emptyFolder(h, trash.id);
    expect(res.deleted).toBe(2);
    expect(srv.mailbox('Trash').messages).toHaveLength(0);
    expect(h.folderMessages(trash.id)).toHaveLength(0);
  });
});

describe('Archive without an Archive folder', () => {
  it('offline: the folder is created and the message moved when the account is back', async () => {
    const { h, server: srv, acc } = await boot({ omitFolders: ['Archive'] });
    expect(h.engine.ctx.folders.rowByRole(acc.id, 'archive')).toBeNull();
    await goOffline(h, acc.id);
    const m1 = byTitle(h, acc.id, 'Msg 1');
    const m2 = byTitle(h, acc.id, 'Msg 2');
    const r1 = await apply(h, [m1.id], { type: 'archive' });
    expect(r1.failed).toEqual([]);
    const r2 = await apply(h, [m2.id], { type: 'archive' });
    expect(r2.failed).toEqual([]);
    const archive = h.folderByRole(acc.id, 'archive');
    expect(h.folderMessages(archive.id).map((m) => m.id).sort()).toEqual([m1.id, m2.id].sort());
    expect(pending(h, acc.id)).toBe(3); // one create + two moves
    expect(hasMailbox(srv, 'Archive')).toBe(false);

    await goOnline(h, acc.id);
    expect(subj(srv, 'Archive')).toEqual(['Msg 1', 'Msg 2']);
    expect(subj(srv, 'INBOX')).toEqual(['Msg 3', 'Msg 4']);
    expect(h.folderByRole(acc.id, 'archive').id).toBe(archive.id);
    expect(h.engine.ctx.folders.rowsForAccount(acc.id).filter((r) => r.role === 'archive')).toHaveLength(1);
    expect(h.eventsOfType('action:failed')).toEqual([]);
  });

  it('survives a restart in between', async () => {
    const { dir, dbFile, secrets } = await persistent();
    const { h, server: srv, acc } = await boot({ omitFolders: ['Archive'] }, { dbFile, dataDir: dir, secrets });
    await goOffline(h, acc.id);
    const m1 = byTitle(h, acc.id, 'Msg 1');
    await apply(h, [m1.id], { type: 'archive' });
    expect(pending(h, acc.id)).toBe(2);
    const h2 = await restart(h, srv, dir, dbFile, secrets);
    h2.engine.start();
    await waitFor('queue empty', () => pending(h2, acc.id) === 0);
    await h2.engine.actions.drain();
    expect(subj(srv, 'Archive')).toEqual(['Msg 1']);
    expect(h2.engine.ctx.messages.row(m1.id)!.uid).toBeGreaterThan(0);
  });

  it('online it still works at once', async () => {
    const { h, server: srv, acc } = await boot({ omitFolders: ['Archive'] });
    const m1 = byTitle(h, acc.id, 'Msg 1');
    await apply(h, [m1.id], { type: 'archive' });
    await waitFor('archived', () => subj(srv, 'Archive').length === 1);
    await h.engine.actions.drain();
    expect(subj(srv, 'Archive')).toEqual(['Msg 1']);
  });
});

describe('replied marks and reading a message whose move waits', () => {
  it('markReplied on a message with a waiting move is applied after the move', async () => {
    const { h, server: srv, acc } = await boot();
    await goOffline(h, acc.id);
    const m1 = byTitle(h, acc.id, 'Msg 1');
    const projects = h.folderByPath(acc.id, 'Projects');
    await apply(h, [m1.id], { type: 'move', destFolderId: projects.id });
    expect(h.engine.ctx.messages.row(m1.id)!.uid).toBeLessThan(0);
    h.engine.actions.markReplied(m1.id, 'answered');
    expect(h.engine.ctx.messages.row(m1.id)!.flag_answered).toBe(1);
    expect(pending(h, acc.id)).toBe(2);
    await goOnline(h, acc.id);
    expect(subj(srv, 'Projects')).toEqual(['Msg 1']);
    expect(flagsOf(srv, 'Projects', 'Msg 1')).toContain('\\Answered');
  });

  it('markReplied offline is sent later, also after a restart; forwards use $Forwarded', async () => {
    const { dir, dbFile, secrets } = await persistent();
    const { h, server: srv, acc } = await boot({}, { dbFile, dataDir: dir, secrets });
    await goOffline(h, acc.id);
    const m2 = byTitle(h, acc.id, 'Msg 2');
    const m3 = byTitle(h, acc.id, 'Msg 3');
    h.engine.actions.markReplied(m2.id, 'answered');
    h.engine.actions.markReplied(m3.id, 'forwarded');
    expect(pending(h, acc.id)).toBe(2);
    const h2 = await restart(h, srv, dir, dbFile, secrets);
    expect(pending(h2, acc.id)).toBe(2);
    h2.engine.start();
    await waitFor('queue empty', () => pending(h2, acc.id) === 0);
    await h2.engine.actions.drain();
    expect(flagsOf(srv, 'INBOX', 'Msg 2')).toContain('\\Answered');
    expect(flagsOf(srv, 'INBOX', 'Msg 3')).toContain('$Forwarded');
  });

  it('a body that is not cached opens from the original folder while its move waits', async () => {
    const { h, server: srv, acc } = await boot();
    // Online, but the queue is stopped: the move stays queued.
    h.engine.actions.stop();
    const m1 = byTitle(h, acc.id, 'Msg 1');
    const projects = h.folderByPath(acc.id, 'Projects');
    await apply(h, [m1.id], { type: 'move', destFolderId: projects.id });
    expect(h.engine.ctx.messages.row(m1.id)!.uid).toBeLessThan(0);
    expect(h.engine.ctx.messages.row(m1.id)!.body_state).not.toBe('cached');
    const body = (await h.engine.handle('messages.get', { messageId: m1.id })) as MessageBody;
    expect(body.text).toContain('Body of message 1');
    const raw = (await h.engine.handle('messages.rawSource', { messageId: m1.id })) as { source: string };
    expect(raw.source).toContain('Subject: Msg 1');
    expect(subj(srv, 'INBOX')).toHaveLength(4); // the move has not happened
  });

  it('after a folder was rebuilt on the server, the waiting message is found by Message-ID', async () => {
    const { h, server: srv, acc } = await boot();
    h.engine.actions.stop();
    const m2 = byTitle(h, acc.id, 'Msg 2');
    await apply(h, [m2.id], { type: 'move', destFolderId: h.folderByPath(acc.id, 'Projects').id });
    const rawOf = (n: number) => ({ raw: String(srv.mailbox('INBOX').messages.find((m) => String(m.raw).includes(`Subject: Msg ${n}\r\n`))!.raw) });
    srv.resetMailbox('INBOX', [rawOf(4), rawOf(2)]); // (the same mails: another date line would be another mail)
    const body = (await h.engine.handle('messages.get', { messageId: m2.id })) as MessageBody;
    expect(body.text).toContain('Body of message 2');
  });
});
