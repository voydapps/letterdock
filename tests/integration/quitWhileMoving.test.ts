// Letterdock is closed in the middle of a big "Select all" delete, on a line so slow that the server does not
// answer in time: it closes soon, and what is left goes on at the next start.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SelectionSnapshot } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { DEFAULT_PLUGINS, rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer | null = null;
let h: Harness | null = null;
let dir = '';
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
  await rm(dir, { recursive: true, force: true });
});

const N = 300;
/** What main gives the engine (10 s, less the time to answer). */
const LIMIT = 8500;
const on = (path: string) => server!.mailbox(path).messages.map((m) => /Subject: (.*)\r?\n/.exec(String(m.raw))![1]!).sort();
const here = (accountId: string, role: string) =>
  (h!.engine.ctx.db
    .prepare('SELECT m.subject FROM message m JOIN folder f ON f.id = m.folder_id WHERE m.account_id = ? AND f.role = ? AND m.flag_deleted = 0')
    .pluck()
    .all(accountId, role) as string[]).sort();
const ALL = Array.from({ length: N }, (_, i) => `Mail ${i}`).sort();

describe('closing in the middle of a big delete', () => {
  it.each(['MOVE', 'no MOVE'])('does not wait for a server that does not answer, and nothing is lost (%s)', async (what) => {
    const at = new Date();
    server = await startFakeImap({
      inbox: ALL.map((subject, i) => ({ raw: rawMessage({ subject, messageId: `<m${i}@x>`, date: at }), flags: [] })),
      ...(what === 'MOVE' ? {} : { plugins: DEFAULT_PLUGINS.filter((p) => p !== 'MOVE') }),
    });
    dir = await mkdtemp(join(tmpdir(), 'letterdock-quit-'));
    // The pauses of the real app: they are what this is about.
    const o: HarnessOptions = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map(), actionPauseScale: 1 };
    h = await createHarness(server, o);
    const acc = await h.addAccount();
    await waitFor('synced', () => here(acc.id, 'inbox').length === N);
    await waitForInboxCursors(h, [acc.id]);

    const hold = server.holdCommands([what === 'MOVE' ? 'UID MOVE' : 'UID COPY']);
    const s = (await h.engine.handle('selection.create', { scope: { kind: 'unifiedInbox' }, unreadOnly: false, grouped: false })) as SelectionSnapshot;
    await h.engine.handle('selection.apply', { jobId: 'j', selectionId: s.selectionId, action: { type: 'delete' }, excludeIds: [] });
    await waitFor('the first move is on its way', () => hold.held() > 0);
    const t = performance.now();
    await h.engine.shutdown(LIMIT);
    const ms = performance.now() - t;
    expect(h.engine.ctx.db.open).toBe(false); // everything had ended: a clean close
    expect(ms).toBeLessThan(3500);

    // The server did the work after all: its answer never came here.
    hold.release();
    const old = h;
    h = await createHarness(server, o);
    expect(old.eventsOfType('action:failed')).toEqual([]);
    h.engine.start();
    await waitFor('the queue is empty', () => h!.engine.actions.count(acc.id) === 0);
    await h.engine.actions.drain();
    expect([...on('INBOX'), ...on('Trash')].sort()).toEqual(ALL);
    await waitFor('both agree', () => JSON.stringify([here(acc.id, 'inbox'), here(acc.id, 'trash')]) === JSON.stringify([on('INBOX'), on('Trash')]));
    expect(on('Trash').length).toBeGreaterThan(0);
    expect([...h.eventsOfType('action:failed'), ...h.eventsOfType('pending:dropped')]).toEqual([]);
  });
});
