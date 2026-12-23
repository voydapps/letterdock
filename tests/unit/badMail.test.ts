// One mail that the server cannot give out (it refuses the whole FETCH, or leaves the mail out of the answer)
// never stops a folder: not the first sync, not later ones, not the checks.
import { describe, expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { gapCheckDue, gapStep, newGapWork } from '../../src/engine/imap/gapCheck';
import { fetchedToHeader, wholeMails } from '../../src/engine/imap/parse';
import { setupSync, type FakeImap } from '../fakes/fakeImapClient';

/** Runs until it works; returns the number of tries. */
async function until(run: () => Promise<unknown>, max = 5): Promise<number> {
  for (let i = 1; ; i++) {
    try {
      await run();
      return i;
    } catch (e) {
      if (i >= max) throw e;
    }
  }
}
type Setup = ReturnType<typeof setupSync>;
const row = (s: Setup, id: number) => s.ctx.messages.row(id);

/** Two old pinned mails are here, as after a repair: the folder has no cursors. */
async function repaired(over: (f: FakeImap) => void = () => undefined): Promise<Setup & { pins: number[] }> {
  const s = setupSync();
  for (const u of [1, 2]) s.fake.add(u, 300);
  for (const u of [3, 4]) s.fake.add(u);
  const old = await s.fake.fetchAll('1:2', { envelope: true }, {});
  const { added } = s.ctx.messages.upsertHeaders(old.map((m) => fetchedToHeader('acc-1', s.folder().id, m as never)));
  s.db.prepare('UPDATE message SET pinned_at = 5').run();
  s.ctx.folders.saveSyncState(s.folder().id, { uidvalidity: 100 });
  over(s.fake);
  return { ...s, pins: added };
}
const pinned = (s: Setup) => s.db.prepare('SELECT subject FROM message WHERE pinned_at IS NOT NULL ORDER BY subject').pluck().all();

describe('one mail that the server cannot give out', () => {
  for (const how of ['silent', 'refuses'] as const) {
    it(`a pinned mail after a repair: it stays, and the Inbox gets its mail (${how})`, async () => {
      const s = await repaired((f) => f[how].add(1));
      expect(await until(s.run)).toBe(3);
      expect(s.uids()).toEqual([1, 2, 3, 4]);
      expect(pinned(s)).toEqual(['msg 1', 'msg 2']);
      expect(row(s, s.pins[0]!)).toMatchObject({ uid: 1 });
      s.fake.add(5);
      expect((await s.run()).newUnread).toHaveLength(1);
    });

    it(`the same in a folder with new numbers: found by its Message-ID (${how})`, async () => {
      const s = await repaired((f) => {
        f.uidValidity = 101n;
        f.msgs.forEach((m) => (m.uid += 10));
        f.top += 10;
        f[how].add(11);
      });
      s.fake.byMessageId = true;
      expect(await until(s.run)).toBe(3);
      expect(row(s, s.pins[0]!)).toMatchObject({ uid: 11, subject: 'msg 1' });
      expect(row(s, s.pins[1]!)).toMatchObject({ uid: 12, subject: 'msg 2' });
      expect(s.uids()).toEqual([11, 12, 13, 14]);
      expect(pinned(s)).toEqual(['msg 1', 'msg 2']);
    });

    it(`the first sync and later ones (${how})`, async () => {
      const s = setupSync();
      for (let u = 1; u <= 5; u++) s.fake.add(u);
      s.fake[how].add(3);
      await until(s.run);
      expect(s.uids()).toEqual([1, 2, 4, 5]);
      s.fake[how].add(7);
      for (const u of [6, 7, 8]) s.fake.add(u);
      await until(s.run);
      expect(s.uids()).toEqual([1, 2, 4, 5, 6, 8]);
      expect(await until(s.run)).toBe(1);
    });

    it(`the check for missing mail: the others come in, the bad one is left out (${how})`, async () => {
      const s = setupSync();
      for (let u = 1; u <= 60; u++) s.fake.add(u);
      await s.run();
      s.ctx.messages.deleteByUids(s.folder().id, Array.from({ length: 59 }, (_, i) => i + 1));
      s.fake[how].add(30);
      const check = async () => {
        const work = newGapWork();
        while ((await gapStep(s.ctx, s.fake as unknown as ImapFlow, s.folder().id, () => 90, work)) === 'more');
      };
      expect(await until(check)).toBeLessThanOrEqual(3);
      expect(s.uids()).toHaveLength(59);
      expect(gapCheckDue(s.ctx, s.folder(), 90)).toBe(false);
    });
  }

  it('a folder with new numbers whose server refuses to look for a mail: the pin goes to the mail when it comes in', async () => {
    const s = await repaired((f) => {
      f.uidValidity = 101n;
      f.msgs.forEach((m) => (m.uid += 10));
      f.top += 10;
      f.msgs[0]!.internalDate = f.msgs[3]!.internalDate;
    });
    s.fake.byMessageId = 'refused';
    expect(await until(s.run)).toBe(3);
    expect(pinned(s)).toEqual(['msg 1', 'msg 2']);
    expect(s.db.prepare("SELECT COUNT(*) FROM message WHERE subject = 'msg 1'").pluck().get()).toBe(1);
    expect(s.ctx.messages.idAt(s.folder().id, 11)).not.toBeNull();
  });

  it('a busy server does not make pinned rows of a folder with new numbers lose their place', async () => {
    const s = await repaired((f) => {
      f.uidValidity = 101n;
      f.msgs.forEach((m) => (m.uid += 10));
      f.top += 10;
    });
    s.fake.byMessageId = 'refused';
    s.fake.refusal = { serverResponseCode: 'UNAVAILABLE' };
    for (let i = 0; i < 5; i++) await expect(s.run()).rejects.toThrow('Command failed');
    expect(s.uids()).toEqual([1, 2]);
    s.fake.byMessageId = true;
    await s.run();
    expect(s.pins.map((id) => row(s, id)!.uid)).toEqual([11, 12]);
  });

  it('a server that refuses every single mail is out of order: the first sync waits', async () => {
    const s = setupSync();
    for (let u = 1; u <= 5; u++) {
      s.fake.add(u);
      s.fake.refuses.add(u);
    }
    for (let i = 0; i < 5; i++) await expect(s.run()).rejects.toThrow('Command failed');
    s.fake.refuses.clear();
    await s.run();
    expect(s.uids()).toEqual([1, 2, 3, 4, 5]);
  });

  it('a server that is only busy, or a connection that broke, does not count as a bad mail', async () => {
    const s = setupSync();
    for (let u = 1; u <= 5; u++) s.fake.add(u);
    const fetchAll = s.fake.fetchAll.bind(s.fake);
    for (const e of [{ code: 'ETHROTTLE' }, { responseStatus: 'NO', serverResponseCode: 'UNAVAILABLE' }]) {
      s.fake.fetchAll = async () => {
        throw Object.assign(new Error('busy'), e);
      };
      for (let i = 0; i < 5; i++) await expect(s.run()).rejects.toThrow('busy');
    }
    s.fake.fetchAll = fetchAll;
    await s.run();
    expect(s.uids()).toEqual([1, 2, 3, 4, 5]);
  });
});

it('two pinned mails that look the same: each keeps its own row and pin when the folder has new numbers', async () => {
  const s = await repaired((f) => {
    f.uidValidity = 101n;
    // The two are copies of one mail. The free one has the lower number.
    for (const m of f.msgs.slice(0, 2)) m.subject = 'twin';
    f.msgs[0]!.uid = 5;
    f.msgs[1]!.uid = 9;
    f.top = 9;
  });
  s.fake.sameId.add('twin');
  s.db.prepare("UPDATE message SET subject = 'twin', message_id = '<twin@x>', date_ms = (SELECT MIN(date_ms) FROM message)").run();
  s.db.prepare('UPDATE message SET uid = 9 WHERE uid = 2').run();
  s.fake.byMessageId = true;
  await s.run();
  expect(s.ctx.messages.idAt(s.folder().id, 5)).toBe(s.pins[0]);
  expect(s.ctx.messages.idAt(s.folder().id, 9)).toBe(s.pins[1]);
  expect(pinned(s)).toEqual(['twin', 'twin']);
});

describe('new flags in the middle of the answer to a FETCH', () => {
  it('are not a mail without a subject, and count when they came last', () => {
    const mail = (uid: number, flags: string[]) => ({ uid, flags: new Set(flags), envelope: { subject: `Mail ${uid}` }, size: 5 });
    const only = (uid: number, flags: string[]) => ({ uid, flags: new Set(flags) });
    expect(wholeMails([mail(1, []), mail(2, [])])).toEqual([mail(1, []), mail(2, [])]);
    // Behind its mail, in front of it, and for a mail that is not in the answer.
    expect(wholeMails([mail(1, []), only(1, ['\\Flagged']), only(2, ['\\Seen']), mail(2, []), only(3, [])])).toEqual([mail(1, ['\\Flagged']), mail(2, [])]);
  });
});
