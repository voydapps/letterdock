// The server refuses a move while something waits for it, and the mail falls back into the folder that is to be
// deleted or emptied. The user had moved it out: it must not be deleted for good with the rest.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppEvent, SelectionSnapshot } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { DEFAULT_PLUGINS, rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';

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
const mail = (subject: string) => ({
  raw: rawMessage({ subject, messageId: `<${subject}@x>`, from: 'News <news@shop.example>', date: new Date((clock += 1000)) }),
});
const subjectOf = (raw: unknown) => /Subject: (.*)\r?\n/.exec(String(raw))![1]!;
const on = (path: string) => (server!.raw.getMailbox(path)?.messages ?? []).map((m) => subjectOf(m.raw)).sort();
const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;
const folder = (path: string) => h!.folderByPath(acc, path).id;
const rows = (path: string) => h!.folderMessages(folder(path));
const here = (path: string) => rows(path).map((m) => m.subject).sort();
const idOf = (path: string, subject: string) => rows(path).find((m) => m.subject === subject)!.id;
const act = (path: string, subjects: string[], action: object) =>
  call('messages.apply', { messageIds: subjects.map((s) => idOf(path, s)), action });
const online = () => waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
const sent = () =>
  waitFor('queue empty', async () => {
    await h!.engine.actions.flush(acc);
    return h!.engine.actions.count(acc) === 0;
  });
async function boot(o: FakeImapOptions, ho: HarnessOptions = {}): Promise<void> {
  server = await startFakeImap(o);
  h = await createHarness(server, ho);
  acc = (await h.addAccount()).id;
  await waitFor('all folders synced', () => {
    const f = h!.engine.ctx.folders.rowsForAccount(acc);
    return f.length > 5 && f.every((x) => x.uidvalidity !== null);
  });
  await waitForInboxCursors(h, [acc]);
  await online();
}

