// What the user clicks first happens first: Empty, Delete folder and "delete for good" never overtake an action that was
// clicked before them, also when that action still waits for a command that the server is slow with. Judged by what is on
// the server.
import { afterEach, describe, expect, it } from 'vitest';
import type { ApplyActionRes } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer | null = null;
let h: Harness | null = null;
let release: (() => void) | null = null;

afterEach(async () => {
  release?.();
  release = null;
  server?.dropConnections();
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
});

let acc = '';
const mail = (name: string) => ({ raw: rawMessage({ subject: name, messageId: `<${name}@x>` }) });
const on = (path: string) => (server!.raw.getMailbox(path)?.messages ?? []).map((m) => /Subject: (.*)\r?\n/.exec(String(m.raw))![1]!).sort();
const everywhere = () => ['INBOX', 'Archive', 'Trash', 'Junk', 'Projects'].flatMap(on).sort();
const folder = (path: string) => h!.engine.ctx.folders.rowByPath(acc, path)!.id;
const idOf = (path: string, name: string) =>
  h!.engine.ctx.db.prepare('SELECT id FROM message WHERE folder_id = ? AND subject = ?').pluck().get(folder(path), name) as number;
const call = <T = unknown>(channel: string, req: unknown) => h!.engine.handle(channel, req) as Promise<T>;
const act = (ids: number[], action: object, more: object = {}) => call<ApplyActionRes>('messages.apply', { messageIds: ids, action, ...more });
const waiting = () => h!.engine.ctx.db.prepare('SELECT count(*) FROM pending_op').pluck().get() as number;
const sent = async () => {
  await waitFor('all is sent', () => waiting() === 0);
  await h!.engine.actions.drain();
};

/** "Two" is the mail that the user wants to keep. */
const boot = async (inbox: string[], path: string, there: string[]) => {
  const boxes: Record<string, { raw: string }[]> = { [path]: there.map(mail) };
  server = await startFakeImap({ inbox: ['Zero', ...inbox].map(mail), folders: boxes });
  h = await createHarness(server);
  acc = (await h.addAccount()).id;
  await waitForInboxCursors(h, [acc]);
  await waitFor('every folder', () => ['Trash', 'Junk', 'Projects', 'INBOX'].every((p) => (h!.engine.ctx.folders.rowByPath(acc, p)?.uidvalidity ?? null) !== null));
  await waitFor('the mail', () => there.every((n) => idOf(path, n) !== undefined) && inbox.every((n) => idOf('INBOX', n) !== undefined));
};
/** The mail is opened (marked read), and the server is slow with that, or the line breaks then. */
const opened = async (id: number, how: 'slow' | 'dropped') => {
  const hold = server!.holdCommands(['UID STORE', 'STORE']);
  release = () => hold.release();
  void act([id], { type: 'markRead', read: true });
  await waitFor('the server is at work', () => hold.held() > 0);
  return () => {
    hold.release();
    release = null;
    if (how === 'dropped') server!.dropConnections();
  };
};
const PLACES = [['Trash', 'Trash'], ['Spam', 'Junk'], ['a folder', 'Projects']] as const;
/** Empty Trash or Spam; delete a folder of the user. */
const destroy = (path: string) => (path === 'Projects' ? call('folders.delete', { folderId: folder('Projects') }) : call('folders.empty', { folderId: folder(path) })).catch(() => undefined);

describe.each(['slow', 'dropped'] as const)('the server is at work on "read" (%s)', (how) => {
  it.each(PLACES)('open a mail in %s, move it out, and then the folder is emptied or deleted', async (_n, path) => {
    await boot([], path, ['One', 'Two']);
    const id = idOf(path, 'Two');
    const go = await opened(id, how);
    const moved = act([id], { type: 'move', destFolderId: folder('INBOX') }).catch(() => null);
    const gone = destroy(path);
    go();
    await Promise.all([moved, gone]);
    await sent();
    expect([on('INBOX'), everywhere()]).toEqual([['Two', 'Zero'], ['Two', 'Zero']]);
  });

  it.each(PLACES)('a mail is put into %s and opened there, Undo, and then the folder is emptied or deleted', async (_n, path) => {
    await boot(['Two'], path, ['One']);
    const { undoToken } = await act([idOf('INBOX', 'Two')], path === 'Trash' ? { type: 'delete' } : { type: 'move', destFolderId: folder(path) });
    await sent();
    await waitFor('it is there', () => on(path).includes('Two') && idOf(path, 'Two') !== undefined);
    const go = await opened(idOf(path, 'Two'), how);
    const undone = call('messages.undo', { undoToken }).catch(() => null);
    const gone = destroy(path);
    go();
    await Promise.all([undone, gone]);
    await sent();
    expect([on('INBOX'), everywhere()]).toEqual([['Two', 'Zero'], ['Two', 'Zero']]);
  });
});

