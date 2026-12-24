// "Load older" page by page in a big folder: the numbers of all its mails are asked for once, not for every page.
// But as soon as the folder changed on the server, they are asked for again.
import { afterEach, expect, it } from 'vitest';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

const DAY = 86_400_000;
let server: FakeImapServer;
let h: Harness;
afterEach(async () => {
  await h.cleanup();
  await server.close();
});

const mail = (subject: string, days: number) => {
  const date = new Date(Date.now() - days * DAY);
  return { raw: rawMessage({ subject, messageId: `<${subject}@fake.test>`, date }), internaldate: date };
};

/** 650 old mails and a new one: four pages of "load older". */
async function boot() {
  server = await startFakeImap({ inbox: [...Array.from({ length: 650 }, (_, i) => mail(`old${i + 1}`, 400)), mail('new', 1)] });
  h = await createHarness(server, { prefetchGapMs: 0, gapCheckDelayMs: 3_600_000 });
  const acc = (await h.addAccount({ syncDays: 30 })).id;
  await waitFor('synced', () => {
    const all = h.engine.ctx.folders.rowsForAccount(acc).filter((f) => f.selectable === 1);
    return all.length > 1 && all.every((f) => f.uidnext !== null) && h.engine.sessions.get(acc).getStatus().state === 'online';
  }, 20_000);
  const inbox = h.folderByRole(acc, 'inbox').id;
  const n = { lists: 0, opened: 0 };
  server.raw.commandChecks.push((_c, p) => {
    const words = ((p as { attributes?: { value?: unknown }[] }).attributes ?? []).map((a) => String(a.value));
    if (p.command === 'UID SEARCH' && words.some((w) => /^1:\d+$/.test(w))) n.lists++;
    if (p.command === 'EXAMINE') n.opened++;
    return undefined;
  });
  return {
    n,
    page: () => h.engine.handle('sync.loadOlder', { folderId: inbox }) as Promise<{ fetched: number; reachedStart: boolean }>,
    here: () => h.engine.ctx.db.prepare('SELECT subject FROM message WHERE folder_id = ?').pluck().all(inbox) as string[],
    onServer: () => server.mailbox('INBOX').messages.map((m) => /^Subject: (.*)$/m.exec(String(m.raw))![1]!.trim()),
  };
}

it('a folder that stays the same: its numbers are asked for once, and every mail comes', async () => {
  const b = await boot();
  const pages = [await b.page(), await b.page(), await b.page(), await b.page()];
  expect(pages.map((p) => p.fetched)).toEqual([200, 200, 200, 50]);
  expect(pages.map((p) => p.reachedStart)).toEqual([false, false, false, true]);
  expect(b.n.lists).toBe(1);
  expect(b.n.opened).toBeGreaterThanOrEqual(4); // (each page looks whether the folder is still the same)
  expect(b.here().sort()).toEqual(b.onServer().sort());
});

const CHANGES: Record<string, () => Promise<unknown> | unknown> = {
  'a mail is copied into it': () => server.deliver('INBOX', mail('copied', 500)),
  'a mail is deleted': () => server.expunge('INBOX', 5),
  'one is deleted and one comes, so there are as many as before': async () => {
    await server.expunge('INBOX', 5);
    server.deliver('INBOX', mail('copied', 500));
  },
};
for (const [name, change] of Object.entries(CHANGES)) {
  it(`${name} between two pages: its numbers are asked for again, and the rest is right`, async () => {
    const b = await boot();
    await b.page();
    await change();
    const before = b.n.lists;
    await b.page();
    expect(b.n.lists).toBe(before + 1);
    for (let i = 0; i < 5 && !(await b.page()).reachedStart; i++);
    await waitFor('the same as on the server', () => JSON.stringify(b.here().sort()) === JSON.stringify(b.onServer().sort()));
  });
}

it('while a change waits it does not say that this was all: the rest comes later', async () => {
  const b = await boot();
  server.deliver('INBOX', mail('copied', 500)); // an old mail with a new number
  const inbox = h.engine.ctx.folders.rowsForAccount(h.engine.sessions.statuses()[0]!.accountId).find((f) => f.role === 'inbox')!.id;
  await h.engine.sessions.get(h.engine.sessions.statuses()[0]!.accountId).syncFolderById(inbox);
  h.engine.ctx.db.prepare("DELETE FROM message WHERE subject = 'copied'").run(); // (left out, as by a first sync)
  const ops = h.engine.ctx.pendingOps!;
  const real = ops.count.bind(ops);
  ops.count = () => 1;
  let last = { fetched: 0, reachedStart: false };
  for (let i = 0; i < 5; i++) last = await b.page();
  expect(b.here()).toHaveLength(651);
  expect(last).toEqual({ fetched: 0, reachedStart: false });
  expect(h.engine.ctx.folders.syncState(inbox)!.historyComplete).toBe(false);
  ops.count = real;
  expect(await b.page()).toEqual({ fetched: 1, reachedStart: true });
  expect(b.here().sort()).toEqual(b.onServer().sort());
  expect(h.engine.ctx.folders.syncState(inbox)!.historyComplete).toBe(true);
});
