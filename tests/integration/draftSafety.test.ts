// Text the user wrote must never be lost, overwritten or come back by mistake: two versions of a draft, drafts
// on two PCs, drafts from a backup, old attachments, and rows that no list shows any more.
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/engine/db/connection';
import type { ComposeDraft, OutboxItem, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { DEFAULT_PLUGINS, rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

const DAY = 86_400_000;
let imap: FakeImapServer | null = null;
let smtp: FakeSmtpServer | null = null;
const harnesses: Harness[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
  await imap?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
  imap = smtp = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const call = <T>(h: Harness, ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const quiet = (ms = 500) => new Promise((r) => setTimeout(r, ms));
const midOf = (raw: unknown) => /^Message-ID:\s*(<[^>]+>)/im.exec(String(raw))![1]!;
const box = (name: string) => imap!.mailbox(name).messages.map((m) => String(m.raw));
const bodies = (name: string) => box(name).map((r) => /TEXT-[A-Z0-9]+/.exec(r)?.[0]).sort();
const states = (h: Harness) => (h.engine.ctx.db.prepare('SELECT COUNT(*) AS n FROM draft_state').get() as { n: number }).n;

interface World {
  h: Harness;
  accountId: string;
  draftsId: number;
  extra: { dbFile: string; dataDir: string; secrets: Map<string, string> };
  clock: { offset: number };
}

async function boot(o: { settings?: Record<string, unknown>; plugins?: string[] } = {}): Promise<World> {
  imap = await startFakeImap({ plugins: o.plugins, inbox: [{ raw: rawMessage({ subject: 'Hello', messageId: '<hello@x>' }) }] });
  smtp = await startFakeSmtp();
  const dir = await mkdtemp(join(tmpdir(), 'letterdock-draftsafe-'));
  dirs.push(dir);
  const extra = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map<string, string>() };
  const clock = { offset: 0 };
  const h = await start(extra, clock, o.settings);
  const acc = await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } });
  await waitForInboxCursors(h, [acc.id]);
  const drafts = await waitFor('drafts folder', () => h.engine.ctx.folders.rowByRole(acc.id, 'drafts'));
  await waitFor('drafts synced', () => h.engine.ctx.folders.syncState(drafts.id)?.uidvalidity);
  await waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
  return { h, accountId: acc.id, draftsId: drafts.id, extra, clock };
}

async function start(extra: World['extra'], clock: World['clock'], settings?: Record<string, unknown>): Promise<Harness> {
  const h = await createHarness(imap!, { smtp: smtp!, settings, now: () => Date.now() + clock.offset, ...extra });
  harnesses.push(h);
  h.engine.ctx.draftPushDelayMs = 0;
  h.engine.ctx.draftRetryMs = 100;
  h.engine.ctx.sentCheckDelaysMs = [0, 150];
  return h;
}

/** Closes the app, optionally changes its files, and starts it again. */
async function restart(w: World, between?: () => void | Promise<void>): Promise<Harness> {
  await w.h.engine.shutdown();
  harnesses.length = 0;
  await between?.();
  w.h = await start(w.extra, w.clock);
  w.h.engine.start();
  return w.h;
}

const sql = (w: World, text: string, ...args: unknown[]) => {
  const db = openDatabase(w.extra.dbFile);
  try {
    db.prepare(text).run(...args);
  } finally {
    db.close();
  }
};

async function newReq(w: World, text: string, over: Partial<SendReq> = {}): Promise<SendReq> {
  const d = await call<ComposeDraft>(w.h, 'compose.prepare', { mode: 'new', accountId: w.accountId });
  return { draftId: d.draftId, accountId: w.accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject: 'Subject', html: `<p><b>${text}</b></p>`, attachmentTokens: [], ...over };
}
async function saved(w: World, text: string, over: Partial<SendReq> = {}): Promise<SendReq> {
  const req = await newReq(w, text, over);
  await call(w.h, 'compose.saveDraft', req);
  await waitFor('uploaded', () => bodies('Drafts').includes(text));
  await waitFor('linked', () => w.h.folderMessages(w.draftsId).some((m) => m.draftSync === 'saved'));
  await w.h.engine.compose.drain();
  return req;
}
const openRow = (w: World, id: number) => call<ComposeDraft>(w.h, 'compose.prepare', { mode: 'new', draftMessageId: id });
const rows = (w: World) => w.h.folderMessages(w.draftsId);