const HOW = [
  { name: 'NOPERM', plugins: DEFAULT_PLUGINS, command: 'UID MOVE', code: 'NOPERM' },
  { name: 'OVERQUOTA, without MOVE', plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE'), command: 'UID COPY', code: 'OVERQUOTA' },
];

/** Move this mail; the server is at work on it, and will refuse it after `release()`. */
async function onItsWay(from: string, subject: string, to: string, how: { command: string; code: string }): Promise<{ release(): void }> {
  server!.rejectNext([how.command], { times: Infinity, code: how.code, text: 'No' });
  const hold = server!.holdCommands(['UID SEARCH']);
  await act(from, [subject], { type: 'move', destFolderId: folder(to) });
  await waitFor('the server is at work', () => hold.held() > 0);
  return hold;
}

for (const how of HOW) {
  describe(`a move is refused for good (${how.name}) while something waits for it`, () => {
    it('Delete folder: the folder stays, with the mail', async () => {
      await boot({ folders: { Projects: [mail('One'), mail('Two')] }, plugins: how.plugins });
      const hold = await onItsWay('Projects', 'Two', 'INBOX', how);
      const done = call('folders.delete', { folderId: folder('Projects') });
      done.catch(() => undefined);
      hold.release();
      await expect(done).rejects.toMatchObject({ appError: { message: expect.stringContaining('could not be moved out') as string } });
      await sent();
      expect(on('Projects')).toEqual(['One', 'Two']);
      expect(here('Projects')).toEqual(['One', 'Two']);
      expect(h!.eventsOfType('action:failed')).toHaveLength(1);
      // Asked again, now that the user sees it there: it goes.
      server!.allowCommands();
      await call('folders.delete', { folderId: folder('Projects') });
      await sent();
      expect(server!.raw.getMailbox('Projects')).toBeUndefined();
    });

    it('Delete folder: also for a mail of a folder in it', async () => {
      await boot({ folders: { Projects: [mail('One')], 'Projects/Old': [mail('Two')] }, plugins: how.plugins });
      const hold = await onItsWay('Projects/Old', 'Two', 'INBOX', how);
      const done = call('folders.delete', { folderId: folder('Projects') });
      done.catch(() => undefined);
      hold.release();
      await expect(done).rejects.toThrow();
      await sent();
      expect([on('Projects'), on('Projects/Old')]).toEqual([['One'], ['Two']]);
    });

    for (const [name, path] of [['Trash', 'Trash'], ['Spam', 'Junk']] as const) {
      it(`Empty ${name}: the mail stays there and is shown; the rest goes`, async () => {
        await boot({ folders: { [path]: [mail('One'), mail('Two')] }, plugins: how.plugins });
        const hold = await onItsWay(path, 'Two', 'INBOX', how);
        const done = call('folders.empty', { folderId: folder(path) });
        hold.release();
        expect(await done).toEqual({ deleted: 1 });
        await sent();
        expect(on(path)).toEqual(['Two']);
        expect(here(path)).toEqual(['Two']);
      });
    }

    for (const waits of [true, false]) {
      it(`Empty Trash: also when the mail has no row here any more (the move is ${waits ? 'on its way' : 'next in the queue'})`, async () => {
        await boot({ folders: { Trash: [mail('One'), mail('Two')], Archive: [mail('Three')] }, plugins: how.plugins });
        const id = idOf('Trash', 'Two');
        const hold = server!.holdCommands(['UID STORE']);
        if (!waits) {
          await act('Archive', ['Three'], { type: 'markRead', read: true });
          await waitFor('the server is at work', () => hold.held() > 0);
        }
        let empty: Promise<unknown> | undefined;
        const begin = () => (empty = call('folders.empty', { folderId: folder('Trash') }));
        server!.rejectNext([how.command], {
          times: Infinity,
          code: how.code,
          text: 'No',
          before: () => {
            if (waits && !empty) void begin();
            h!.engine.ctx.messages.deleteById(id);
          },
        });
        await act('Trash', ['Two'], { type: 'move', destFolderId: folder('INBOX') });
        if (!waits) void begin();
        hold.release();
        await waitFor('asked', () => empty !== undefined);
        await empty;
        await sent();
        expect(on('Trash')).toEqual(['Two']);
        await waitFor('shown', () => here('Trash').length === 1);
      });
    }

    it.each([1, Infinity])('Delete folder: the move is next in the queue when the folder is deleted (refused times: %s)', async (times) => {
      await boot({ folders: { Projects: [mail('One'), mail('Two')], Archive: [mail('Three')] }, plugins: how.plugins });
      const hold = server!.holdCommands(['UID STORE']);
      await act('Archive', ['Three'], { type: 'markRead', read: true });
      await waitFor('the server is at work', () => hold.held() > 0);
      let sentTimes = 0;
      server!.rejectNext([how.command], { times, code: how.code, text: 'No', before: () => sentTimes++ });
      await act('Projects', ['Two'], { type: 'move', destFolderId: folder('INBOX') });
      const done = call('folders.delete', { folderId: folder('Projects') });
      done.catch(() => undefined);
      hold.release();
      await expect(done).rejects.toThrow();
      await sent();
      expect(sentTimes).toBe(1); // (a refusal for good is not tried again)
      expect([on('Projects'), on('INBOX')]).toEqual([['One', 'Two'], []]);
      await waitFor('shown', () => here('Projects').length === 2);
    });

    it('Delete of a mail that was just taken out of Trash: it stays in Trash', async () => {
      await boot({ folders: { Trash: [mail('One'), mail('Two')] }, plugins: how.plugins });
      const hold = await onItsWay('Trash', 'Two', 'INBOX', how);
      const done = act('INBOX', ['Two'], { type: 'delete' });
      hold.release();
      await done;
      await sent();
      expect(on('Trash')).toEqual(['One', 'Two']);
      expect(here('Trash')).toEqual(['One', 'Two']);
      // Now it is shown in Trash: a delete there is for good.
      await act('Trash', ['Two'], { type: 'delete' });
      await sent();
      expect(on('Trash')).toEqual(['One']);
    });

    it('"Select all" in Trash and "Delete for good": not this mail', async () => {
      await boot({ folders: { Trash: [mail('One'), mail('Two')] }, plugins: how.plugins });
      const hold = await onItsWay('Trash', 'Two', 'INBOX', how);
      const s = await call<SelectionSnapshot>('selection.create', { scope: { kind: 'folder', folderId: folder('Trash') }, unreadOnly: false, grouped: false });
      await call('selection.apply', { jobId: 'j', selectionId: s.selectionId, action: { type: 'deletePermanent' }, excludeIds: [], confirm: true });
      hold.release();
      await waitFor('job finished', () => h!.events.find((e): e is AppEvent & { type: 'job:progress' } => e.type === 'job:progress' && e.finished));
      await sent();
      expect(on('Trash')).toEqual(['Two']);
    });
  });
}

it('Delete pressed again while the mail is on its way to Trash: it is not deleted for good', async () => {
  await boot({ inbox: [mail('One')] });
  const hold = server!.holdCommands(['UID SEARCH']);
  const id = idOf('INBOX', 'One');
  await act('INBOX', ['One'], { type: 'delete' });
  await waitFor('the server is at work', () => hold.held() > 0);
  const again = call('messages.apply', { messageIds: [id], action: { type: 'delete' } });
  hold.release();
  await again;
  await sent();
  expect(on('Trash')).toEqual(['One']);
  expect(here('Trash')).toEqual(['One']);
});

describe('the server did not answer the move while a delete waits for it', () => {
  it('Delete folder: the mail that was moved is safe', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    server!.loseAnswers(['UID MOVE']);
    await act('Projects', ['Two'], { type: 'move', destFolderId: folder('INBOX') });
    await call('folders.delete', { folderId: folder('Projects') }).catch(() => undefined);
    await online();
    await sent();
    expect(on('INBOX')).toEqual(['Two']);
    expect(server!.raw.getMailbox('Projects')).toBeUndefined();
  });

  for (const how of HOW) {
    it(`the connection breaks, then the server refuses (${how.name}): nothing of it is deleted`, async () => {
      await boot({ folders: { Projects: [mail('One'), mail('Two')], Trash: [mail('Three'), mail('Four')] }, plugins: how.plugins });
      server!.dropOnCommands([how.command]);
      await act('Projects', ['Two'], { type: 'move', destFolderId: folder('INBOX') });
      await act('Trash', ['Four'], { type: 'move', destFolderId: folder('INBOX') });
      await Promise.allSettled([call('folders.delete', { folderId: folder('Projects') }), call('folders.empty', { folderId: folder('Trash') })]);
      server!.allowCommands();
      server!.rejectNext([how.command], { times: Infinity, code: how.code, text: 'No' });
      await online();
      await sent();
      expect(on('Projects')).toEqual(['One', 'Two']);
      expect(on('Trash')).toEqual(['Four']);
    });

    it(`Letterdock is closed in the wait, then the server refuses (${how.name}): nothing of it is deleted`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'letterdock-it-'));
      dirs.push(dir);
      const files: HarnessOptions = { dataDir: dir, dbFile: join(dir, 'mail.db'), secrets: new Map<string, string>() };
      await boot({ folders: { Projects: [mail('One'), mail('Two')] }, plugins: how.plugins }, files);
      const hold = await onItsWay('Projects', 'Two', 'INBOX', how);
      const done = call('folders.delete', { folderId: folder('Projects') });
      done.catch(() => undefined);
      server!.dropConnections();
      hold.release();
      await h!.cleanup();
      h = await createHarness(server!, files);
      h.engine.start();
      await online();
      await sent();
      expect(on('Projects')).toEqual(['One', 'Two']);
    });
  }
});

