// Mail whose plain-text part holds HTML codes, mostly invisible padding behind the sender's name: the
// preview shows real text, and it is the same at arrival, after opening and in the .eml window.
import { afterEach, expect, it } from 'vitest';
import type { EmlMessage } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer | null = null;
let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = null;
  server = null;
});

const REAL = 'Your statement for November is ready. Sign in to read it and to download a copy for your files.';
const PLAIN = 'text/plain; charset=utf-8';
const HTML = 'text/html; charset=utf-8';
const pad = (n: number) => '&nbsp;&zwnj; '.repeat(n);
const mail = (subject: string, type: string, body: string, more = '') =>
  `From: Example Bank <news@example.com>\r\nTo: me@example.com\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@example.com>\r\nDate: Mon, 21 Dec 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: ${type}\r\n${more}\r\n${body}\r\n`;
const alt = (subject: string, plain: string, html: string) =>
  mail(subject, 'multipart/alternative; boundary="b1"', `--b1\r\nContent-Type: ${PLAIN}\r\n\r\n${plain}\r\n--b1\r\nContent-Type: ${HTML}\r\n\r\n${html}\r\n--b1--`);
const qp = (s: string) => s.replace(/=/g, '=3D').replace(/.{1,70}/g, '$&=\r\n');
const HEAD = `<html><head><style>${'.a{color:red}\n'.repeat(300)}</style></head><body>`;

const MAILS: Record<string, { raw: string; want: string }> = {
  near: { raw: mail('near', PLAIN, `Example Bank ${pad(100)}\r\n\r\n${REAL}`), want: `Example Bank ${REAL}` },
  cut: { raw: mail('cut', PLAIN, `Example Bank ${pad(230)}${REAL}`), want: `Example Bank ${REAL}` }, // 3 KB ends inside the real text
  far: { raw: mail('far', PLAIN, `Example Bank ${pad(600)}\r\n\r\n${REAL}`), want: `Example Bank ${REAL}` },
  farAlt: { raw: alt('farAlt', `Example Bank ${pad(600)}\r\n\r\n${REAL}`, '<p>Other words that are a bit longer than the name</p>'), want: `Example Bank ${REAL}` },
  html: { raw: alt('html', `Example Bank ${pad(100)}`, `${HEAD}<p>Example Bank</p><p>${REAL}</p></body></html>`), want: `Example Bank ${REAL}` },
  htmlNothing: { raw: alt('htmlNothing', `Example Bank ${pad(100)}`, `${HEAD}<img src="cid:a"></body></html>`), want: 'Example Bank' },
  onlyHtml: { raw: mail('onlyHtml', HTML, `<html><body><div style="display:none">Example Bank ${pad(400)}</div><p>${REAL}</p></body></html>`), want: `Example Bank ${REAL}` },
  qp: { raw: mail('qp', PLAIN, qp(`Example Bank ${pad(300)}${REAL}`), 'Content-Transfer-Encoding: quoted-printable\r\n'), want: `Example Bank ${REAL}` },
  letters: { raw: mail('letters', PLAIN, 'Perch&eacute; no? We&rsquo;re open, AT&T; and a &foo; too'), want: "Perché no? We're open, AT&T; and a &foo; too" },
};

async function boot(more: string[] = []) {
  server = await startFakeImap({ inbox: [...Object.values(MAILS).map((m) => m.raw), ...more].map((raw) => ({ raw })) });
  h = await createHarness(server);
  const acc = await h.addAccount();
  await waitFor('synced', () => h!.inboxMessages(acc.id).length === Object.keys(MAILS).length + more.length);
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  const row = (s: string) => h!.inboxMessages(acc.id).find((m) => m.subject === s)!;
  return { h, row };
}

it('the preview is the same at arrival, after opening and in the .eml window', async () => {
  const { h, row } = await boot();
  const seen: Record<string, string[]> = {};
  for (const [name, m] of Object.entries(MAILS)) {
    const arrival = row(name);
    expect(arrival.bodyCached, name).toBe(false);
    await h.engine.handle('messages.get', { messageId: arrival.id });
    const token = `file-token-${name}`;
    await h.engine.handle('eml.open', { token, data: new Uint8Array(Buffer.from(m.raw)), fileName: 'a.eml', filePath: 'C:\\x\\a.eml', mtimeMs: 1 });
    const eml = (await h.engine.handle('eml.get', { token })) as EmlMessage;
    seen[name] = [arrival.snippet, row(name).snippet, eml.header.snippet];
  }
  expect(seen).toEqual(Object.fromEntries(Object.entries(MAILS).map(([name, m]) => [name, [m.want, m.want, m.want]])));
});

