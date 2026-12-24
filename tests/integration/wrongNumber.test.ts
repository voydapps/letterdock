// A row here has the number (UID) of another mail on the server. That must not happen, but when it does, the wrong mail
// must not be deleted for good or shown, and the folder must be right again afterwards.
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApplyActionRes, MessageBody } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer | null = null;
let h: Harness | null = null;
let acc = '';
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
});

const DAY = 86_400_000;
let clock = Date.now() - 3_600_000;
const mail = (subject: string, o: { id?: string | null; days?: number; text?: string } = {}) => {
  const date = new Date((clock += 1000) - (o.days ?? 0) * DAY);
  const raw = rawMessage({ subject, messageId: o.id ?? `<${subject}@x>`, from: `${subject} <${subject.toLowerCase()}@x.example>`, date, text: o.text ?? `This is the text of ${subject}.` });
  return { raw: o.id === null ? raw.replace(/^Message-ID:.*\r\n/im, '') : raw, internaldate: date };
};
const subjectOf = (raw: unknown) => /Subject: (.*)\r?\n/.exec(String(raw))![1]!;
const box = (path: string) => server!.mailbox(path).messages;
const on = (path: string) => box(path).map((m) => subjectOf(m.raw)).sort();
const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;
const folder = (path: string) => h!.folderByPath(acc, path).id;
const rows = (path: string) => h!.folderMessages(folder(path));
const here = (path: string) => rows(path).map((m) => m.subject).sort();
const idOf = (path: string, subject: string) => rows(path).find((m) => m.subject === subject)!.id;
const db = () => h!.engine.ctx.db;
const act = (ids: number[], action: object) => call<ApplyActionRes>('messages.apply', { messageIds: ids, action, confirm: true });
const sync = (path: string) => h!.engine.sessions.get(acc).syncFolderById(folder(path));
const forGood = (path: string, subject: string) => act([idOf(path, subject)], { type: 'deletePermanent' });
const open = (id: number) => call<MessageBody>('messages.get', { messageId: id });
const sent = () =>
  waitFor('queue empty', async () => {
    await h!.engine.actions.flush(acc);
    return h!.engine.actions.count(acc) === 0;
  });
const goes = async (onLine: boolean) => {
  await call('system.networkChanged', { online: onLine });
  await waitFor('the state', () => (h!.engine.sessions.statuses()[0]?.state === 'offline') !== onLine);
};

async function boot(o: FakeImapOptions, account = {}): Promise<void> {
  server = await startFakeImap(o);
  h = await createHarness(server);
  acc = (await h.addAccount(account)).id;
  await waitFor('all folders synced', () => {
    const f = h!.engine.ctx.folders.rowsForAccount(acc).filter((x) => x.selectable === 1 && x.role !== 'all' && x.role !== 'flagged');
    return f.length >= 4 && f.every((x) => x.uidvalidity !== null);
  });
  await waitForInboxCursors(h, [acc]);
}
/** The row of `a` gets the number of `b`, and `b` has no row. */
function mixUp(path: string, a: string, b: string): number {
  const id = idOf(path, a);
  const uid = box(path).find((m) => subjectOf(m.raw) === b)!.uid;
  h!.engine.ctx.messages.deleteById(idOf(path, b));
  db().prepare('UPDATE message SET uid = ? WHERE id = ?').run(uid, id);
  return id;
}
/** Every mail of the folder is shown, and each row has its own number. */
async function isRight(path: string): Promise<void> {
  const truth = () => box(path).map((m) => [m.uid, subjectOf(m.raw)]);
  const shown = () => rows(path).map((m) => [h!.engine.ctx.messages.row(m.id)!.uid, m.subject]).sort((x, y) => Number(x[0]) - Number(y[0]));
  await waitFor('this PC and the server show the same', () => JSON.stringify(shown()) === JSON.stringify(truth())).catch(() => expect(shown()).toEqual(truth()));
}

