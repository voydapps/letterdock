// Mail that arrives, changes or goes at any moment of a sync, also several at once: when it is quiet again and
// the folder was synced, this PC has exactly what the server has. The order comes from a seed, so a failure can
// be repeated: it names the seed.
import { describe, expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { gapStep, newGapWork } from '../../src/engine/imap/gapCheck';
import { setupSync, type FakeImap } from '../fakes/fakeImapClient';

/** A small random number generator (mulberry32). */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FLAGS = [[], ['\\Seen'], ['\\Flagged'], ['\\Seen', '\\Answered']];
const COMMANDS = ['open', 'search', 'fetch', 'fetch-flags', 'fetch-changedsince'];

/** Something happens on the server, or nothing. */
function event(fake: FakeImap, r: () => number): void {
  const what = r();
  const one = () => fake.msgs[Math.floor(r() * fake.msgs.length)]?.uid;
  if (what < 0.35) for (let n = 1 + Math.floor(r() * (r() < 0.3 ? 5 : 1)); n > 0; n--) fake.add(fake.top + 1, 1, FLAGS[Math.floor(r() * 4)]);
  else if (what < 0.5) {
    const uid = one();
    if (uid !== undefined) fake.setFlags(uid, FLAGS[Math.floor(r() * 4)]!);
  } else if (what < 0.65) {
    const uid = one();
    // Some servers do not count a deletion as a change (RFC 7162).
    if (uid !== undefined) fake.expunge(uid, r() < 0.5);
  }
}

const flagsOf = (f: Iterable<string>) => [...f].sort().join(' ');

async function play(seed: number, condstore: boolean): Promise<void> {
  const r = random(seed);
  const s = setupSync();
  s.fake.condstore = condstore;
  for (let u = 1; u <= Math.floor(r() * 6); u++) s.fake.add(u);
  let on = true;
  for (const c of COMMANDS) {
    s.fake.before[c] = () => on && event(s.fake, r);
    s.fake.after[c] = () => on && event(s.fake, r);
  }
  for (let i = 0; i < 5; i++) {
    await s.run();
    event(s.fake, r);
    if (r() < 0.4) {
      const work = newGapWork();
      const step = () => gapStep(s.ctx, s.fake as unknown as ImapFlow, s.folder().id, () => 90, work);
      while ((await step()) === 'more');
      expect(work.found, `seed ${seed}: a sync left mail out`).toBe(0);
    }
  }
  on = false;
  await s.run();
  const local = s.ctx.messages.flagRows(s.folder().id).map((m) => {
    const f = [m.seen && '\\Seen', m.flagged && '\\Flagged', m.answered && '\\Answered'].filter((x) => x !== false);
    return `${m.uid} ${flagsOf(f)}`;
  });
  const server = [...s.fake.msgs].sort((a, b) => a.uid - b.uid).map((m) => `${m.uid} ${flagsOf(m.flags)}`);
  expect(local, `seed ${seed}, CONDSTORE ${condstore}`).toEqual(server);
  expect(s.folder().total_count, `seed ${seed}`).toBe(server.length);
  s.ctx.hub.flush(); // (its timer would read the closed database)
  s.db.close();
}

describe('mail arrives, changes and goes at any moment of a sync', () => {
  for (const condstore of [true, false]) {
    it(`this PC has what the server has (${condstore ? 'with' : 'without'} CONDSTORE)`, async () => {
      for (let seed = 1; seed <= 150; seed++) await play(seed, condstore);
    });
  }
});
