// In-process IMAP server for engine integration tests (ARCHITECTURE section 10).
// Built on hoodiecrow-imap (a strict, maintained IMAP test server). Speaks real IMAP over a
// real TLS socket on 127.0.0.1:<random port>, using hoodiecrow's bundled self-signed
// certificate, which the engine is told to trust through the test-only `imapTrustedCa` option.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { ImapFlow } from 'imapflow';
import hoodiecrow, {
  type CommandHandler,
  type HoodiecrowConnection,
  type HoodiecrowMailbox,
  type HoodiecrowServer,
} from 'hoodiecrow-imap';
import { reportSource, step } from './stuckReport';

export const TEST_USER = 'testuser';
export const TEST_PASSWORD = 'testpass';
export const TEST_EMAIL_USER = 'me@example.com';
export const TEST_TOKEN = 'testtoken';

const require_ = createRequire(import.meta.url);
const CA_PEM = readFileSync(
  join(dirname(require_.resolve('hoodiecrow-imap/package.json')), 'cert', 'server.crt'),
  'utf8',
);

export interface SeedMessage {
  raw: string;
  flags?: string[];
  internaldate?: Date;
  /** Gmail conversation id (X-GM-THRID). Needs the 'X-GM-EXT-1' plugin. */
  gmThrid?: string;
}

export interface FakeImapOptions {
  /** Hoodiecrow plugins; defaults to a typical modern server (IDLE, CONDSTORE, MOVE, ...). */
  plugins?: string[];
  inbox?: SeedMessage[];
  /** Seed messages per folder path. A name that is not in the default layout is a folder of the user. */
  folders?: Record<string, SeedMessage[]>;
  /** Adds a top-level "All Mail" folder with the \All special use (Gmail-like layout). */
  gmailLayout?: boolean;
  /** Leave these folders out of the default layout (e.g. ['Archive'] = a server without Archive). */
  omitFolders?: string[];
}

export const DEFAULT_PLUGINS = [
  'AUTH-PLAIN',
  'XOAUTH2',
  'SASL-IR',
  'ENABLE',
  'IDLE',
  'CONDSTORE',
  'SPECIAL-USE',
  'CREATE-SPECIAL-USE',
  'MOVE',
  'UIDPLUS',
  'UNSELECT',
  'NAMESPACE',
  'LIST-EXTENDED',
];

/** A Gmail-like server: also offers X-GM-EXT-1 (X-GM-MSGID, X-GM-THRID, labels). */
export const PLUGINS_GMAIL = [...DEFAULT_PLUGINS, 'X-GM-EXT-1'];

/** Plugins for a server without CONDSTORE (forces the full flag-fetch path). */
export const PLUGINS_NO_CONDSTORE = DEFAULT_PLUGINS.filter((p) => p !== 'CONDSTORE');

export interface RawMessageOpts {
  subject: string;
  from?: string;
  to?: string;
  date?: Date;
  messageId?: string;
  text?: string;
  cc?: string;
  inReplyTo?: string;
  references?: string;
  /** Adds a small PDF attachment. */
  attachment?: boolean;
}

export function rawMessage(o: RawMessageOpts): string {
  const id = o.messageId ?? `<${Math.random().toString(36).slice(2)}@fake.test>`;
  const head = [
    `From: ${o.from ?? 'Alice <alice@example.com>'}`,
    `To: ${o.to ?? 'Me <me@example.com>'}`,
    ...(o.cc ? [`Cc: ${o.cc}`] : []),
    `Subject: ${o.subject}`,
    `Date: ${(o.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${id}`,
    ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`] : []),
    ...(o.references ? [`References: ${o.references}`] : []),
    'MIME-Version: 1.0',
  ];
  if (o.attachment) {
    const b = 'ATT-BOUNDARY';
    return [
      ...head,
      `Content-Type: multipart/mixed; boundary="${b}"`,
      '',
      `--${b}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      o.text ?? 'Hello from the fake server.',
      `--${b}`,
      'Content-Type: application/pdf; name="doc.pdf"',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="doc.pdf"',
      '',
      Buffer.from(PDF_TEXT).toString('base64'),
      `--${b}--`,
      '',
    ].join('\r\n');
  }
  return [
    ...head,
    'Content-Type: text/plain; charset=utf-8',
    '',
    o.text ?? 'Hello from the fake server.',
    '',
  ].join('\r\n');
}