describe('delete for good', () => {
  it.each([0, 400])('deletes the mail that is shown, and the other one is shown again (it is %i days old)', async (days) => {
    await boot({ folders: { Projects: [mail('Two', { days }), mail('One'), mail('Three')] } });
    if (days > 0) {
      await waitFor('older mail', async () => {
        await call('sync.loadOlder', { scope: { kind: 'folder', folderId: folder('Projects') } });
        return here('Projects').length === 3;
      });
    }
    mixUp('Projects', 'One', 'Two');
    await forGood('Projects', 'One');
    await sent();
    expect(on('Projects')).toEqual(['Three', 'Two']);
    await isRight('Projects');
    expect(h!.eventsOfType('notify:newMail')).toEqual([]);
  });

  it('the mail is not on the server any more: nothing is deleted there', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    mixUp('Projects', 'One', 'Two');
    await server!.withClient(async (c) => {
      await c.mailboxOpen('Projects');
      await c.messageDelete('1', { uid: true });
    });
    await forGood('Projects', 'One');
    await sent();
    expect(on('Projects')).toEqual(['Two']);
    await isRight('Projects');
  });

  it('from Trash, some of them ticked', async () => {
    await boot({ folders: { Trash: [mail('One'), mail('Two'), mail('Three'), mail('Four')] } });
    mixUp('Trash', 'One', 'Two');
    await act([idOf('Trash', 'One'), idOf('Trash', 'Three')], { type: 'delete' });
    await sent();
    expect(on('Trash')).toEqual(['Four', 'Two']);
    await isRight('Trash');
  });

  it('there is no Trash folder', async () => {
    await boot({ inbox: [mail('One'), mail('Two')], folders: { Projects: [] } });
    db().prepare("UPDATE folder SET role = NULL WHERE role = 'trash'").run();
    mixUp('INBOX', 'One', 'Two');
    await forGood('INBOX', 'One');
    await sent();
    expect(on('INBOX')).toEqual(['Two']);
    await isRight('INBOX');
  });

  it('two mails look the same in everything: none is deleted, both are shown, and the user is told', async () => {
    const twin = mail('One');
    await boot({ folders: { Projects: [twin, mail('Two'), twin] } });
    db().prepare('DELETE FROM message WHERE id = ?').run(idOf('Projects', 'One'));
    mixUp('Projects', 'One', 'Two');
    await forGood('Projects', 'One');
    await sent();
    expect(on('Projects')).toEqual(['One', 'One', 'Two']);
    expect(h!.eventsOfType('action:failed')).toHaveLength(1);
    await waitFor('shown again', () => here('Projects').includes('One') && here('Projects').includes('Two'));
  });

  it('Gmail: the other mail goes to Trash at most, and is shown there', async () => {
    await boot({ inbox: [mail('Stay')], folders: { Projects: [mail('One'), mail('Two')] }, gmailLayout: true }, { email: 'me@gmail.com' });
    const trash = h!.engine.ctx.folders.rowByRole(acc, 'trash')!.path;
    mixUp('Projects', 'One', 'Two');
    await forGood('Projects', 'One');
    await sent();
    expect([...on('Projects'), ...on(trash)].sort()).toEqual(['One', 'Two']);
    await isRight(trash);
  });

  it.each([
    ['the server counts the size anew', "size = size + 7"],
    ['an older version did not store the size', 'size = NULL'],
  ])('%s: the right mail is deleted as before', async (_, set) => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    db().prepare(`UPDATE message SET ${set}`).run();
    await forGood('Projects', 'One');
    await sent();
    expect(on('Projects')).toEqual(['Two']);
    expect(h!.eventsOfType('action:failed')).toEqual([]);
  });

  it('without a Message-ID the right mail is deleted, and another one is not', async () => {
    await boot({ folders: { Projects: [mail('One', { id: null }), mail('Two', { id: null }), mail('Three', { id: null })] } });
    db().prepare("UPDATE message SET size = size + 7 WHERE subject = 'Three'").run();
    await forGood('Projects', 'Three');
    await sent();
    expect(on('Projects')).toEqual(['One', 'Two']);
    mixUp('Projects', 'One', 'Two');
    await forGood('Projects', 'One');
    await sent();
    expect(on('Projects')).toEqual(['Two']);
    await isRight('Projects');
  });
});

describe('Empty Trash', () => {
  it('a mail that stays has the number of another one: nothing is deleted, and the folder is right again', async () => {
    await boot({ folders: { Trash: [mail('Back'), mail('Gone')] } });
    await goes(false);
    mixUp('Trash', 'Back', 'Gone');
    await act([idOf('Trash', 'Back')], { type: 'move', destFolderId: folder('INBOX') });
    server!.rejectCommands(['UID MOVE']);
    await call('folders.empty', { folderId: folder('Trash') });
    await goes(true);
    await sent();
    expect(on('Trash')).toEqual(['Back', 'Gone']);
    await isRight('Trash');
    await call('folders.empty', { folderId: folder('Trash') });
    expect(on('Trash')).toEqual([]);
  });

  it('only what was hidden may go, and one of these has the number of another mail', async () => {
    await boot({ folders: { Trash: [mail('One'), mail('Two')] } });
    await goes(false);
    mixUp('Trash', 'One', 'Two');
    await call('folders.empty', { folderId: folder('Trash') });
    const op = h!.engine.actions.queue.folderOps(acc)[0]!;
    if (op.kind === 'folderEmpty') op.p.next = null;
    await goes(true);
    await sent();
    expect(on('Trash')).toEqual(['One', 'Two']);
    await isRight('Trash');
  });
});

