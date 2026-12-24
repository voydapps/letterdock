// A delete is two steps on the server: the mail is marked as deleted, and then what is marked is taken away. When it stops
// in between, our mark must go again: a marked mail is hidden here and in other programs, and the next program that cleans
// up deletes it. The mark of another program is not ours to take away.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { DEFAULT_PLUGINS, rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';

const MARK = '\\Deleted';
let server: FakeImapServer;
let h: Harness;
let acc = '';
let dir = '';
let files: HarnessOptions = {};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'letterdock-marks-'));
  files = { dataDir: dir, dbFile: join(dir, 'mail.db'), secrets: new Map<string, string>(), actionPauseScale: 0.01 };
});
afterEach(async () => {
  await h.cleanup();
  await server.close().catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

const mail = (subject: string, flags: string[] = []) => ({ raw: rawMessage({ subject, messageId: `<${subject}@x>` }), flags });
const subjectOf = (raw: unknown) => /Subject: (.*)\r?\n/.exec(String(raw))![1]!;
const box = (path: string) => server.mailbox(path).messages;
const on = (path: string) => box(path).map((m) => subjectOf(m.raw)).sort();
const marked = (path: string) => box(path).filter((m) => [...m.flags].includes(MARK)).map((m) => subjectOf(m.raw)).sort();
const setMark = (path: string, subject: string) => void box(path).find((m) => subjectOf(m.raw) === subject)!.flags.push(MARK);
const folder = (path: string) => h.folderByPath(acc, path).id;
const here = (path: string) => h.folderMessages(folder(path)).map((m) => m.subject).sort();
const idOf = (path: string, subject: string) => h.folderMessages(folder(path)).find((m) => m.subject === subject)!.id;
const call = <T>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const act = (ids: number[], action: object) => call('messages.apply', { messageIds: ids, action, confirm: true });
const sync = (path: string) => h.engine.sessions.get(acc).syncFolderById(folder(path));
const count = () => h.engine.actions.count(acc);
const sent = () =>
  waitFor('queue empty', async () => {
    await h.engine.actions.flush(acc);
    return count() === 0;
  });

async function boot(o: FakeImapOptions): Promise<void> {
  server = await startFakeImap(o);
  h = await createHarness(server, files);
  acc = (await h.addAccount()).id;
  await waitFor('all folders synced', () => {
    const f = h.engine.ctx.folders.rowsForAccount(acc).filter((x) => x.selectable === 1);
    return f.length >= 4 && f.every((x) => x.uidvalidity !== null);
  });
  await waitForInboxCursors(h, [acc]);
}

/**
 * The line drops when the mail is marked, before it is taken away. After that the server refuses the delete for good, and
 * `next` runs. The answer: what was in Trash at that moment, and what of it was marked. (The next try comes a few
 * milliseconds later and takes the marks off, so a test that looks itself can be too late.)
 */
function breakOff(next: () => void): () => { there: string[]; marked: string[] } | null {
  let broke: { there: string[]; marked: string[] } | null = null;
  server.rejectNext(['UID EXPUNGE'], {
    before: () => {
      broke = { there: on('Trash'), marked: marked('Trash') };
      server.dropConnections();
      server.rejectNext(['UID EXPUNGE'], { code: 'NOPERM', times: 1e6 });
      next();
    },
  });
  return () => broke;
}

describe('the line drops between the mark and the delete, and then the server refuses the delete', () => {
  const forGood = () => act([idOf('Trash', 'One'), idOf('Trash', 'Two')], { type: 'deletePermanent' });
  const empty = () => call('folders.empty', { folderId: folder('Trash') }).catch(() => undefined);

  it.each([['delete for good', forGood], ['Empty Trash', empty]])('%s: the marks go again', async (_what, run) => {
    await boot({ folders: { Trash: [mail('One'), mail('Two')] } });
    const broke = breakOff(() => undefined);
    void run();
    expect(await waitFor('it broke', broke)).toEqual({ there: ['One', 'Two'], marked: ['One', 'Two'] });
    await sent();
    expect([on('Trash'), marked('Trash')]).toEqual([['One', 'Two'], []]);
    await sync('Trash');
    expect(here('Trash')).toEqual(['One', 'Two']);
  });

  it.each([['delete for good', forGood], ['Empty Trash', empty]])('%s, and the app was closed in between', async (_what, run) => {
    await boot({ folders: { Trash: [mail('One'), mail('Two')] } });
    const broke = breakOff(() => server.onLogin(() => ({ code: 'UNAVAILABLE', text: 'Try again later.' })));
    void run();
    await waitFor('it broke', broke);
    await h.cleanup();
    server.onLogin(() => null);
    h = await createHarness(server, files);
    h.engine.start?.();
    await waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
    await sent();
    expect([on('Trash'), marked('Trash')]).toEqual([['One', 'Two'], []]);
    await sync('Trash');
    expect(here('Trash')).toEqual(['One', 'Two']);
  });

  it.each([['delete for good', forGood], ['Empty Trash', empty]])('%s: a mark that another program set before the first try stays', async (_what, run) => {
    await boot({ folders: { Trash: [mail('One'), mail('Two')] } });
    setMark('Trash', 'Two');
    const broke = breakOff(() => undefined);
    void run();
    await waitFor('it broke', broke);
    await sent();
    expect([on('Trash'), marked('Trash')]).toEqual([['One', 'Two'], ['Two']]);
  });

  it('the user moves the mail out after that, and another program cleans up: it lives', async () => {
    await boot({ folders: { Trash: [mail('One'), mail('Two')] } });
    const broke = breakOff(() => undefined);
    void empty();
    await waitFor('it broke', broke);
    await sent();
    await act([idOf('Trash', 'One')], { type: 'move', destFolderId: folder('INBOX') });
    await sent();
    for (const p of ['INBOX', 'Trash']) server.raw.connections.values().next().value!.expungeSpecificMessages(server.mailbox(p), (m) => [...m.flags].includes(MARK));
    expect([on('INBOX'), on('Trash')]).toEqual([['One'], ['Two']]);
    await sync('INBOX');
    expect(here('INBOX')).toEqual(['One']);
  });

  it('it drops again when the marks are taken off: the next try does it', async () => {
    await boot({ folders: { Trash: [mail('One')] } });
    let drops = 0;
    server.rejectNext(['UID EXPUNGE'], { code: 'NOPERM', times: 1e6 });
    server.rejectNext(['UID STORE'], {
      when: (c) => JSON.stringify(c.attributes).includes('-FLAGS'),
      before: () => {
        drops++;
        server.dropConnections();
      },
    });
    await act([idOf('Trash', 'One')], { type: 'deletePermanent' });
    await waitFor('it dropped', () => drops === 1);
    await sent();
    expect([on('Trash'), marked('Trash')]).toEqual([['One'], []]);
  });
});

describe('mail that is marked as deleted on the server, and the user moves it', () => {
  it.each([['MOVE', DEFAULT_PLUGINS], ['no MOVE', DEFAULT_PLUGINS.filter((p) => p !== 'MOVE')]])('the mark does not go with it (%s)', async (_what, plugins) => {
    await boot({ folders: { Trash: [mail('One'), mail('Two')] }, plugins });
    setMark('Trash', 'One'); // (as versions before 0.9 could leave it)
    await act([idOf('Trash', 'One'), idOf('Trash', 'Two')], { type: 'move', destFolderId: folder('INBOX') });
    await sent();
    expect([on('Trash'), on('INBOX'), marked('INBOX')]).toEqual([[], ['One', 'Two'], []]);
    await sync('INBOX');
    expect(here('INBOX')).toEqual(['One', 'Two']);
  });

  it('nothing is marked: no command more than before', async () => {
    await boot({ inbox: [mail('One')] });
    const real = server.raw.getCommandHandler('UID SEARCH') as (...a: unknown[]) => void;
    let asked = 0;
    server.raw.setCommandHandler('UID SEARCH', ((...a: unknown[]) => {
      asked++;
      real(...a);
    }) as never);
    await act([idOf('INBOX', 'One')], { type: 'move', destFolderId: folder('Archive') });
    await sent();
    expect([on('Archive'), asked]).toEqual([['One'], 1]);
  });
});

describe('a server without MOVE: copy, then delete', () => {
  const plugins = DEFAULT_PLUGINS.filter((p) => p !== 'MOVE');

  it('the delete is refused for now: our mark goes, the one that another program just set stays', async () => {
    await boot({ inbox: [mail('One'), mail('Two')], plugins });
    // The copies are made, then the line drops. Another program marks one of the two. The next try is refused.
    const copy = server.raw.getCommandHandler('UID COPY') as (...a: unknown[]) => void;
    server.raw.setCommandHandler('UID COPY', ((conn: unknown, c: unknown, data: unknown, done: unknown) => {
      copy(conn, c, data, done);
      setMark('INBOX', 'Two');
      server.dropConnections();
    }) as never);
    let refused = 0;
    server.rejectNext(['UID EXPUNGE'], { code: 'UNAVAILABLE', times: 1e6, before: () => void refused++ });
    await act([idOf('INBOX', 'One'), idOf('INBOX', 'Two')], { type: 'move', destFolderId: folder('Archive') });
    await waitFor('refused twice', async () => {
      await h.engine.actions.flush(acc);
      return refused > 1;
    });
    // (The tries go on, and each one marks both for a moment: so this is one single look, between two tries.)
    const rest = await waitFor('our mark is gone', () => {
      const is = { there: on('INBOX'), marked: marked('INBOX'), waiting: count() };
      return is.marked.includes('One') ? null : is;
    });
    expect(rest).toEqual({ there: ['One', 'Two'], marked: ['Two'], waiting: 2 });
    server.allowCommands();
    await sent();
    expect([on('INBOX'), on('Archive'), marked('Archive')]).toEqual([[], ['One', 'Two'], []]);
  });
});