it('old previews of mail without a body are read again in the same session', async () => {
  // A mail without any text: the read of missing previews that every session does once marks it as looked at.
  const { h, row } = await boot([mail('file', 'application/pdf', '%PDF-1.4 fake')]);
  const db = h.engine.ctx.db;
  await waitFor('that read has passed', () => h.engine.ctx.messages.snippetTodo(row('file').folderId, 5).length === 0);
  await new Promise((r) => setTimeout(r, 300));
  // As an older version left them.
  db.prepare("UPDATE message SET snippet = ?, snippet_checked = 1 WHERE subject IN ('near', 'far', 'html')").run(`Example Bank ${pad(100)}`.slice(0, 200));
  db.prepare("DELETE FROM kv WHERE k LIKE 'snippet_repair%' OR k LIKE 'snippet_codes%'").run();
  h.engine.restartSnippetRepair();
  await waitFor('read again', () => ['near', 'far', 'html'].every((s) => row(s).snippet === MAILS[s]!.want));
  expect(server!.mailbox('INBOX').messages.some((m) => m.flags.includes('\\Seen'))).toBe(false);
});

/** The app starts again with previews as an older version left them. */
function oldPreviews(h: Harness, subjects: string[]): void {
  const db = h.engine.ctx.db;
  for (const s of subjects) db.prepare('UPDATE message SET snippet = ?, snippet_checked = 1 WHERE subject = ?').run(`Example Bank ${pad(100)}`.slice(0, 200), s);
  db.prepare("DELETE FROM kv WHERE k LIKE 'snippet_repair%' OR k LIKE 'snippet_codes%'").run();
  h.engine.restartSnippetRepair();
}
const repaired = (h: Harness) =>
  waitFor('repaired', () => h.engine.ctx.db.prepare("SELECT 1 FROM kv WHERE k = 'snippet_codes_done'").get() !== undefined);
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

it('a folder that is never synced: the preview keeps its words', async () => {
  const { h, row } = await boot();
  await settle();
  const { account_id } = h.engine.ctx.folders.row(row('near').folderId)!;
  const db = h.engine.ctx.db;
  // As mail that a search on the server found in a folder we do not sync.
  db.prepare("INSERT INTO folder (account_id, path, name, role) VALUES (?, 'Never', 'Never', 'all')").run(account_id);
  db.prepare("UPDATE message SET folder_id = (SELECT id FROM folder WHERE path = 'Never') WHERE subject = 'near'").run();
  oldPreviews(h, ['near']);
  await repaired(h);
  await settle();
  expect(db.prepare("SELECT snippet FROM message WHERE subject = 'near'").get()).toEqual({ snippet: 'Example Bank' });
});

it('offline: the preview keeps its words, and gets the real text when the account is back', async () => {
  const { h, row } = await boot();
  await settle();
  await h.engine.handle('system.networkChanged', { online: false });
  await waitFor('offline', () => h.engine.sessions.statuses()[0]?.state === 'offline');
  oldPreviews(h, ['near', 'far']);
  await repaired(h);
  expect([row('near').snippet, row('far').snippet]).toEqual(['Example Bank', 'Example Bank']);
  await h.engine.handle('system.networkChanged', { online: true });
  await waitFor('read again', () => ['near', 'far'].every((s) => row(s).snippet === MAILS[s]!.want));
});

it('the server refuses to give the text again: the words stay, and it is asked once', async () => {
  const { h, row } = await boot();
  await settle();
  let asked = 0;
  server!.raw.commandChecks.push((_c, p) => void (/FETCH/i.test(p.command ?? '') && asked++));
  server!.rejectCommands(['UID FETCH']);
  oldPreviews(h, ['near', 'far']);
  await waitFor('asked', () => asked > 0);
  await settle();
  expect([row('near').snippet, row('far').snippet]).toEqual(['Example Bank', 'Example Bank']);
  const before = asked;
  h.engine.sessions.readSnippetsAgain(); // what every new connection does
  await settle();
  expect(asked).toBe(before);
});

for (const how of ['refused', 'cut'] as const) {
  it(`only the read of the text is ${how}: the words stay${how === 'cut' ? ', and the next connection reads it' : ', and it is asked once'}`, async () => {
    const { h, row } = await boot();
    await settle();
    let asked = 0;
    let trouble = true;
    server!.raw.commandChecks.push((conn, p) => {
      if (!/FETCH/i.test(p.command ?? '') || !/"BODY\.PEEK/i.test(JSON.stringify(p.attributes ?? []))) return undefined;
      asked++;
      if (!trouble) return undefined;
      if (how === 'refused') return { command: 'NO', text: 'Permission denied' };
      conn.socket?.destroy();
      return undefined;
    });
    oldPreviews(h, ['near']);
    await waitFor('asked', () => asked > 0);
    await settle();
    expect(row('near').snippet).toBe('Example Bank');
    trouble = false;
    const before = asked;
    h.engine.sessions.readSnippetsAgain(); // what every new connection does
    if (how === 'cut') await waitFor('read', () => row('near').snippet === MAILS['near']!.want);
    else {
      await settle();
      expect(asked).toBe(before);
    }
  });
}

it('the backfill forgets the notes of mail that is gone', async () => {
  const { h } = await boot();
  await settle();
  const db = h.engine.ctx.db;
  db.prepare("INSERT INTO kv (k, v) VALUES ('snippet_again:999999', '1')").run();
  h.engine.sessions.readSnippetsAgain();
  await waitFor('forgotten', () => db.prepare("SELECT 1 FROM kv WHERE k LIKE 'snippet_again:%'").get() === undefined);
});