describe('opening a mail', () => {
  it('shows the text of this mail, and the folder is right again', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    const id = mixUp('Projects', 'One', 'Two');
    expect((await open(id)).text).toContain('text of One');
    await isRight('Projects');
    expect(idOf('Projects', 'One')).toBe(id);
    expect((await open(idOf('Projects', 'Two'))).text).toContain('text of Two');
    expect(h!.eventsOfType('notify:newMail')).toEqual([]);
  });

  it('without a Message-ID too', async () => {
    await boot({ folders: { Projects: [mail('One', { id: null }), mail('Two', { id: null })] } });
    const id = mixUp('Projects', 'One', 'Two');
    expect((await open(id)).text).toContain('text of One');
    await isRight('Projects');
  });

  it('without a Message-ID, from the same sender and of the same size', async () => {
    const alike = (subject: string) => {
      const m = mail(subject, { id: null, text: `${subject} text` });
      return { ...m, raw: m.raw.replace(/^From:.*$/m, 'From: Shop <shop@x.example>') };
    };
    await boot({ folders: { Projects: [alike('One'), alike('Two')] } });
    const id = mixUp('Projects', 'One', 'Two');
    expect((await open(id)).text).toContain('One text');
    await isRight('Projects');
  });

  it('it is not on the server any more: the other mail is not shown under its name', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    const id = mixUp('Projects', 'One', 'Two');
    await server!.withClient(async (c) => {
      await c.mailboxOpen('Projects');
      await c.messageDelete('1', { uid: true });
    });
    await expect(open(id)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
    await isRight('Projects');
  });

  it('Save as .eml and "show source" take the right mail', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    const id = mixUp('Projects', 'One', 'Two');
    expect((await call<{ source: string }>('messages.rawSource', { messageId: id })).source).toContain('Subject: One');
  });

  it('the server writes the Message-ID in another way than the mail: it opens, without a check of the folder', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    const m = box('Projects')[0]!;
    const told = (createRequire(import.meta.url)('hoodiecrow-imap/lib/mimeparser') as { getMessageData(m: unknown): { raw: string } }).getMessageData(m);
    told.raw = told.raw.replace('<One@x>', '<Uno@y>'); // (only the text, not what the server tells about the mail)
    expect((await open(idOf('Projects', 'One'))).text).toContain('text of One');
    expect(db().prepare("SELECT 1 FROM kv WHERE k LIKE 'wrong_row:%'").get()).toBeUndefined();
    await sync('Projects');
    expect(here('Projects')).toEqual(['One', 'Two']);
  });
});

describe('the server marks a mail as deleted and does not take it away', () => {
  const marked = (path: string) => box(path).filter((m) => [...m.flags].includes('\\Deleted')).map((m) => subjectOf(m.raw));

  it('delete for good: the mail is shown again, here and in other programs', async () => {
    await boot({ folders: { Projects: [mail('One'), mail('Two')] } });
    server!.rejectCommands(['EXPUNGE', 'UID EXPUNGE']);
    await forGood('Projects', 'One');
    await sent();
    expect([on('Projects'), marked('Projects')]).toEqual([['One', 'Two'], []]);
    await sync('Projects');
    expect(here('Projects')).toEqual(['One', 'Two']);
  });

  it('Empty Trash: the same, but a mail that another program had marked before keeps its mark', async () => {
    await boot({ folders: { Trash: [mail('One'), mail('Two'), { ...mail('Marked'), flags: ['\\Deleted'] }] } });
    server!.rejectCommands(['EXPUNGE', 'UID EXPUNGE']);
    await expect(call('folders.empty', { folderId: folder('Trash') })).rejects.toMatchObject({ appError: { code: 'SERVER_REJECTED' } });
    await sent();
    expect([on('Trash'), marked('Trash')]).toEqual([['Marked', 'One', 'Two'], ['Marked']]);
    await sync('Trash');
    expect(here('Trash')).toEqual(['One', 'Two']);
  });
});