// 1x1 transparent PNG.
export const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
export const PDF_TEXT = '%PDF-1.4 fake pdf body';

/** multipart/mixed: (multipart/related: html + inline cid image) + a PDF attachment. */
export function rawWithAttachments(subject: string): string {
  const b1 = 'MIXED-BOUNDARY';
  const b2 = 'RELATED-BOUNDARY';
  return [
    'From: Bob <bob@example.com>',
    'To: Me <me@example.com>',
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    'Message-ID: <attach-1@fake.test>',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${b1}"`,
    '',
    `--${b1}`,
    `Content-Type: multipart/related; boundary="${b2}"`,
    '',
    `--${b2}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><body><p>See the picture:</p><img src="cid:logo123"></body></html>',
    `--${b2}`,
    'Content-Type: image/png; name="logo.png"',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <logo123>',
    'Content-Disposition: inline; filename="logo.png"',
    '',
    PNG_BASE64,
    `--${b2}--`,
    `--${b1}`,
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="report.pdf"',
    '',
    Buffer.from(PDF_TEXT).toString('base64'),
    `--${b1}--`,
    '',
  ].join('\r\n');
}

function buildStorage(o: FakeImapOptions): Record<string, unknown> {
  const seed = (list: SeedMessage[] = []) => ({
    messages: list.map((m) => ({
      raw: m.raw,
      flags: m.flags ?? [],
      internaldate: m.internaldate ?? new Date(),
      ...(m.gmThrid ? { 'X-GM-THRID': m.gmThrid } : {}),
    })),
  });
  const f = (special: string | null, extra: SeedMessage[] = []) => ({
    ...(special ? { 'special-use': special } : {}),
    ...seed(extra),
  });
  const extra = o.folders ?? {};
  const all: Record<string, unknown> = {
    Sent: f('\\Sent', extra['Sent']),
    Drafts: f('\\Drafts', extra['Drafts']),
    Trash: f('\\Trash', extra['Trash']),
    Junk: f('\\Junk', extra['Junk']),
    Archive: f('\\Archive', extra['Archive']),
    Projects: f(null, extra['Projects']),
  };
  for (const [name, list] of Object.entries(extra)) if (!all[name] && name !== 'All Mail') all[name] = f(null, list);
  for (const name of o.omitFolders ?? []) delete all[name];
  return {
    INBOX: seed(o.inbox),
    '': {
      separator: '/',
      folders: {
        ...all,
        ...(o.gmailLayout ? { 'All Mail': f('\\All', extra['All Mail']) } : {}),
      },
    },
  };
}

export interface FakeImapServer {
  host: string;
  port: number;
  /** PEM of the server certificate; pass as `imapTrustedCa`. */
  ca: string;
  raw: HoodiecrowServer;
  mailbox(path: string): HoodiecrowMailbox;
  /** Deliver a message as if it arrived from outside (wakes IDLE clients). Returns its UID. */
  deliver(path: string, msg: SeedMessage): number;
  /** Run commands on a separate, real IMAP connection (an "external" mail client). */
  withClient<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T>;
  /** External client sets/removes flags on a UID. */
  setFlags(path: string, uid: number, opts: { add?: string[]; remove?: string[] }): Promise<void>;
  /** External client deletes (flag + expunge) a UID. */
  expunge(path: string, uid: number): Promise<void>;
  /** Give a mailbox a new UIDVALIDITY and renumber its UIDs from 1, as a rebuilt mailbox would. */
  resetMailbox(path: string, messages: SeedMessage[]): void;
  /** Kill every open client socket without a goodbye. */
  dropConnections(): void;
  /** Cut the connection when one of these commands arrives (until `allowCommands()`). */
  dropOnCommands(commands: string[]): void;
  /**
   * The server does the work of the next `times` uses of these commands, but the connection breaks before
   * the client gets an answer.
   */
  loseAnswers(commands: string[], times?: number): void;
  /** UID MOVE says OK, but this message of the mailbox stays where it is. */
  keepOnMove(path: string, uid: number): void;
  /** Make the server answer these commands (e.g. "UID MOVE") with NO until `allowCommands()`. */
  rejectCommands(commands: string[], text?: string): void;
  /**
   * Answer the next `times` uses of these commands with NO (Gmail-like: with an optional response
   * code such as UNAVAILABLE or TRYCREATE), then behave normally again. `before` runs first, e.g. to
   * remove a message "behind the client's back". `when` limits it to some uses (e.g. one target folder).
   */
  rejectNext(
    commands: string[],
    o?: { times?: number; text?: string; code?: string; before?: () => void; when?: (parsed: { attributes?: { value?: unknown }[] }) => boolean },
  ): void;
  /** Answer every FETCH of headers that covers this UID (in any mailbox) with NO, until `allowCommands()`. */
  refuseMail(uid: number, o?: { code?: string; text?: string }): void;
  /** Leave this answer to SELECT out from now on ('UIDVALIDITY', 'UIDNEXT'). */
  leaveOut(code: string): void;
  /**
   * Hold these commands: the server does the work (it keeps the message) only when the returned
   * function is called, and only then answers. For tests that need a command "in flight".
   * `held()` is the number of commands that wait now. `when` limits it to some uses (e.g. one mailbox);
   * the first attribute of APPEND is the mailbox name.
   */
  holdCommands(
    commands: string[],
    when?: (parsed: { attributes?: { value?: unknown }[] }) => boolean,
  ): { release(): void; held(): number };
  allowCommands(): void;
  /**
   * Asked at every login (PLAIN and XOAUTH2): return an answer to refuse it, or null to let the normal
   * password check decide. Stays until it is replaced.
   */
  onLogin(fn: () => { code?: string; text: string; status?: 'NO' | 'BAD' } | null): void;
  /** Login commands received so far. */
  loginCount(): number;
  connectionCount(): number;
  close(): Promise<void>;
}

/** The last lines of every connection, for the report of a test that hangs. */
function wireLog(server: HoodiecrowServer): () => string {
  const KEEP = 150;
  const start = Date.now();
  const names = new WeakMap<HoodiecrowConnection, string>();
  // Only kept here; made into text when a report is asked for.
  const lines: { at: number; name: string; dir: '>' | '<'; l: { tag?: string; command?: string; attributes?: unknown } }[] = [];
  let conns = 0;
  const note = (c: HoodiecrowConnection, dir: '>' | '<', l: (typeof lines)[number]['l']) => {
    let name = names.get(c);
    if (!name) names.set(c, (name = `c${++conns}`));
    lines.push({ at: Date.now() - start, name, dir, l });
    if (lines.length > KEEP) lines.shift();
  };
  const values = (a: unknown): string =>
    Array.isArray(a) ? a.map(values).join(' ') : String((a as { value?: unknown } | null)?.value ?? (typeof a === 'object' ? '' : a)).slice(0, 60);
  const text = ({ at, name, dir, l }: (typeof lines)[number]) => {
    // (No arguments of a login, and no text of a mail.)
    const rest = l.attributes && !/^(AUTH|LOGIN)/i.test(l.command ?? '') ? values(l.attributes) : '';
    return `  ${String(at).padStart(6)} ${name} ${dir} ${l.tag} ${l.command ?? ''} ${rest}`.slice(0, 220);
  };
  server.commandChecks.push((c, parsed) => {
    note(c, '>', parsed);
    return undefined;
  });
  server.outputHandlers.push((c, response) => {
    const r = response as { tag?: string; command?: string; attributes?: unknown };
    if (r.tag === '*' && /^(OK|FLAGS|LIST|CAPABILITY)$/.test(r.command ?? '')) return; // the same every time
    note(c, '<', r);
  });
  return () => {
    const boxes = Object.entries(server.folderCache)
      .filter(([, m]) => m.messages?.length)
      .map(([path, m]) => `  ${path}: ${m.messages.map((x) => `${x.uid} ${/^Message-ID:\s*(\S+)/im.exec(String(x.raw))?.[1] ?? '-'}`).join(', ')}`);
    return ['IMAP server, mail:', ...boxes, `IMAP server, last ${lines.length} lines of ${server.connections.size} open connections:`, ...lines.map(text)].join('\n');
  };
}

export async function startFakeImap(opts: FakeImapOptions = {}): Promise<FakeImapServer> {
  const server = hoodiecrow({
    plugins: opts.plugins ?? DEFAULT_PLUGINS,
    storage: buildStorage(opts),
    secureConnection: true,
    users: {
      [TEST_USER]: { password: TEST_PASSWORD, xoauth2: { accessToken: TEST_TOKEN } },
      // Providers like Gmail log in with the full address.
      [TEST_EMAIL_USER]: { password: TEST_PASSWORD, xoauth2: { accessToken: TEST_TOKEN } },
    },
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;

  let logins = 0;
  let loginAnswer: Parameters<FakeImapServer['onLogin']>[0] = () => null;
  for (const key of ['AUTHENTICATE PLAIN', 'AUTHENTICATE XOAUTH2']) {
    const check = server.getCommandHandler(key);
    if (!check) continue;
    server.setCommandHandler(key, (conn, parsed, data, callback) => {
      logins++;
      const no = loginAnswer();
      if (!no) return check(conn, parsed, data, callback);
      const section = no.code ? [{ type: 'SECTION', section: [{ type: 'ATOM', value: no.code }] }] : [];
      conn.send(
        { tag: parsed.tag, command: no.status ?? 'NO', attributes: [...section, { type: 'TEXT', value: no.text }] },
        'LOGIN REFUSED',
        parsed,
        data,
      );
      callback();
    });
  }

  const forget = reportSource(wireLog(server));
  const originals = new Map<string, CommandHandler | false>();

  const mailbox = (path: string): HoodiecrowMailbox => {
    const m = server.getMailbox(path);
    if (!m) throw new Error(`fake server has no mailbox ${path}`);
    return m;
  };

  const withClient = async <T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> => {
    const c = new ImapFlow({
      host: '127.0.0.1',
      port,
      secure: true,
      auth: { user: TEST_USER, pass: TEST_PASSWORD },
      logger: false,
      tls: { ca: CA_PEM },
    });
    c.on('error', () => undefined);
    await step('other mail client: connect', c.connect());
    try {
      return await step('other mail client: work', fn(c));
    } finally {
      await step('other mail client: logout', c.logout().catch(() => c.close()));
    }
  };

  const fake: FakeImapServer = {
    host: '127.0.0.1',
    port,
    ca: CA_PEM,
    raw: server,
    mailbox,
    deliver(path, msg) {
      const { message } = server.appendMessage(
        path,
        msg.flags ?? [],
        msg.internaldate ?? new Date(),
        msg.raw,
        false,
        msg.gmThrid ? { 'X-GM-THRID': msg.gmThrid } : undefined,
      );
      return message.uid;
    },
    withClient,
    async setFlags(path, uid, o) {
      await withClient(async (c) => {
        const lock = await c.getMailboxLock(path);
        try {
          if (o.add?.length) await c.messageFlagsAdd(String(uid), o.add, { uid: true });
          if (o.remove?.length) await c.messageFlagsRemove(String(uid), o.remove, { uid: true });
        } finally {
          lock.release();
        }
      });
    },
    async expunge(path, uid) {
      await withClient(async (c) => {
        const lock = await c.getMailboxLock(path);
        try {
          await c.messageDelete(String(uid), { uid: true });
        } finally {
          lock.release();
        }
      });
    },
    resetMailbox(path, messages) {
      const m = mailbox(path);
      m.uidvalidity += 1000;
      m.messages.length = 0;
      m.uidnext = 1;
      for (const msg of messages) {
        server.appendMessage(m, msg.flags ?? [], msg.internaldate ?? new Date(), msg.raw);
      }
    },
    rejectCommands(commands, text = 'Permission denied') {
      for (const name of commands) {
        const key = name.toUpperCase();
        if (!originals.has(key)) originals.set(key, server.getCommandHandler(key));
        server.setCommandHandler(key, (conn, parsed, data, callback) => {
          conn.send(
            { tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: text }] },
            `${key} REJECTED`,
            parsed,
            data,
          );
          callback();
        });
      }
    },
    rejectNext(commands, o = {}) {
      let left = o.times ?? 1;
      for (const name of commands) {
        const key = name.toUpperCase();
        if (!originals.has(key)) originals.set(key, server.getCommandHandler(key));
        const original = originals.get(key);
        server.setCommandHandler(key, (conn, parsed, data, callback) => {
          const other = o.when && !o.when(parsed as { attributes?: { value?: unknown }[] });
          if ((left <= 0 || other) && original) return original(conn, parsed, data, callback);
          left--;
          o.before?.();
          conn.send(
            {
              tag: parsed.tag,
              command: 'NO',
              attributes: [
                ...(o.code
                  ? [{ type: 'SECTION', section: [{ type: 'ATOM', value: o.code }] }]
                  : []),
                { type: 'TEXT', value: o.text ?? 'Some messages no longer exist.' },
              ],
            },
            `${key} REJECTED`,
            parsed,
            data,
          );
          callback();
        });
      }
    },
    refuseMail(uid, o) {
      const covers = (p: string) => {
        const [a, b] = p.split(':').map((x) => (x === '*' ? Infinity : Number(x)));
        return uid >= a! && uid <= (b ?? a!);
      };
      fake.rejectNext(['UID FETCH'], {
        ...o,
        times: Infinity,
        when: (c) => JSON.stringify(c.attributes).includes('ENVELOPE') && String(c.attributes?.[0]?.value).split(',').some(covers),
      });
    },
    leaveOut(code) {
      server.outputHandlers.unshift((_, response) => {
        const a = (response as { attributes?: { section?: { value?: string }[] }[] }).attributes?.[0]?.section?.[0];
        if (a?.value === code) a.value = 'X-NOTHING';
      });
    },
    holdCommands(commands, when) {
      const waiting: (() => void)[] = [];
      for (const name of commands) {
        const key = name.toUpperCase();
        if (!originals.has(key)) originals.set(key, server.getCommandHandler(key));
        const original = originals.get(key);
        server.setCommandHandler(key, (conn, parsed, data, callback) => {
          if (!original) return callback();
          if (when && !when(parsed as { attributes?: { value?: unknown }[] })) return original(conn, parsed, data, callback);
          waiting.push(() => original(conn, parsed, data, callback));
        });
      }
      return {
        held: () => waiting.length,
        release() {
          for (const [key, handler] of originals) {
            if (handler && commands.some((c) => c.toUpperCase() === key)) server.setCommandHandler(key, handler);
          }
          for (const k of commands) originals.delete(k.toUpperCase());
          for (const run of waiting.splice(0)) run();
        },
      };
    },
    dropOnCommands(commands) {
      for (const name of commands) {
        const key = name.toUpperCase();
        if (!originals.has(key)) originals.set(key, server.getCommandHandler(key));
        server.setCommandHandler(key, (conn) => {
          conn.socket?.destroy();
        });
      }
    },
    keepOnMove(path, uid) {
      const original = server.getCommandHandler('UID MOVE');
      originals.set('UID MOVE', original);
      server.setCommandHandler('UID MOVE', (conn, parsed, data, callback) => {
        if (!original) return callback();
        const m = mailbox(path);
        const kept = m.messages.find((x) => x.uid === uid);
        if (kept) m.messages.splice(m.messages.indexOf(kept), 1);
        original(conn, parsed, data, () => {
          if (kept) m.messages.splice(m.messages.filter((x) => x.uid < uid).length, 0, kept);
          callback();
        });
      });
    },
    loseAnswers(commands, times = 1) {
      let left = times;
      for (const name of commands) {
        const key = name.toUpperCase();
        if (!originals.has(key)) originals.set(key, server.getCommandHandler(key));
        const original = originals.get(key);
        server.setCommandHandler(key, (conn, parsed, data, callback) => {
          if (!original) return callback();
          if (left <= 0) return original(conn, parsed, data, callback);
          left--;
          conn.send = () => undefined;
          original(conn, parsed, data, () => conn.socket?.destroy());
        });
      }
    },
    allowCommands() {
      for (const [key, handler] of originals) {
        if (handler) server.setCommandHandler(key, handler);
      }
      originals.clear();
    },
    dropConnections() {
      for (const conn of [...server.connections]) conn.socket?.destroy();
    },
    onLogin: (fn) => {
      loginAnswer = fn;
    },
    loginCount: () => logins,
    connectionCount: () => server.connections.size,
    close: () => {
      forget();
      return step('IMAP server: close', new Promise<void>((res) => server.close(() => res())));
    },
  };
  return fake;
}
