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
