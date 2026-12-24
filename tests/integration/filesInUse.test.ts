// The jobs that delete files and rows never take something that is still in use: a download that is half done, a
// draft, a message in the Outbox, a scheduled one. Every file looks old here (the clock is 20 days ahead): the worst case.
import type * as FsPromises from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposeDraft, DraftAttachment, SendRes } from '../../src/shared/ipc';
import { ComposeRepo } from '../../src/engine/db/repos/composeRepo';
import { pruneToWindow } from '../../src/engine/imap/history';
import { pruneThreadMids } from '../../src/engine/housekeeping';
import { sweepAttachments } from '../../src/engine/messages/attachmentSweep';
import { pruneBodyCache } from '../../src/engine/messages/bodyCache';
import { createHarness, reuseIds, waitFor, type Harness } from '../fakes/engineHarness';
import { PDF_TEXT, rawMessage, rawWithAttachments, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

/** Runs inside the engine's own file calls, for files under attachments/. */
const on = vi.hoisted(() => ({
  written: null as null | ((path: string) => Promise<void>),
  removing: null as null | ((path: string) => Promise<void>),
  read: null as null | ((path: string) => Promise<void>),
  /** Before a finished message is written (outbox/, scheduled/). */
  message: null as null | (() => void),
  /** After a file of the compose window or a finished message is written, before its row. */
  stored: null as null | ((path: string) => Promise<void>),
}));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof FsPromises>();
  const ours = (p: unknown) => /[\\/]attachments[\\/]/.test(String(p));
  return {
    ...real,
    writeFile: async (...a: Parameters<typeof real.writeFile>) => {
      if (/[\\/](outbox|scheduled)[\\/]/.test(String(a[0]))) on.message?.();
      await real.writeFile(...a);
      if (ours(a[0])) await on.written?.(String(a[0]));
      if (/[\\/](compose|outbox|scheduled)[\\/]/.test(String(a[0]))) await on.stored?.(String(a[0]));
    },
    rm: async (...a: Parameters<typeof real.rm>) => {
      if (ours(a[0])) await on.removing?.(String(a[0]));
      await real.rm(...a);
    },
    copyFile: async (...a: Parameters<typeof real.copyFile>) => {
      if (ours(a[0])) await on.read?.(String(a[0]));
      await real.copyFile(...a);
    },
  };
});

let imap: FakeImapServer;
let smtp: FakeSmtpServer;
let h: Harness;
let accountId: string;
const realNow = Date.now;
const call = <T = unknown>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;

beforeEach(async () => {
  imap = await startFakeImap({
    inbox: [1, 2, 3].map((n) => ({ raw: rawWithAttachments(`Report ${n}`).replace('attach-1@', `attach-${n}@`) })),
  });
  smtp = await startFakeSmtp();
  h = await createHarness(imap, { smtp, sendRetryDelaysMs: [30] });
  h.engine.ctx.draftPushDelayMs = 0;
  accountId = (await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } })).id;
  await waitFor('inbox', () => h.inboxMessages(accountId).length === 3);
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(accountId, 'sent'));
  await h.engine.actions.drain();
});
afterEach(async () => {
  Date.now = realNow;
  on.written = on.removing = on.read = on.message = on.stored = null;
  await h.engine.compose.shutdown().catch(() => undefined);
  await h.cleanup();
  await imap.close();
  await smtp.close();
});

const idOf = (subject: string) => h.inboxMessages(accountId).find((m) => m.subject === subject)!.id;
const openMail = (id: number) => call<{ attachments: { id: number; inline: boolean }[] }>('messages.get', { messageId: id });
const linked = () =>
  (h.engine.ctx.db.prepare('SELECT cached_path AS p FROM attachment WHERE cached_path IS NOT NULL').all() as { p: string }[]).map((r) => r.p);
const laterOn = () => void (Date.now = () => realNow() + 20 * 24 * 3_600_000);
const everyJob = async () => {
  await sweepAttachments(h.engine.ctx);
  await pruneThreadMids(h.engine.ctx.db);
  await pruneBodyCache(h.engine.ctx);
  await (h.engine.compose as unknown as { gcFiles(): Promise<void> }).gcFiles(); // (at every start)
};
const attach = (filename: string, text: string) =>
  call<DraftAttachment>('compose.attachData', { filename, contentType: 'text/plain', data: new TextEncoder().encode(text) });
const content = (d: ComposeDraft, over: object) => ({
  draftId: d.draftId, accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject: 'S', html: '<p>Hi</p>',
  attachmentTokens: d.attachments.map((a) => a.tokenId), ...over,
});