describe('the server is at work on something else', () => {
  /** What was clicked before the server answers. */
  const during = async (clicks: () => Promise<unknown>[]) => {
    const go = await opened(idOf('INBOX', 'Zero'), 'slow');
    const all = clicks();
    go();
    const res = await Promise.allSettled(all);
    await sent();
    return res.map((r) => (r.status === 'fulfilled' ? 'ok' : (r.reason as { appError?: { message: string } }).appError?.message));
  };

  it.each([['Trash', 'Trash'], ['Spam', 'Junk']] as const)('a mail on its way from %s to a folder, the folder is deleted, and then Empty', async (_n, path) => {
    await boot([], path, ['One', 'Two']);
    await during(() => {
      void act([idOf(path, 'Two')], { type: 'move', destFolderId: folder('Projects') });
      return [destroy('Projects'), destroy(path)];
    });
    expect(everywhere()).toEqual(['Two', 'Zero']);
    const shown = h!.engine.ctx.db.prepare("SELECT count(*) FROM message WHERE subject = 'Two' AND flag_deleted = 0").pluck();
    await waitFor('shown', () => shown.get() === 1);
  });

  it.each([['Trash', 'Trash'], ['Spam', 'Junk']] as const)('the same, and the move waits already when the folder is deleted (%s)', async (_n, path) => {
    await boot([], path, ['One', 'Two']);
    const go = await opened(idOf('INBOX', 'Zero'), 'slow');
    await act([idOf(path, 'Two')], { type: 'move', destFolderId: folder('Projects') });
    const all = [destroy('Projects'), destroy(path)];
    go();
    await Promise.all(all);
    await sent();
    expect(everywhere()).toEqual(['Two', 'Zero']);
  });

  it.each([['Trash', 'Trash'], ['Spam', 'Junk']] as const)('the same, and the line broke when the move was sent (%s)', async (_n, path) => {
    await boot([], path, ['One', 'Two']);
    let broke = 0;
    // It breaks at every try until the folder is deleted. (A move that gets through puts the mail into that folder.)
    const there = () => h!.engine.ctx.folders.rowByPath(acc, 'Projects') !== null;
    server!.rejectNext(['UID MOVE'], { times: Infinity, when: there, before: () => (broke++, server!.dropConnections()) });
    void act([idOf(path, 'Two')], { type: 'move', destFolderId: folder('Projects') });
    await waitFor('it broke', () => broke > 0);
    await Promise.all([destroy('Projects'), destroy(path)]);
    await sent();
    expect(everywhere()).toEqual(['Two', 'Zero']);
  });

  it('Delete in Trash right after Undo: the mail came back, and goes to Trash, not away', async () => {
    await boot(['Two'], 'Trash', ['One']);
    const id = idOf('INBOX', 'Two');
    const { undoToken } = await act([id], { type: 'delete' });
    await sent();
    const go = await opened(idOf('Trash', 'Two'), 'slow');
    const all = [call('messages.undo', { undoToken }), act([idOf('Trash', 'Two')], { type: 'delete' })];
    go();
    await Promise.all(all);
    await sent();
    expect(on('Trash')).toEqual(['One', 'Two']);
  });

  it('the app is closed while Empty waits: nothing is emptied, and nobody waits for ever', async () => {
    await boot([], 'Trash', ['One', 'Two']);
    const id = idOf('Trash', 'Two');
    const go = await opened(id, 'slow');
    const moved = act([id], { type: 'move', destFolderId: folder('INBOX') }).catch(() => null);
    const gone = call('folders.empty', { folderId: folder('Trash') });
    gone.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));
    h!.engine.actions.stop();
    go();
    await expect(gone).rejects.toMatchObject({ appError: { code: 'CANCELLED' } });
    await moved;
    expect(h!.engine.ctx.db.prepare("SELECT count(*) FROM pending_op WHERE kind = 'folderEmpty'").pluck().get()).toBe(0);
    expect(on('Trash')).toEqual(['One', 'Two']);
  });

  it('Archive, and then a move of the same mail: the last click counts', async () => {
    await boot(['Two'], 'Trash', []);
    const id = idOf('INBOX', 'Two');
    const go = await opened(id, 'slow');
    const all = [act([id], { type: 'archive' }), act([id], { type: 'move', destFolderId: folder('Projects') })];
    go();
    await Promise.all(all);
    await sent();
    expect(on('Projects')).toEqual(['Two']);
  });

  it('a folder is deleted, and then a new one gets its name', async () => {
    await boot([], 'Projects', ['One']);
    const res = await during(() => [call('folders.delete', { folderId: folder('Projects') }), call('folders.create', { accountId: acc, parentPath: null, name: 'Projects' })]);
    expect([res, on('Projects')]).toEqual([['ok', 'ok'], []]);
  });
});

it('mail is to be read again, and its folder is gone by then: the engine goes on', async () => {
  await boot(['Two'], 'Trash', []);
  const a = h!.engine.actions as unknown as { fetchAgain(f: unknown, m: null): void; fetchNow(): void };
  const f = h!.engine.ctx.folders.rowByPath(acc, 'Projects')!;
  a.fetchAgain(f, null);
  h!.engine.ctx.folders.delete(f.id);
  expect(() => a.fetchNow()).not.toThrow();
});
