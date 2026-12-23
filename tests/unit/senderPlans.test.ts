// With 50,000 messages nothing in the senders part may walk through the mail table. Every statement that these
// calls prepare is given to EXPLAIN QUERY PLAN.
import { afterEach, describe, expect, it } from 'vitest';
import { offlineMailbox, type OfflineMailbox } from '../fakes/offlineMailbox';

let box: OfflineMailbox | null = null;
afterEach(async () => {
  await box?.close();
  box = null;
});

/** Runs `fn` and returns "SCAN ..." steps over the big tables, with their statement. */
async function scans(fn: () => Promise<unknown>): Promise<string[]> {
  const db = box!.db;
  const prepare = db.prepare.bind(db);
  const seen = new Set<string>();
  db.prepare = ((sql: string) => {
    seen.add(sql);
    return prepare(sql);
  }) as typeof db.prepare;
  try {
    await fn();
  } finally {
    db.prepare = prepare as typeof db.prepare;
  }
  const out: string[] = [];
  for (const sql of seen) {
    if (!/^\s*(SELECT|WITH|UPDATE|DELETE)/i.test(sql)) continue;
    const named = [...sql.matchAll(/[@:]([a-zA-Z_]\w*)/g)].map((m) => m[1]!);
    const marks = sql.replace(/'[^']*'/g, '').split('?').length - 1;
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`);
    const args: unknown[] = named.length > 0 ? [Object.fromEntries(named.map((n) => [n, 0]))] : Array(marks).fill('[]');
    for (const p of plan.all(...args) as { detail: string }[]) {
      if (/^SCAN (m|message|d|x|r|sender_mail|cleanup_item|body|b)\b(?!.*VIRTUAL)/.test(p.detail)) out.push(`${p.detail}\n${sql}`);
    }
  }
  return out;
}

describe('query plans', () => {
  it('no walk through the mail table for lists, counts, clean-ups, choices, offers and undo', async () => {
    box = offlineMailbox();
    box.addAccount('a');
    box.addAccount('g', { gmail: true });
    const address = 'news@shop.example';
    const from = { name: 'News', address };
    for (let i = 0; i < 40; i++) box.add(i % 2 ? 'a' : 'g', i % 3 ? 'INBOX' : 'Projects', { messageId: i % 9 ? `<n${i}@x>` : null, from, hasList: true, dateMs: Date.now() - i, internalMs: Date.now() - i });
    const found = await scans(async () => {
      const b = box!;
      await b.call('senders.list', { period: '90', sort: 'mail', chip: 'all' });
      await b.call('messages.list', { scope: { kind: 'sender', address }, cursor: null, limit: 50 });
      await b.call('cleanup.preview', { addresses: [address] });
      await b.call('senders.unsubscribeInfo', { addresses: [address] });
      await b.call('senderChoice.set', { addresses: [address], choice: { mode: 'newest' } });
      await b.engine.senders.choices.passAll();
      const log = await b.call<{ items: { id: number }[] }>('cleanupLog.list', {});
      await b.call('cleanupLog.items', { id: log.items[0]!.id });
      await b.call('cleanupLog.undo', { id: log.items[0]!.id });
      const end = await b.job('cleanup.run', { addresses: [address], includeProtected: false, asOf: Date.now() + 1000 });
      expect(end.done).toBeGreaterThan(30);
      await b.call('messages.undo', { undoToken: end.undoToken });
      const one = b.add('a', 'INBOX', { messageId: '<z@x>', from });
      const del = await b.call<{ undoToken: string }>('messages.apply', { messageIds: [one], action: { type: 'delete' } });
      await b.call('messages.undo', { undoToken: del.undoToken });
      b.engine.senders.refused([{ accountId: 'a', key: 'x', logId: 1 }]);
      b.engine.senders.log.prune();
    });
    // One pass over the numbers of all senders, in a small index that has everything.
    const allowed = found.filter((f) => /^SCAN sender_mail USING COVERING INDEX idx_sender_mail/.test(f));
    expect(allowed).toHaveLength(1);
    // (idx_msg_returned holds only mail that came back from snooze.)
    expect(found.filter((f) => !allowed.includes(f) && !f.includes('INDEX idx_msg_returned'))).toEqual([]);
  });
});