it('a download, a draft and a queued mail with attachments, all while the jobs run', async () => {
  const [one, two] = [idOf('Report 1'), idOf('Report 2')];
  // A draft with a forwarded and an added file, saved.
  const draft = await call<ComposeDraft>('compose.prepare', { mode: 'forward', sourceMessageId: two });
  const note = await attach('note.txt', 'in the draft');
  await call('compose.saveDraft', content(draft, { subject: 'Draft', attachmentTokens: [...draft.attachments.map((a) => a.tokenId), note.tokenId] }));
  // A reply in the Outbox that the server does not take now.
  smtp.failNextData(10);
  const reply = await call<ComposeDraft>('compose.prepare', { mode: 'reply', sourceMessageId: one });
  const file = await attach('queued.txt', 'in the outbox');
  const sent = await call<SendRes>('compose.send', content(reply, { subject: 'Queued', attachmentTokens: [file.tokenId] }));
  await waitFor('waits in the Outbox', async () => (await call<{ state: string }[]>('outbox.list'))[0]?.state === 'failed');
  // A scheduled one, and a file that nobody needs any more.
  const plan = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId });
  const later = await attach('later.txt', 'in the scheduled one');
  const at = { ...content(plan, { subject: 'Later', attachmentTokens: [later.tokenId] }), sendAt: Date.now() + 100 * 24 * 3_600_000 };
  const planned = await call<{ id: number }>('scheduled.create', { draftId: plan.draftId, sendAt: at.sendAt, draft: at });
  const unused = await attach('unused.txt', 'nobody needs it');
  const fileOf = (token: string) => (h.engine.ctx.db.prepare('SELECT path FROM compose_file WHERE token = ?').pluck().get(token) as string | undefined) ?? '';
  const unusedPath = fileOf(unused.tokenId);
  // The files of an earlier download are still there, but no longer linked. Now it is downloaded again.
  const pdf = (await openMail(one)).attachments.find((a) => !a.inline)!;
  await call('attachments.prepare', { attachmentId: pdf.id });
  h.engine.ctx.messages.evictBodies([one]);

  laterOn();
  const ran: string[] = [];
  on.written = async (path) => {
    on.written = null;
    await everyJob();
    expect(existsSync(path), 'while it is written').toBe(true);
    ran.push('inline');
  };
  const again = (await openMail(one)).attachments.find((a) => !a.inline)!;
  on.written = async () => {
    on.written = null;
    await everyJob();
    ran.push('attachment');
  };
  const prepared = await call<{ path: string }>('attachments.prepare', { attachmentId: again.id });
  await everyJob();

  expect(ran).toEqual(['inline', 'attachment']);
  expect(existsSync(unusedPath), 'the job really deletes').toBe(false);
  expect([file, note, later].map((f) => existsSync(fileOf(f.tokenId)))).toEqual([true, true, true]);
  expect(linked().filter((p) => !existsSync(p))).toEqual([]);
  expect(readFileSync(prepared.path, 'utf8')).toBe(PDF_TEXT);
  smtp.failNextData(0);
  await call('outbox.retry', { outboxId: sent.outboxId });
  await waitFor('sent', () => smtp.mails.length === 1);
  expect(smtp.mails[0]!.parsed.attachments.map((a) => a.content.toString())).toEqual(['in the outbox']);
  const back = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId, draftId: draft.draftId });
  await call('compose.send', content(back, { subject: 'Draft' }));
  await waitFor('draft sent', () => smtp.mails.length === 2);
  expect(smtp.mails[1]!.parsed.attachments.map((a) => a.content.toString()).sort()).toEqual([PDF_TEXT, 'in the draft'].sort());
  // Its time came, and the server does not take it: now only the Outbox knows its file.
  smtp.failNextData(10);
  await call('scheduled.sendNow', { id: planned.id });
  const failed = async () => (await call<{ id: number; state: string }[]>('outbox.list')).find((o) => o.state === 'failed');
  const waiting = (await waitFor('failed', failed)) as { id: number };
  await everyJob();
  expect(existsSync(fileOf(later.tokenId))).toBe(true);
  smtp.failNextData(0);
  await call('outbox.retry', { outboxId: waiting.id });
  await waitFor('scheduled one sent', () => smtp.mails.length === 3);
  expect(smtp.mails[2]!.parsed.attachments.map((a) => a.content.toString())).toEqual(['in the scheduled one']);
});

