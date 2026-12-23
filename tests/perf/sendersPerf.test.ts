// One measured run of the 0.8 clean-up work on 50,000 messages and 20 accounts (DESIGN-SPEC 0.8 C9 budgets).
// Opt-in: npm run perf:senders   (one process, under a minute; PERF_ROWS=5000 for a quick look)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { openDatabase } from '../../src/engine/db/connection';
import type { SelectionSnapshot, SendersListRes } from '../../src/shared/ipc';
import { header } from '../helpers';
import { offlineMailbox } from '../fakes/offlineMailbox';

const N = Number(process.env['PERF_ROWS'] ?? 50_000);
const ACCOUNTS = 20;

it.skipIf(!process.env['PERF_SENDERS'])('senders and select all on a big mailbox', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'letterdock-senders-perf-'));
  const box = offlineMailbox({ db: openDatabase(join(dir, 'mail.db')) });
  const lines: string[] = [];
  const time = async <T>(name: string, fn: () => T | Promise<T>): Promise<T> => {
    const loop = monitorEventLoopDelay({ resolution: 5 });
    loop.enable();
    const t = performance.now();
    const r = await fn();
    const ms = performance.now() - t;
    await new Promise((res) => setTimeout(res, 10));
    loop.disable();
    lines.push(`${name}: ${ms.toFixed(1)} ms (longest block ${(loop.max / 1e6).toFixed(0)} ms)`);
    return r;
  };
  try {
    const { ctx } = box.engine;
    for (let a = 0; a < ACCOUNTS; a++) box.addAccount(`a${a}`, { gmail: a < 5 });
    const inbox = Array.from({ length: ACCOUNTS }, (_, a) => box.folder(`a${a}`, 'INBOX'));
    const archive = Array.from({ length: ACCOUNTS }, (_, a) => box.folder(`a${a}`, a < 5 ? 'All Mail' : 'Archive'));
    const now = Date.now();
    await time('seed', async () => {
      for (let i = 0; i < N; i += 2000) {
        ctx.messages.upsertHeaders(
          Array.from({ length: Math.min(2000, N - i) }, (_, k) => {
            const n = i + k;
            const a = n % ACCOUNTS;
            const s = Math.floor((((n * 7919) % 100_003) / 100_003) ** 3 * 4000); // a few senders have most of the mail
            const at = now - ((n * 1009) % 300) * 86_400_000 - n;
            return header({
              accountId: `a${a}`, folderId: n % 4 === 0 ? archive[a]! : inbox[a]!, uid: n + 1, messageId: `<p${n}@x>`, subject: `Issue ${n}`,
              from: { name: `Sender ${s}`, address: `s${s}@shop.example` }, dateMs: at, internalMs: at,
              flags: { seen: n % 3 === 0, flagged: n % 50 === 0, answered: false, draft: false, deleted: false, keywords: [] },
            });
          }),
        );
      }
    });
    box.db.exec("DELETE FROM sender_mail; DELETE FROM kv WHERE k = 'sender_fill_id_v1'");
    let steps = 0;
    let longest = 0;
    await time('first count, work only', () => {
      for (let more = true; more; steps++) {
        const t = performance.now();
        more = box.engine.senders.mail.fillStep();
        longest = Math.max(longest, performance.now() - t);
      }
    });
    lines.push(`first count: ${steps} steps, longest ${longest.toFixed(0)} ms, with pauses about ${((steps * 25) / 1000).toFixed(1)} s more`);
    const list = (o: object = {}) => box.call<SendersListRes>('senders.list', { period: 'all', sort: 'mail', chip: 'all', ...o });
    const first = await time('senders.list, first page of 200', () => list());
    await time('senders.list, second page', () => list({ cursor: first.nextCursor }));
    await time('senders.list, by name with a search', () => list({ sort: 'name', query: 'sender 1' }));
    await time('senders.list, 90 days', () => list({ period: '90' }));
    lines.push(`senders: ${first.total}, biggest ${first.items[0]!.mail}`);
    await time('cleanup.preview, biggest sender', () => box.call('cleanup.preview', { addresses: [first.items[0]!.address] }));
    await time('cleanup.preview, 200 senders', () => box.call('cleanup.preview', { addresses: first.items.map((i) => i.address) }));

    const many = [...first.items.map((i) => i.address)];
    for (let c = first.nextCursor; c && many.length < 3000; ) {
      const p = await list({ cursor: c });
      many.push(...p.items.map((i) => i.address));
      c = p.nextCursor;
    }
    await time(`cleanup.preview, ${many.length} senders`, () => box.call('cleanup.preview', { addresses: many }));
    // An account without mail: the job only counts.
    box.addAccount('empty');
    await time(`cleanup.run, counting for ${many.length} senders`, () => box.job('cleanup.run', { addresses: many, includeProtected: true, accountIds: ['empty'] }));

    await box.call('senderChoice.set', { addresses: first.items.slice(0, 100).map((i) => i.address), choice: { mode: 'trash' } });
    const folder = ctx.folders.rowByRole('a7', 'inbox')!;
    await box.engine.senders.afterSync(folder, { added: [] });
    const at = Date.now() + 1000;
    const fresh = box.add('a7', 'INBOX', { messageId: '<fresh@x>', from: { address: first.items[0]!.address }, internalMs: at, dateMs: at });
    box.db.prepare("UPDATE sender_mail SET added_ms = ? WHERE mid LIKE '<fresh@x>%'").run(at);
    await time('choices on one new mail (100 choices)', () => box.engine.senders.afterSync(folder, { added: [fresh] }));
    expect(ctx.messages.row(fresh)!.folder_id).toBe(ctx.folders.rowByRole('a7', 'trash')!.id);
    await time('hourly pass (100 choices, 20 accounts)', () => box.engine.senders.choices.passAll());

    const snap = await time('selection.create, all inboxes', () => box.call<SelectionSnapshot>('selection.create', { scope: { kind: 'unifiedInbox' }, unreadOnly: false, grouped: false }));
    await time('selection.create, conversations', () => box.call('selection.create', { scope: { kind: 'unifiedInbox' }, unreadOnly: false, grouped: true }));
    const end = await time(`delete ${snap.messages}, offline`, () => box.job('selection.apply', { selectionId: snap.selectionId, action: { type: 'delete' }, excludeIds: [] }));
    expect(end).toMatchObject({ done: snap.messages, failed: 0 });
    const back = await time(`undo ${snap.messages}`, () => box.call<{ restored: number[] }>('messages.undo', { undoToken: end.undoToken }));
    expect(back.restored).toHaveLength(snap.messages);
    const clean = await time(`cleanup.run, ${many.length} senders, offline`, () => box.job('cleanup.run', { addresses: many, includeProtected: true }));
    lines.push(`clean-up: ${clean.done} moved`);
    await time(`undo from the History`, () => box.call('cleanupLog.undo', { id: clean.logId }));
  } finally {
    await box.close();
    rmSync(dir, { recursive: true, force: true });
    console.log(lines.join('\n'));
  }
});
