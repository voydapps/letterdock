// Makes the files old-<version>.json.gz: the data of a user of an older version, written by the real code of that version.
// tests/integration/oldDatabase.test.ts opens them with the code of today. To make one again (or one of a newer version):
//   git archive <tag> src tests package.json tsconfig*.json vitest.config.ts | tar x -C <empty folder inside the repository>
//   copy this file to <folder>/tests/integration/make.test.ts
//   OLD_VERSION=0.8.0 OLD_OUT=<path>/old-0.8.0.json.gz npx vitest run --root <folder> tests/integration/make.test.ts
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import type { ApplyActionRes, ComposeDraft } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors } from '../fakes/engineHarness';
import { rawMessage, startFakeImap } from '../fakes/fakeImapServer';

const VERSION = process.env['OLD_VERSION']!;
const DAY = 86_400_000;
const START = Date.UTC(2026, 11, 20, 10, 0, 0);

it.skipIf(!VERSION)(`the data of a user of ${VERSION}`, { timeout: 60_000 }, async () => {
  const from = Date.now();
  const now = () => START + (Date.now() - from);
  let n = 0;
  const mail = (subject: string, sender = 'Bob <bob@x.example>') => {
    const date = new Date(START - 3 * DAY + ++n * 60_000);
    return { raw: rawMessage({ subject, messageId: `<${subject.replace(/ /g, '-')}@x>`, from: sender, date }), flags: [], internaldate: date };
  };
  const NEWS = 'News <news@shop.example>';
  const server = await startFakeImap({
    inbox: [mail('Pinned'), mail('Snoozed'), mail('Starred offline'), mail('Moved offline'), mail('Question'), mail('News 1', NEWS), mail('News 2', NEWS)],
    folders: { Projects: [mail('In Projects')], Trash: [mail('Old rubbish')] },
  });
  const dir = mkdtempSync(join(tmpdir(), 'ld-old-'));
  const secrets = new Map<string, string>();
  const h = await createHarness(server, { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets, now });
  const { ctx } = h.engine;
  const call = <T>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
  const acc = (await h.addAccount()).id;
  const folder = (path: string) => h.folderByPath(acc, path).id;
  const idOf = (path: string, subject: string) => h.folderMessages(folder(path)).find((m) => m.subject === subject)!.id;
  const act = (id: number, action: object) => call<ApplyActionRes>('messages.apply', { messageIds: [id], action, confirm: true });
  await waitFor('synced', () => {
    const f = ctx.folders.rowsForAccount(acc);
    return f.length >= 4 && f.every((x) => x.uidvalidity !== null && x.uidnext !== null);
  });
  await waitForInboxCursors(h, [acc]);

  await call('messages.get', { messageId: idOf('INBOX', 'Question') });
  await call('pin.set', { messageIds: [idOf('INBOX', 'Pinned')], pinned: true });
  await call('snooze.set', { messageIds: [idOf('INBOX', 'Snoozed')], until: START + 30 * DAY });
  // A rule did something with the newest mail, and that is gone since: the highest id is only in the list of what rules did.
  await call('rules.create', {
    name: 'Read it', enabled: true, accountId: acc, matchMode: 'all', conditions: [{ field: 'subject', value: 'Newest' }],
    actions: { markRead: true, flag: false, delete: false, stop: false }, trigger: 'inbox',
  });
  const uids = [1, 2, 3, 4].map((i) => server.deliver('INBOX', mail(`Newest ${i}`)));
  await h.engine.sessions.get(acc).syncFolderById(folder('INBOX'));
  await waitFor('the rule ran', () => JSON.stringify(ctx.db.prepare('SELECT undo_json FROM rule_activity').all()).split('fromFolderId').length > 4);
  await h.engine.actions.flush(acc);
  const newest = () => h.folderMessages(folder('INBOX')).filter((m) => m.subject.startsWith('Newest')).map((m) => m.id);
  const highest = Math.max(...newest());
  for (const uid of uids) await server.expunge('INBOX', uid);
  await h.engine.sessions.get(acc).syncFolderById(folder('INBOX'));
  await waitFor('gone here', () => newest().length === 0);

  // Offline: all of this waits.
  await call('system.networkChanged', { online: false });
  await waitFor('offline', () => h.engine.sessions.statuses()[0]?.state === 'offline');
  await act(idOf('INBOX', 'Starred offline'), { type: 'flag', flagged: true });
  await act(idOf('INBOX', 'Moved offline'), { type: 'move', destFolderId: folder('Projects') });
  await act(idOf('Trash', 'Old rubbish'), { type: 'deletePermanent' });
  if (VERSION !== '0.7.0') {
    const jobId = 'j1';
    await call('cleanup.run', { jobId, addresses: ['news@shop.example'], includeProtected: false, choice: { mode: 'trash' } });
    await waitFor('cleaned up', () => h.events.some((e) => e.type === 'job:progress' && e.jobId === jobId && e.finished));
  }
  const write = async (subject: string, over: object) => {
    const d = await call<ComposeDraft>('compose.prepare', { mode: 'reply', sourceMessageId: idOf('INBOX', 'Question') });
    const req = { draftId: d.draftId, accountId: acc, to: [{ address: 'bob@x.example' }], cc: [], bcc: [], subject, html: `<p>Text of ${subject}</p>`, attachmentTokens: [], ...over };
    await call('compose.saveDraft', req);
    return req;
  };
  await write('Unsent draft', {});
  const planned = await write('Planned mail', {});
  await call('scheduled.create', { draftId: planned.draftId, sendAt: START + 40 * DAY, draft: planned });

  const boxes = Object.fromEntries(
    ['INBOX', 'Projects', 'Trash'].map((p) => {
      const b = server.mailbox(p) as unknown as { UIDNEXT?: number; uidnext?: number; messages: { raw: unknown; flags: string[]; internaldate: unknown }[] };
      return [p, { uidnext: Number(b.uidnext ?? b.UIDNEXT), messages: b.messages.map((m) => ({ raw: String(m.raw), flags: [...m.flags], internaldate: String(m.internaldate) })) }];
    }),
  );
  expect((ctx.db.prepare('SELECT max(id) AS id FROM message').get() as { id: number }).id).toBeLessThan(highest);
  await h.cleanup();
  await server.close();

  // The paths of this PC do not belong into the repository.
  const db = new Database(join(dir, 'mail.db'));
  db.prepare("UPDATE scheduled_send SET raw_path = replace(raw_path, ?, '{DATA}')").run(dir);
  db.pragma('journal_mode = DELETE');
  db.exec('VACUUM');
  db.close();
  const files: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || /\.(log|db-wal|db-shm)$/.test(e.name)) continue;
    const path = join(e.parentPath, e.name);
    files[relative(dir, path).replaceAll('\\', '/')] = readFileSync(path).toString('base64');
  }
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(process.env['OLD_OUT']!, gzipSync(JSON.stringify({ version: VERSION, now: START + 60_000, account: acc, password: secrets.get(acc), highest, boxes, files }), { level: 9 }));
});