describe('a mail is rescued from Trash or Spam, and then the folder is emptied', () => {
  const net = async (on_: boolean) => {
    await call('system.networkChanged', { online: on_ });
    await waitFor('the network', () => (h!.engine.sessions.statuses()[0]?.state === 'offline') !== on_);
  };
  const lostMail = () => h!.eventsOfType('pending:dropped').length;
  const moveOf = (id: number) => h!.engine.actions.queue.lastMove(acc, id)!;
  /** "Old" is on the server, and this PC does not have it: Empty deletes it too. */
  const start = async (path: string) => {
    await boot({ folders: { [path]: [mail('Old'), mail('One'), mail('Two')], P: [], Q: [] } });
    h!.engine.ctx.messages.deleteById(idOf(path, 'Old'));
    return idOf(path, 'Two');
  };
  const empty = (path: string) => call('folders.empty', { folderId: folder(path) }).catch(() => undefined);
  const to = (path: string) => ({ type: 'move', destFolderId: folder(path) });

  for (const [name, path] of [['Trash', 'Trash'], ['Spam', 'Junk']] as const) {
    it.each(['is moved again', 'is archived', 'is moved back', 'is moved back by Undo'])(`offline, Empty ${name}, and then the mail %s`, async (what) => {
      await start(path);
      await net(false);
      const { undoToken } = (await act(path, ['Two'], to('INBOX'))) as { undoToken: string };
      await empty(path);
      if (what === 'is moved again') await act('INBOX', ['Two'], to('P'));
      else if (what === 'is archived') await act('INBOX', ['Two'], { type: 'archive' });
      else if (what === 'is moved back') await act('INBOX', ['Two'], to(path));
      else await call('messages.undo', { undoToken });
      await net(true);
      await sent();
      const at = what === 'is moved again' ? 'P' : what === 'is archived' ? 'Archive' : path;
      expect([on(at), on(path)]).toEqual([['Two'], at === path ? ['Two'] : []]);
      await waitFor('shown', () => here(at).length === 1);
      expect(lostMail()).toBe(0);
    });

    it(`the server is not ready for the first move, Empty ${name}, and then the mail is moved again`, async () => {
      await start(path);
      let asked = 0;
      server!.rejectNext(['UID MOVE'], { times: 1, code: 'UNAVAILABLE', text: 'Later', before: () => asked++ });
      await act(path, ['Two'], to('INBOX'));
      await waitFor('it rests', () => asked === 1 && !h!.engine.actions.queue.forAccount(acc)[0]?.inFlight);
      const done = empty(path);
      await waitFor('Empty waits', () => h!.engine.actions.queue.folderOps(acc).length === 1);
      await act('INBOX', ['Two'], to('P'));
      await done;
      await sent();
      expect([on('P'), on(path)]).toEqual([['Two'], []]);
      expect(lostMail()).toBe(0);
    });
  }

  // (Then Empty takes only what it hid: "Old" stays, and it is shown after the next sync.)
  it.each(['its number in Trash is not known', 'its number is of an older Trash'])('offline, Empty, moved again, and %s', async (what) => {
    const id = await start('Trash');
    await net(false);
    await act('Trash', ['Two'], to('INBOX'));
    const op = moveOf(id);
    op.p = what === 'its number in Trash is not known' ? { ...op.p, origUid: null } : { ...op.p, srcUv: 77, origUid: 99 };
    h!.engine.actions.queue.persistPayload(op);
    await empty('Trash');
    await act('INBOX', ['Two'], to('P'));
    await net(true);
    await sent();
    expect([on('P'), on('Trash')]).toEqual([['Two'], ['Old']]);
    expect(lostMail()).toBe(0);
  });

  it('it is moved back while its number in Trash is not known', async () => {
    const id = await start('Trash');
    await net(false);
    await act('Trash', ['Two'], to('INBOX'));
    const op = moveOf(id);
    op.p = { ...op.p, origUid: null };
    await empty('Trash');
    await act('INBOX', ['Two'], { type: 'delete' });
    await net(true);
    await sent();
    expect(on('Trash')).toContain('Two'); // (the next check for missing mail shows it)
  });

  it('it has no row here when the folder it was moved to is deleted', async () => {
    const id = await start('Trash');
    await net(false);
    await act('Trash', ['Two'], to('P'));
    await empty('Trash');
    h!.engine.ctx.messages.deleteById(id);
    await call('folders.delete', { folderId: folder('P') }).catch(() => undefined);
    await net(true);
    await sent();
    expect(on('Trash')).toContain('Two');
  });

  it('the first move was sent and the connection broke, Empty, and then the mail is moved again', async () => {
    await start('Trash');
    let broke = false;
    server!.rejectNext(['UID MOVE'], {
      before: () => {
        broke = true;
        server!.dropConnections();
      },
    });
    await act('Trash', ['Two'], to('INBOX'));
    await waitFor('it broke', () => broke);
    await net(false);
    await empty('Trash');
    await act('INBOX', ['Two'], to('P'));
    await net(true);
    await sent();
    expect([on('P'), on('Trash')]).toEqual([['Two'], []]);
    expect(lostMail()).toBe(0);
  });

  it('it is moved into a folder that is deleted after Empty', async () => {
    await start('Trash');
    await net(false);
    await act('Trash', ['Two'], to('P'));
    await empty('Trash');
    await act('P', ['Two'], to('Q'));
    await call('folders.delete', { folderId: folder('Q') }).catch(() => undefined);
    await net(true);
    await sent();
    expect([...on('Trash'), ...on('INBOX')]).toEqual(['Two']);
    expect(lostMail()).toBe(0);
  });
});