describe('a message that may have been sent, and its draft was changed since (R3, R7)', () => {
  it('found in Sent: the rewritten draft stays, with its own Message-ID, here and on the server', async () => {
    const w = await boot();
    const req = await saved(w, 'TEXT-ONE');
    smtp!.nextData('acceptThenDrop');
    await call(w.h, 'compose.send', req);
    await waitFor('asks', async () => (await call<OutboxItem[]>(w.h, 'outbox.list')).some((o) => o.maybeSent));
    await call(w.h, 'compose.saveDraft', { ...req, html: '<p>TEXT-TWO</p>' });
    imap!.deliver('Sent', { raw: smtp!.mails[0]!.raw.toString('utf8') });
    await call(w.h, 'outbox.markSent', { outboxId: (await call<OutboxItem[]>(w.h, 'outbox.list'))[0]!.id });
    await waitFor('finished', () => (w.h.engine.ctx.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n === 0);
    await waitFor('new version on the server', () => bodies('Drafts').join() === 'TEXT-TWO');
    await w.h.engine.compose.drain();
    await quiet();
    expect(bodies('Drafts')).toEqual(['TEXT-TWO']);
    expect(midOf(box('Drafts')[0])).not.toBe(midOf(smtp!.mails[0]!.raw));
    expect(rows(w)).toHaveLength(1);
    expect((await openRow(w, rows(w)[0]!.id)).html).toContain('TEXT-TWO');
  });

  it('the draft that was sent as it is goes, as before', async () => {
    const w = await boot();
    const req = await saved(w, 'TEXT-ONE', { to: [{ address: 'x@example.com' }, { address: 'half' }] });
    await call(w.h, 'compose.send', { ...req, to: [{ address: 'x@example.com' }] });
    await waitFor('sent', () => smtp!.mails.length === 1);
    await waitFor('gone', () => box('Drafts').length === 0 && rows(w).length === 0);
    expect(states(w.h)).toBe(0);
  });

  it('"Send again" that fails stays "may have been sent"; editing it gives a new Message-ID', async () => {
    const w = await boot();
    w.h.engine.ctx.sendRetryDelaysMs = [60_000];
    const req = await saved(w, 'TEXT-ONE');
    smtp!.nextData('acceptThenDrop');
    await call(w.h, 'compose.send', req);
    const item = await waitFor('asks', async () => (await call<OutboxItem[]>(w.h, 'outbox.list')).find((o) => o.maybeSent));
    smtp!.failNextData(9, 451);
    await call(w.h, 'outbox.retry', { outboxId: item.id });
    const waiting = await waitFor('waits for a retry', async () => (await call<OutboxItem[]>(w.h, 'outbox.list')).find((o) => o.attempts === 1));
    expect(w.h.engine.ctx.db.prepare('SELECT maybe_sent FROM outbox').get()).toEqual({ maybe_sent: 1 });
    // Edit while it waits.
    const res = await call<{ draftId: string }>(w.h, 'outbox.cancel', { outboxId: waiting.id });
    const d = await call<ComposeDraft>(w.h, 'compose.prepare', { mode: 'new', draftId: res.draftId });
    smtp!.failNextData(0);
    await call(w.h, 'compose.send', { ...req, draftId: d.draftId, html: '<p>TEXT-TWO</p>' });
    await waitFor('second mail', () => smtp!.mails.length === 2);
    expect(midOf(smtp!.mails[1]!.raw)).not.toBe(midOf(smtp!.mails[0]!.raw));
    await waitFor('no draft left', () => box('Drafts').length === 0 && rows(w).length === 0);
  });

  it('... and after the last failed try it says "may have been sent" again', async () => {
    const w = await boot();
    w.h.engine.ctx.sendRetryDelaysMs = [];
    smtp!.nextData('acceptThenDrop');
    await call(w.h, 'compose.send', await newReq(w, 'TEXT-ONE'));
    const item = await waitFor('asks', async () => (await call<OutboxItem[]>(w.h, 'outbox.list')).find((o) => o.maybeSent));
    smtp!.failNextData(1, 554);
    await call(w.h, 'outbox.retry', { outboxId: item.id });
    await waitFor('refused', () => w.h.eventsOfType('send:result').length === 2);
    expect((await call<OutboxItem[]>(w.h, 'outbox.list'))[0]).toMatchObject({ state: 'failed', maybeSent: true });
  });
});

describe('Undo send', () => {
  it('the text is a draft in the list at once, also when the window is just closed again', async () => {
    const w = await boot({ settings: { undoSendDelayMs: 30_000 } });
    await call(w.h, 'compose.send', await newReq(w, 'TEXT-ONE'));
    const [item] = await call<OutboxItem[]>(w.h, 'outbox.list');
    await call(w.h, 'outbox.cancel', { outboxId: item!.id });
    expect(rows(w).map((m) => m.subject)).toEqual(['Subject']);
    await waitFor('uploaded', () => bodies('Drafts').join() === 'TEXT-ONE');
  });
});

describe('the same draft on two PCs (R6)', () => {
  /** Another PC saved a new version: a new copy with the same Message-ID, the old one is deleted. */
  async function otherPcSaves(mid: string, text: string): Promise<void> {
    const old = imap!.mailbox('Drafts').messages.map((m) => m.uid);
    imap!.deliver('Drafts', {
      raw: rawMessage({ subject: 'Subject', messageId: mid, from: 'me@example.com', text, date: new Date(Date.now() + 5000) }),
      flags: ['\\Draft', '\\Seen'],
    });
    for (const uid of old) await imap!.expunge('Drafts', uid);
  }

  it('opens the new text of the other PC and saves on top of that', async () => {
    const w = await boot();
    await saved(w, 'TEXT-OLD');
    await otherPcSaves(midOf(box('Drafts')[0]), 'TEXT-NEW');
    await w.h.engine.sessions.get(w.accountId).syncFolderById(w.draftsId);
    expect(rows(w)).toHaveLength(1);
    const d = await openRow(w, rows(w)[0]!.id);
    expect(d.html).toContain('TEXT-NEW');
    await call(w.h, 'compose.saveDraft', { ...(await newReq(w, 'x')), draftId: d.draftId, html: '<p>TEXT-NEWER</p>' });
    await waitFor('replaced', () => bodies('Drafts').join() === 'TEXT-NEWER');
  });

  it('a window that still shows the old text does not overwrite the new one: both stay', async () => {
    const w = await boot();
    const req = await saved(w, 'TEXT-OLD');
    await otherPcSaves(midOf(box('Drafts')[0]), 'TEXT-NEW');
    await w.h.engine.sessions.get(w.accountId).syncFolderById(w.draftsId);
    await call(w.h, 'compose.saveDraft', { ...req, html: '<p>TEXT-MINE</p>' });
    await waitFor('both', () => bodies('Drafts').join() === 'TEXT-MINE,TEXT-NEW');
    await w.h.engine.compose.drain();
    await quiet();
    expect(rows(w)).toHaveLength(2);
  });

  it('the same when the other PC saves while the sync after our upload is still running', async () => {
    const w = await boot();
    // The sync asks for new mail, for changed flags and for the list of all UIDs, in this order. Stop it
    // after the first step: it did not see the new copy, but it will see that the old one is gone.
    const hold = imap!.holdCommands(['UID FETCH'], (p) => p.attributes?.length === 3);
    const req = await saved(w, 'TEXT-OLD');
    await waitFor('sync stopped', () => hold.held() > 0);
    await otherPcSaves(midOf(box('Drafts')[0]), 'TEXT-NEW');
    hold.release();
    await w.h.engine.sessions.get(w.accountId).syncFolderById(w.draftsId);
    await call(w.h, 'compose.saveDraft', { ...req, html: '<p>TEXT-MINE</p>' });
    await waitFor('uploaded', () => bodies('Drafts').includes('TEXT-MINE'));
    await w.h.engine.compose.drain();
    await quiet();
    expect(bodies('Drafts')).toEqual(['TEXT-MINE', 'TEXT-NEW']);
    expect(rows(w)).toHaveLength(2);
  });

  // The other PC saved, and this PC did not look into the Drafts folder since then.
  for (const [name, plugins] of [
    ['with UIDPLUS', DEFAULT_PLUGINS],
    ['without UIDPLUS', DEFAULT_PLUGINS.filter((p) => p !== 'UIDPLUS')],
  ] as const) {
    it(`not seen here yet, and saved here: both stay (${name})`, async () => {
      const w = await boot({ plugins: [...plugins] });
      const req = await saved(w, 'TEXT-OLD');
      const mid = midOf(box('Drafts')[0]);
      await otherPcSaves(mid, 'TEXT-NEW');
      await call(w.h, 'compose.saveDraft', { ...req, html: '<p>TEXT-MINE</p>' });
      await bothStay(w, mid);
      // The next save replaces only our own copy.
      await call(w.h, 'compose.saveDraft', { ...req, html: '<p>TEXT-MINE2</p>' });
      await waitFor('replaced', () => bodies('Drafts').join() === 'TEXT-MINE2,TEXT-NEW');
    });
  }

  it('a sync sees it while our newer text waits for its upload: both stay', async () => {
    const w = await boot();
    const req = await saved(w, 'TEXT-OLD');
    const mid = midOf(box('Drafts')[0]);
    w.h.engine.ctx.draftPushDelayMs = 60_000;
    await call(w.h, 'compose.saveDraft', { ...req, html: '<p>TEXT-MINE</p>' });
    await otherPcSaves(mid, 'TEXT-NEW');
    w.h.engine.ctx.draftPushDelayMs = 0;
    await w.h.engine.sessions.get(w.accountId).syncFolderById(w.draftsId);
    await waitFor('listed', () => rows(w).length === 2);
    await w.h.engine.compose.flush(w.accountId);
    await bothStay(w, mid);
  });

  it('a copy that an older version of Letterdock had hidden here is listed again', async () => {
    const w = await boot();
    const req = await saved(w, 'TEXT-OLD');
    const mid = midOf(box('Drafts')[0]);
    await otherPcSaves(mid, 'TEXT-NEW');
    // Up to 0.6 the sync took it for an old version of our text: not listed, and never asked for again.
    w.h.engine.ctx.folders.saveSyncState(w.draftsId, { uidnext: imap!.mailbox('Drafts').uidnext });
    await call(w.h, 'compose.saveDraft', { ...req, html: '<p>TEXT-MINE</p>' });
    await bothStay(w, mid);
  });

  async function bothStay(w: World, theirMid: string): Promise<void> {
    await waitFor('both', () => bodies('Drafts').join() === 'TEXT-MINE,TEXT-NEW');
    await w.h.engine.compose.drain();
    await quiet();
    expect(bodies('Drafts')).toEqual(['TEXT-MINE', 'TEXT-NEW']);
    expect(new Set(box('Drafts').map(midOf)).size).toBe(2);
    expect(box('Drafts').some((r) => r.includes('TEXT-NEW') && midOf(r) === theirMid)).toBe(true);
    expect(rows(w)).toHaveLength(2);
    const texts = [];
    for (const r of rows(w)) texts.push((await openRow(w, r.id)).html);
    expect(texts.join()).toContain('TEXT-NEW');
    expect(texts.join()).toContain('TEXT-MINE');
  }

  for (const how of ['sent', 'thrown away'] as const) {
    for (const seen of [false, true]) {
      it(`our text is ${how}, the newer one of the other PC ${seen ? 'was listed here in the same moment' : 'was not seen here yet'}: that one stays a draft`, async () => {
        const w = await boot();
        const req = await saved(w, 'TEXT-OLD');
        await otherPcSaves(midOf(box('Drafts')[0]), 'TEXT-NEW');
        const session = w.h.engine.sessions.get(w.accountId);
        const listed = seen ? session.syncFolderById(w.draftsId) : null;
        if (how === 'sent') {
          await call(w.h, 'compose.send', req);
          await waitFor('sent', () => smtp!.mails.length === 1);
        } else await call(w.h, 'compose.discard', { draftId: req.draftId });
        await listed;
        await waitFor('order done', () => (w.h.engine.ctx.db.prepare('SELECT COUNT(*) AS n FROM draft_tombstone').get() as { n: number }).n === 0);
        await w.h.engine.compose.drain();
        await session.syncFolderById(w.draftsId);
        await quiet(200);
        expect(bodies('Drafts')).toEqual(['TEXT-NEW']);
        expect(rows(w)).toHaveLength(1);
        expect((await openRow(w, rows(w)[0]!.id)).html).toContain('TEXT-NEW');
      });
    }
  }

  // Both texts have the same length and were saved in the same second: size and date do not tell them apart.
  for (const provider of ['custom', 'outlook'] as const) {
    for (const how of ['saved again', 'sent', 'thrown away'] as const) {
      it(`the other PC saved a text of the same length in the same second, ours is ${how}: its text stays (${provider})`, async () => {
        const w = await boot();
        w.h.engine.ctx.db.prepare('UPDATE account SET provider = ?').run(provider);
        const req = await saved(w, 'TEXT-OLD');
        const ours = imap!.mailbox('Drafts').messages[0]!;
        const theirs = String(ours.raw).replaceAll('TEXT-OLD', 'TEXT-NEW').replace(/^(X-Letterdock-Copy: ).{8}/m, '$1other-pc');
        expect(theirs).toHaveLength(String(ours.raw).length);
        imap!.deliver('Drafts', { raw: theirs, flags: ['\\Draft', '\\Seen'] });
        await imap!.expunge('Drafts', ours.uid);
        if (how === 'saved again') {
          await call(w.h, 'compose.saveDraft', { ...req, html: '<p>TEXT-MINE</p>' });
          await waitFor('uploaded', () => bodies('Drafts').includes('TEXT-MINE'));
        } else if (how === 'sent') {
          await call(w.h, 'compose.send', req);
          await waitFor('sent', () => smtp!.mails.length === 1);
          expect(smtp!.mails[0]!.raw.toString()).not.toContain('X-Letterdock-Copy');
        } else await call(w.h, 'compose.discard', { draftId: req.draftId });
        await waitFor('order done', () => (w.h.engine.ctx.db.prepare('SELECT COUNT(*) AS n FROM draft_tombstone').get() as { n: number }).n === 0);
        await w.h.engine.compose.drain();
        await w.h.engine.sessions.get(w.accountId).syncFolderById(w.draftsId);
        await quiet();
        expect(bodies('Drafts')).toEqual(how === 'saved again' ? ['TEXT-MINE', 'TEXT-NEW'] : ['TEXT-NEW']);
        expect(rows(w)).toHaveLength(how === 'saved again' ? 2 : 1);
      });
    }
  }

  it('a server that refuses the draft many times: no word is kept for those uploads', async () => {
    const w = await boot();
    w.h.engine.ctx.draftRetryMs = 5;
    const words: number[] = [];
    const count = () => (w.h.engine.ctx.db.prepare('SELECT known_copies FROM draft_state').pluck().get() as string).split(' ').length;
    imap!.rejectNext(['APPEND'], { times: 12, text: 'Permission denied', before: () => void words.push(count()) });
    await saved(w, 'TEXT-ONE');
    expect(words).toEqual(Array.from({ length: 12 }, () => 1)); // (the word of the upload that runs)
    expect(bodies('Drafts')).toEqual(['TEXT-ONE']);
  });

  it('the clock is set back by months while a message waits: it does not leave before it can be undone', async () => {
    const w = await boot({ settings: { undoSendDelayMs: 20_000 } });
    await call(w.h, 'compose.send', await newReq(w, 'TEXT-ONE'));
    await restart(w, () => void (w.clock.offset = -60 * DAY));
    await waitFor('online', () => w.h.engine.sessions.statuses()[0]?.state === 'online');
    await quiet(800);
    expect(smtp!.mails).toHaveLength(0);
    expect(await call<OutboxItem[]>(w.h, 'outbox.list')).toHaveLength(1);
  });

  it('a server that drops unknown headers and does not tell the new UID: still one draft after every save', async () => {
    const w = await boot({ plugins: DEFAULT_PLUGINS.filter((p) => p !== 'UIDPLUS') });
    const append = imap!.raw.getCommandHandler('APPEND');
    if (!append) throw new Error('no APPEND');
    let dropped = 0;
    imap!.raw.setCommandHandler('APPEND', (conn, parsed, data, callback) => {
      for (const a of (parsed as { attributes?: { value?: unknown }[] }).attributes ?? []) {
        if (typeof a.value !== 'string' || !/^X-Letterdock-Copy: /m.test(a.value)) continue;
        a.value = a.value.replace(/^X-Letterdock-Copy: .*\r\n/m, '');
        dropped++;
      }
      append(conn, parsed, data, callback);
    });
    const req = await saved(w, 'TEXT-ONE');
    for (const text of ['TEXT-TWO', 'TEXT-THREE']) {
      await quiet(1100); // (saves in the same second have the same date)
      await call(w.h, 'compose.saveDraft', { ...req, html: `<p>${text}</p>` });
      await waitFor('replaced', () => bodies('Drafts').join() === text);
      await w.h.engine.compose.drain();
      await quiet();
      expect(rows(w)).toHaveLength(1);
    }
    expect(dropped).toBe(3);
  });

  it('an upload that arrived although its answer got lost is still known as ours: no second draft', async () => {
    const w = await boot();
    const append = imap!.raw.getCommandHandler('APPEND');
    if (!append) throw new Error('no APPEND');
    let n = 0;
    imap!.raw.setCommandHandler('APPEND', (conn, parsed, data, callback) => {
      if (n++ === 0) conn.socket?.destroy();
      append(conn, parsed, data, callback);
    });
    await call(w.h, 'compose.saveDraft', await newReq(w, 'TEXT-ONE'));
    await waitFor('uploaded again', () => n >= 2 && rows(w)[0]?.draftSync === 'saved');
    await w.h.engine.compose.drain();
    await quiet();
    expect(bodies('Drafts')).toEqual(['TEXT-ONE']);
    expect(rows(w)).toHaveLength(1);
  });

  for (const [name, plugins] of [
    ['with UIDPLUS', DEFAULT_PLUGINS],
    ['without UIDPLUS', DEFAULT_PLUGINS.filter((p) => p !== 'UIDPLUS')],
  ] as const) {
    it(`our own upload keeps its formatting, also after the folder was read again (${name})`, async () => {
      const w = await boot({ plugins: [...plugins] });
      await saved(w, 'TEXT-ONE');
      const h = await restart(w, () => {
        sql(w, 'DELETE FROM message WHERE folder_id = ?', w.draftsId);
        sql(w, 'UPDATE folder SET uidvalidity = NULL, uidnext = NULL, highestmodseq = NULL, server_exists = NULL, oldest_synced_uid = NULL WHERE id = ?', w.draftsId);
      });
      await waitFor('listed again', () => h.folderMessages(w.draftsId).length === 1);
      expect((await openRow(w, rows(w)[0]!.id)).html).toContain('<b>TEXT-ONE</b>');
    });
  }
});

describe('drafts from a backup (R2)', () => {
  const asFromBackup = (w: World, over: string) => () => sql(w, `UPDATE draft_state SET ${over}`);

  it('a changed one becomes a second draft: the newer one on the server is not overwritten', async () => {
    const w = await boot();
    const req = await saved(w, 'TEXT-SERVER');
    const mid = midOf(box('Drafts')[0]);
    const h = await restart(w, () => {
      asFromBackup(w, "content_json = json_set(content_json, '$.html', '<p>TEXT-BACKUP</p>'), message_id = '<new@x>', check_mid = '" + mid + "', server_dirty = 1, server_folder_id = NULL, local_message_pk = NULL")();
    });
    await waitFor('both on the server', () => bodies('Drafts').join() === 'TEXT-BACKUP,TEXT-SERVER');
    await h.engine.compose.drain();
    await quiet();
    expect(bodies('Drafts')).toEqual(['TEXT-BACKUP', 'TEXT-SERVER']);
    expect(rows(w)).toHaveLength(2);
    expect(req.draftId).toBeTruthy();
  });

  it('one that was sent after the backup does not come back', async () => {
    const w = await boot();
    await saved(w, 'TEXT-ONE');
    const mid = midOf(box('Drafts')[0]);
    imap!.deliver('Sent', { raw: rawMessage({ subject: 'Subject', messageId: mid, from: 'me@example.com' }) });
    await imap!.expunge('Drafts', imap!.mailbox('Drafts').messages[0]!.uid);
    const h = await restart(w, asFromBackup(w, `message_id = '<new@x>', check_mid = '${mid}', server_dirty = 1, server_folder_id = NULL, local_message_pk = NULL`));
    await waitFor('recognised', () => states(h) === 0);
    await quiet();
    expect(box('Drafts')).toEqual([]);
    expect(rows(w)).toEqual([]);
  });
});

describe('attachments of old drafts (R5)', () => {
  it('stay as long as the draft is there', async () => {
    const w = await boot();
    const att = await call<{ tokenId: string }>(w.h, 'compose.attachData', { filename: 'plan.txt', contentType: 'text/plain', data: new Uint8Array(Buffer.from('plan')) });
    await saved(w, 'TEXT-ONE', { attachmentTokens: [att.tokenId] });
    const path = (w.h.engine.ctx.db.prepare('SELECT path FROM compose_file').get() as { path: string }).path;
    w.clock.offset += 16 * DAY;
    await restart(w);
    await quiet();
    await access(path);
    const d = await openRow(w, rows(w)[0]!.id);
    expect(d.attachments.map((a) => a.filename)).toEqual(['plan.txt']);
  });
});

describe('draft data that no list shows (R13)', () => {
  /** The row in Drafts is gone, but the saved text is still in the database. */
  const lose = (w: World, more = '') => () => {
    sql(w, 'DELETE FROM message WHERE folder_id = ?', w.draftsId);
    if (more) sql(w, `UPDATE draft_state SET ${more}`);
  };

  it('compose windows that were opened and never written in leave nothing behind', async () => {
    const w = await boot();
    await newReq(w, 'x');
    await newReq(w, 'y');
    expect(states(w.h)).toBe(2);
    const h = await restart(w);
    await quiet(300);
    expect(states(h)).toBe(2); // a window may still be open: the engine can restart on its own
    w.clock.offset += 8 * DAY;
    expect(states(await restart(w))).toBe(0);
  });

  it('uploaded, then sent or thrown away on another device: the local data goes, nothing comes back', async () => {
    const w = await boot();
    await saved(w, 'TEXT-ONE');
    await imap!.expunge('Drafts', imap!.mailbox('Drafts').messages[0]!.uid);
    await w.h.engine.sessions.get(w.accountId).syncFolderById(w.draftsId);
    expect(rows(w)).toEqual([]);
    w.clock.offset += 8 * DAY;
    const h = await restart(w);
    await waitFor('cleaned', () => states(h) === 0);
    await quiet();
    expect(box('Drafts')).toEqual([]);
  });

  it('text that was never uploaded is shown as a draft', async () => {
    const w = await boot();
    await saved(w, 'TEXT-ONLY');
    await imap!.expunge('Drafts', imap!.mailbox('Drafts').messages[0]!.uid);
    w.clock.offset += 8 * DAY;
    await restart(w, lose(w, 'server_folder_id = NULL, server_dirty = 0, rev = 0'));
    await waitFor('shown and uploaded', () => bodies('Drafts').join() === 'TEXT-ONLY');
    expect(rows(w)).toHaveLength(1);
    expect((await openRow(w, rows(w)[0]!.id)).html).toContain('<b>TEXT-ONLY</b>');
  });

  for (const [where, comesBack] of [['Sent', false], ['Trash', false], [null, true]] as const) {
    it(`a leftover of an older version, ${where ? `its text is in ${where}: removed` : 'its text is nowhere on the server: shown as a draft'}`, async () => {
      const w = await boot();
      await saved(w, 'TEXT-LEFT');
      const raw = box('Drafts')[0]!;
      if (where) imap!.deliver(where, { raw });
      await imap!.expunge('Drafts', imap!.mailbox('Drafts').messages[0]!.uid);
      w.clock.offset += 8 * DAY;
      const h = await restart(w, lose(w, 'lost = 1'));
      if (comesBack) await waitFor('back', () => bodies('Drafts').join() === 'TEXT-LEFT');
      else await waitFor('removed', () => states(h) === 0);
      await quiet();
      expect(rows(w)).toHaveLength(comesBack ? 1 : 0);
      expect(box('Drafts')).toHaveLength(comesBack ? 1 : 0);
    });
  }

  it('is left alone while the server cannot be asked', async () => {
    const w = await boot();
    await saved(w, 'TEXT-ONE');
    imap!.rejectCommands(['UID SEARCH']);
    w.clock.offset += 8 * DAY;
    const h = await restart(w, lose(w));
    await waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
    await quiet();
    expect(states(h)).toBe(1);
  });
});