describe('a message that is opened again while older downloads are removed', () => {
  it('because the space for downloads is used up', async () => {
    const ids = [idOf('Report 1'), idOf('Report 2'), idOf('Report 3')];
    for (const id of ids) await openMail(id);
    h.settings.maxBodyCacheMB = 0;
    let opened = false;
    on.removing = async (path) => {
      on.removing = null;
      const other = ids.filter((id) => !path.endsWith(`${id}`)).at(-1)!;
      h.settings.maxBodyCacheMB = 100;
      await openMail(other);
      opened = true;
    };
    await pruneBodyCache(h.engine.ctx);
    expect(opened).toBe(true);
    expect(linked()).toHaveLength(1);
    expect(linked().filter((p) => !existsSync(p))).toEqual([]);
  });

  it('because it is older than the user wants to keep (a new message can get its number)', async () => {
    const { ctx } = h.engine;
    const old = [idOf('Report 1'), idOf('Report 2'), idOf('Report 3')].sort((a, b) => a - b);
    for (const id of old) await openMail(id);
    ctx.db.prepare('UPDATE message SET internal_ms = ?, date_ms = ?').run(1, 1);
    let got: number[] = [];
    let opening: Promise<unknown>[] = [];
    on.removing = async (path) => {
      on.removing = null;
      for (const n of [4, 5, 6]) imap.deliver('INBOX', { raw: rawWithAttachments(`Report ${n}`).replace('attach-1@', `attach-${n}@`) });
      await call('sync.folder', { folderId: h.folderByRole(accountId, 'inbox').id });
      await waitFor('new mail', () => h.inboxMessages(accountId).length === 3);
      got = [idOf('Report 4'), idOf('Report 5'), idOf('Report 6')];
      opening = got.map((id) => openMail(id));
      // The one whose folder is being deleted right now has to wait for that.
      await Promise.all(opening.filter((_p, i) => !path.endsWith(`${got[i]}`)));
    };
    reuseIds(h);
    expect(await pruneToWindow(ctx, accountId, 30)).toBe(3);
    await Promise.all(opening);
    expect(got.some((id) => old.includes(id))).toBe(true); // (else this test proves nothing)
    expect(linked()).toHaveLength(3);
    expect(linked().filter((p) => !existsSync(p))).toEqual([]);
  });
});

it('a forward gets its attachment also when the download is removed at that moment', async () => {
  const id = idOf('Report 1');
  await openMail(id);
  laterOn();
  on.read = async () => {
    on.read = null;
    h.settings.maxBodyCacheMB = 0;
    await pruneBodyCache(h.engine.ctx);
    await sweepAttachments(h.engine.ctx);
  };
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'forward', sourceMessageId: id });
  expect(d.attachments.map((a) => a.filename)).toEqual(['report.pdf']);
  expect(existsSync(join(h.dataDir, 'compose'))).toBe(true);
});

it('the links of conversations that have mail stay, and a later reply joins its conversation', async () => {
  const { ctx } = h.engine;
  const mids = () => (ctx.db.prepare('SELECT COUNT(*) AS n FROM thread_mid').get() as { n: number }).n;
  const before = mids();
  expect(before).toBeGreaterThan(0);
  await pruneThreadMids(ctx.db);
  expect(mids()).toBe(before);
  const mail = rawMessage({ subject: 'Re: Report 1', from: 'Bob <bob@example.com>', messageId: '<later@x>', text: 'x' });
  imap.deliver('INBOX', { raw: mail.replace('MIME-Version', 'In-Reply-To: <attach-1@fake.test>\r\nMIME-Version') });
  await call('sync.folder', { folderId: h.folderByRole(accountId, 'inbox').id });
  await waitFor('reply', () => h.inboxMessages(accountId).length === 4);
  const threads = ctx.db.prepare("SELECT DISTINCT thread_id FROM message WHERE subject LIKE '%Report 1'").all();
  expect(threads).toHaveLength(1);
});

it('a full disk is no reason not to give out a file that is already here', async () => {
  const id = idOf('Report 1');
  const pdf = (await openMail(id)).attachments.find((a) => !a.inline)!;
  await call('attachments.prepare', { attachmentId: pdf.id });
  h.engine.ctx.messages.touchBody = () => {
    throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
  };
  const got = await call<{ path: string }>('attachments.prepare', { attachmentId: pdf.id });
  expect(readFileSync(got.path, 'utf8')).toBe(PDF_TEXT);
  expect((await openMail(id)).attachments).toHaveLength(2);
});