describe('something comes into a folder while Empty or Delete waits for the server', () => {
  const PATHS = [['Trash', 'Trash', 'delete'], ['Spam', 'Junk', 'spam']] as const;
  /** The server is at work on something else. */
  const busy = async () => {
    const hold = server!.holdCommands(['UID STORE']);
    await act('Archive', ['Three'], { type: 'markRead', read: true });
    await waitFor('the server is at work', () => hold.held() > 0);
    return hold;
  };

  it.each(PATHS)('Empty %s: a mail that is put there meanwhile stays, and Undo works', async (_name, path, type) => {
    await boot({ inbox: [mail('New')], folders: { [path]: [mail('Old'), mail('One')], Archive: [mail('Three')] } });
    h!.engine.ctx.messages.deleteById(idOf(path, 'Old'));
    const hold = await busy();
    const done = call<{ deleted: number }>('folders.empty', { folderId: folder(path) });
    // (Its batch is not the one that is at work: this does not wait.)
    const { undoToken } = (await act('INBOX', ['New'], { type })) as { undoToken: string };
    hold.release();
    expect(await done).toEqual({ deleted: 1 });
    await sent();
    expect([on('INBOX'), on(path)]).toEqual([[], ['New']]);
    await waitFor('shown', () => here(path).length === 1);
    await call('messages.undo', { undoToken });
    await sent();
    expect([on('INBOX'), on(path)]).toEqual([['New'], []]);
  });

  it('Delete folder: new mail that arrives there meanwhile is not deleted', async () => {
    await boot({ folders: { P: [mail('One')], Archive: [mail('Three')] } });
    server!.deliver('P', mail('New'));
    const reading = server!.holdCommands(['UID FETCH']);
    const synced = h!.engine.sessions.get(acc).syncFolderById(folder('P'));
    await waitFor('it is being read', () => reading.held() > 0);
    const hold = await busy();
    const done = call('folders.delete', { folderId: folder('P') });
    done.catch(() => undefined);
    reading.release();
    await synced;
    expect(here('P')).toEqual(['New', 'One']);
    hold.release();
    await expect(done).rejects.toMatchObject({ appError: { message: expect.stringContaining('mail that you have not seen') as string } });
    await sent();
    expect([on('P'), here('P')]).toEqual([['New', 'One'], ['New', 'One']]);
    // Asked again: he can know it now.
    await call('folders.delete', { folderId: folder('P') });
    await sent();
    expect(server!.raw.getMailbox('P')).toBeUndefined();
  });
});
