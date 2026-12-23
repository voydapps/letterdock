// The History, the choices and what they must leave alone survive a repaired database and a restored backup.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupNow } from '../../src/engine/db/backup';
import { openMailDatabase, type OpenMailOptions } from '../../src/engine/db/open';
import { nullLogger } from '../../src/engine/logger';
import type { CleanupLogRes, SendersListRes } from '../../src/shared/ipc';
import { offlineMailbox, type OfflineMailbox } from '../fakes/offlineMailbox';

const DAY = 86_400_000;
const NEWS = 'news@shop.example';
let t = new Date(2026, 11, 23, 12, 0).getTime();
let box: OfflineMailbox | null = null;
let dir = '';
afterEach(async () => {
  await box?.close();
  box = null;
  rmSync(dir, { recursive: true, force: true });
});
const open = (o: Partial<OpenMailOptions> = {}) => {
  const { db } = openMailDatabase({ dataDir: dir, log: nullLogger(), now: () => t, ...o });
  return (box = offlineMailbox({ now: () => t, db }));
};
const OLD = t - DAY;
const mail = (n: string) => ({ messageId: `<${n}@x>`, subject: n, from: { name: 'News', address: NEWS }, dateMs: OLD, internalMs: OLD });
const inFolder = (path: string) =>
  box!.db.prepare('SELECT subject FROM message WHERE folder_id = ? ORDER BY subject').pluck().all(box!.folder('a', path)) as string[];

describe.each(['the damaged file', 'the backup'] as const)('after a repair from %s', (from) => {
  it('nothing is moved twice, and the History can still be undone', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ld-senders-fix-'));
    let b = open();
    b.addAccount('a');
    await b.engine.senders.afterSync(b.engine.ctx.folders.rowByRole('a', 'inbox')!, { added: [] });
    b.add('a', 'INBOX', mail('filed'));
    b.add('a', 'Projects', mail('project'));
    const end = await b.job('cleanup.run', { addresses: [NEWS], includeProtected: false, choice: { mode: 'trash' } });
    expect(end).toMatchObject({ done: 2, choicesSaved: 1 });
    t += 60_000;
    const later = { internalMs: t, dateMs: t };
    const back = b.add('a', 'INBOX', { ...mail('brought back'), ...later });
    b.add('a', 'INBOX', { ...mail('taken'), ...later });
    await b.engine.senders.choices.passAll();
    await b.call('messages.apply', { messageIds: [back], action: { type: 'move', destFolderId: b.folder('a', 'INBOX') } });
    expect(inFolder('INBOX')).toEqual(['brought back']);
    backupNow(b.db, { dataDir: dir, now: t });
    await b.close();
    if (from === 'the backup') for (const s of ['', '-wal', '-shm']) rmSync(join(dir, `mail.db${s}`), { force: true });

    b = open({ recovery: 'repair' });
    expect(await b.call('senderChoice.list')).toMatchObject([{ address: NEWS, mode: 'trash', moved: 2 }]);
    expect((await b.call<SendersListRes>('senders.list', { period: '90', sort: 'mail', chip: 'all' })).items).toMatchObject([{ mail: 4 }]);
    expect((await b.call<CleanupLogRes>('cleanupLog.list', {})).items.map((i) => [i.kind, i.count, i.undone])).toEqual([['auto', 2, false], ['clean', 2, false]]);
    // The mail is downloaded again: other row numbers, the same mail.
    b.db.exec('DELETE FROM message; DELETE FROM pending_op');
    await b.close();
    b = open();
    b.add('a', 'Trash', { ...mail('taken'), ...later });
    for (const s of ['project', 'filed']) b.add('a', 'Trash', mail(s));
    b.add('a', 'INBOX', { ...mail('brought back'), ...later });
    await b.engine.senders.choices.passAll();
    expect(inFolder('INBOX')).toEqual(['brought back']);
    expect(await b.call('cleanupLog.undo', { id: end.logId })).toEqual({ asked: 2, restored: 2, gone: 0, later: 0, unsure: 0 });
    expect([inFolder('INBOX'), inFolder('Projects'), inFolder('Trash')]).toEqual([['brought back', 'filed'], ['project'], ['taken']]);
    await b.engine.senders.choices.passAll();
    expect(inFolder('INBOX')).toEqual(['brought back', 'filed']);
  });
});