it.each(['outbox', 'scheduled'])('a message that does not fit on the disk (%s): the user reads why, and the draft is still there', async (where) => {
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId });
  const mail = content(d, { subject: 'Big' });
  on.message = () => {
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  const send = () => (where === 'outbox' ? call('compose.send', mail) : call('scheduled.create', { draftId: d.draftId, sendAt: Date.now() + 3_600_000, draft: mail }));
  await expect(send()).rejects.toMatchObject({ appError: { message: 'Your disk is full. Free some space and try again.' } });
  expect(await call('outbox.list')).toEqual([]);
  expect(await call('scheduled.list')).toEqual([]);
  on.message = null;
  await send();
});

describe('files without a row', () => {
  const later = (days: number) => void (Date.now = () => realNow() + days * 24 * 3_600_000);

  it('from a crash go at a later start, and those with a row stay', async () => {
    const kept = await attach('kept.txt', 'kept');
    const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId });
    await call('compose.saveDraft', content(d, { attachmentTokens: [kept.tokenId] }));
    const mail = content(await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId }), { subject: 'Later' });
    const planned = await call<{ id: number }>('scheduled.create', { draftId: mail.draftId, sendAt: realNow() + 100 * 24 * 3_600_000, draft: mail });
    const lost = [join('compose', 'aaaaaaaa-0000-4000-8000-000000000000', 'half.pdf'), join('scheduled', '17.eml'), join('outbox', 'x.eml')].map((f) => join(h.dataDir, f));
    for (const f of lost) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, 'left behind');
    }
    await everyJob();
    expect(lost.map((f) => existsSync(f))).toEqual([true, true, true]); // (too young)
    later(2);
    h.engine.ctx.db.prepare("INSERT INTO kv (k, v) VALUES ('repair.loose', '1')").run();
    await everyJob();
    expect(lost.map((f) => existsSync(f))).toEqual([true, true, true]); // (they may be the only copy)
    h.engine.ctx.db.prepare("DELETE FROM kv WHERE k = 'repair.loose'").run();
    await everyJob();
    expect(lost.map((f) => existsSync(f))).toEqual([false, false, false]);
    expect(existsSync(dirname(lost[0]!))).toBe(false);
    const row = (sql: string, id: unknown) => existsSync(h.engine.ctx.db.prepare(sql).pluck().get(id) as string);
    expect(row('SELECT path FROM compose_file WHERE token = ?', kept.tokenId)).toBe(true);
    expect(row('SELECT raw_path FROM scheduled_send WHERE id = ?', planned.id)).toBe(true);
  });

  it('that are being written right now stay, however old they look', async () => {
    later(20);
    const seen: string[] = [];
    on.stored = async (path) => {
      await everyJob();
      expect(existsSync(path), path).toBe(true);
      seen.push(path.replace(h.dataDir, '').split(/[\\/]/)[1]!);
    };
    await attach('now.txt', 'x');
    const mail = content(await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId }), { subject: 'Later' });
    await call('scheduled.create', { draftId: mail.draftId, sendAt: Date.now() + 3_600_000, draft: mail });
    smtp.failNextData(10);
    await call('compose.send', content(await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId }), { subject: 'Now' }));
    expect(seen).toEqual(['compose', 'scheduled', 'outbox']);
  });

  it('a file that could not be stored completely is taken away at once', async () => {
    const from = join(h.dataDir, 'picked.txt');
    writeFileSync(from, 'x');
    const insert = vi.spyOn(ComposeRepo.prototype, 'insertFile').mockImplementation(() => {
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    });
    await expect(attach('one.txt', 'x')).rejects.toThrow();
    await expect(call('attachments.register', { files: [{ path: from, filename: 'two.txt', contentType: 'text/plain' }] })).rejects.toThrow();
    insert.mockRestore();
    expect(readdirSync(join(h.dataDir, 'compose'))).toEqual([]);
  });
});

it('an attachment stays as long as the window that asks where to save it is open', async () => {
  const id = idOf('Report 1');
  const pdf = (await openMail(id)).attachments.find((a) => !a.inline)!;
  const { path } = await call<{ path: string }>('attachments.prepare', { attachmentId: pdf.id, hold: 'one' });
  await call('attachments.prepare', { attachmentId: pdf.id, hold: 'two' });
  h.settings.maxBodyCacheMB = 0;
  laterOn();
  await everyJob();
  expect(existsSync(path)).toBe(true);
  await call('attachments.release', { hold: 'one' });
  await everyJob();
  expect(existsSync(path)).toBe(true);
  await call('attachments.release', { hold: 'two' });
  await call('attachments.release', { hold: 'two' }); // (nothing happens)
  await everyJob();
  expect(existsSync(path)).toBe(false);
  await expect(call('attachments.prepare', { attachmentId: 999_999, hold: 'three' })).rejects.toThrow();
  await call('attachments.release', { hold: 'three' });
});
