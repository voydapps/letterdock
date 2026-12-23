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
