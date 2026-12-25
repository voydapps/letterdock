// One-time repair of the list snippets of downloaded mail. It builds the snippet again from the stored
// body, with the same rules as for new mail: the real text part, else our own text from the HTML.
//   v2 (0.6.16), v3 (0.6.17): snippets that show code or start with a web address.
//   v4: opening a mail replaced a good snippet by one from the parser's text ("BIG NEWS [data:image/png...").
//   codes (0.8): text with HTML codes in it ("Name &zwnj; &zwnj; ..."). Only this step also looks at mail
//   whose body was never downloaded: its snippet is cleaned. When padding hid the text, the few words in
//   front of it stay in the list, and the snippet backfill reads that mail once more if its folder is synced.
// Works for a few milliseconds at a time with a pause in between, so a 50k mailbox is never blocked;
// progress is kept in the kv table, so a restart continues where it stopped.
import { promisify } from 'node:util';
import { inflate as inflateCb } from 'node:zlib';
import type { EngineContext } from '../context';
import { decodeText, dropCutCode, isPadded, makeSnippet, PREVIEW_CHARS, PREVIEW_INPUT_CHARS } from './bodyUtils';
import { ownTextPart } from './fallbackBody';

const inflate = promisify(inflateCb);
const PAGE = 50;
const WORK_MS = 20;
const PAUSE_MS = 15;
const KEY = 'snippet_repair_id_v4';
const DONE = 'snippet_repair_done_v4';
const CODES_KEY = 'snippet_codes_id';
const CODES_DONE = 'snippet_codes_done';
/** Rows of the message table that one step of the codes repair looks through. */
const CODES_SPAN = 1000;

export function getKv(ctx: EngineContext, key: string): string | null {
  const r = ctx.db.prepare('SELECT v FROM kv WHERE k = ?').get(key) as { v: string } | undefined;
  return r?.v ?? null;
}
export function setKv(ctx: EngineContext, key: string, value: string): void {
  ctx.db
    .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(key, value);
}

interface Row {
  id: number;
  folderId: number;
  snippet: string;
}

/**
 * Is this stored text one that the mail parser made from the HTML (before 0.7), not a part of the mail?
 * `source`: the raw message, when it is stored.
 */
function isGeneratedText(text: string, html: string, source: Uint8Array | null): boolean {
  const start = (s: string | null, h: string | null) => makeSnippet(s, h).slice(0, 40);
  if (source) {
    const own = ownTextPart(source);
    if (own === null) return true;
    // (Else the text that the parser made can stand before it: a mailing list adds its footer as a text part.)
    if (own !== undefined && start(own, null) === start(text, null)) return false;
  }
  if (/\[data:[a-z]+\//i.test(text.slice(0, PREVIEW_INPUT_CHARS))) return true;
  // The same words, but some in capitals (headings).
  const a = start(text, null);
  const b = start(null, html);
  return a !== b && a.toLowerCase() === b.toLowerCase();
}

export class SnippetRepair {
  private stopped = false;
  private wake: (() => void) | null = null;
  private finished: Promise<void> = Promise.resolve();
  private changed: Row[] = [];

  constructor(
    private readonly ctx: EngineContext,
    /** Some previews are to be read again: the backfill must do it, also when it already ran. */
    private readonly onReadAgain: () => void = () => undefined,
  ) {}

  /** `delayMs`: the start of the app and the first list go first. */
  start(delayMs = 0): void {
    this.stopped = false;
    if (getKv(this.ctx, CODES_DONE) === '1' && getKv(this.ctx, DONE) === '1') return;
    this.finished = this.run(delayMs).catch((e: unknown) => {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'snippet repair failed');
    });
  }

  private async run(delayMs: number): Promise<void> {
    await this.pause(delayMs);
    if (this.stopped) return;
    if (getKv(this.ctx, CODES_DONE) !== '1') await this.repairCodes();
    if (!this.stopped && getKv(this.ctx, DONE) !== '1') await this.repairBodies();
  }

  private async repairBodies(): Promise<void> {
    while (!this.stopped) {
      const rows = this.ctx.messages.snippetRepairRows(Number(getKv(this.ctx, KEY) ?? '0'), PAGE);
      if (rows.length === 0) {
        setKv(this.ctx, DONE, '1');
        return;
      }
      if (!(await this.each(rows, (r) => this.fromBody(r, KEY)))) return;
    }
  }

  /** Walks over all rows, a fixed number at a time: a long stretch without a match is not one long query. */
  private async repairCodes(): Promise<void> {
    let readAgain = false;
    while (!this.stopped) {
      const { last, rows } = this.ctx.messages.codedSnippetRows(Number(getKv(this.ctx, CODES_KEY) ?? '0'), CODES_SPAN);
      if (last === null) {
        setKv(this.ctx, CODES_DONE, '1');
        break;
      }
      const all = await this.each(
        rows.filter((r) => decodeText(r.snippet) !== r.snippet),
        async (r) => {
          if (r.cached) return this.fromBody(r, CODES_KEY);
          setKv(this.ctx, CODES_KEY, String(r.id));
          // Padding hid the text: ask the server again, and keep the words until it answers (the folder may never
          // be synced, or the account is offline). Else the text is there, only with codes in it.
          const again = r.canAsk && isPadded(r.snippet);
          const snippet = makeSnippet(r.snippet.length < PREVIEW_CHARS ? r.snippet : dropCutCode(r.snippet), null);
          this.ctx.messages.rewriteBareSnippet(r.id, snippet, again);
          this.changed.push(r);
          readAgain ||= again;
          return true;
        },
      );
      if (!all) break;
      setKv(this.ctx, CODES_KEY, String(last));
    }
    if (readAgain) this.onReadAgain();
  }

  /** Runs `work` for the rows, with pauses. False: we were stopped (`work` answers false then). */
  private async each<T extends Row>(rows: T[], work: (r: T) => Promise<boolean>): Promise<boolean> {
    let since = performance.now();
    for (const r of rows) {
      if (!(await work(r))) return false;
      if (performance.now() - since >= WORK_MS) {
        this.tell();
        await this.pause(PAUSE_MS);
        if (this.stopped) return false;
        since = performance.now();
      }
    }
    this.tell();
    await this.pause(PAUSE_MS);
    return !this.stopped;
  }

  private tell(): void {
    if (this.changed.length > 0) {
      this.ctx.hub.changed({ folderIds: [...new Set(this.changed.map((c) => c.folderId))], updated: this.changed.map((c) => c.id) });
    }
    this.changed = [];
  }

  /** Makes the snippet of a downloaded message again. False: we were stopped. */
  private async fromBody(r: Row, key: string): Promise<boolean> {
    const body = this.ctx.messages.getBody(r.id);
    // The raw source tells whether the stored text is a part of the mail.
    const z = body?.html && body.text?.trim() ? this.ctx.messages.getRawZ(r.id) : null;
    const source = z ? await inflate(z).catch(() => null) : null;
    if (this.stopped) return false; // the database may be closed; the next start goes on with this message
    // Written before the work: if this message stops the engine, the next start goes on after it.
    setKv(this.ctx, key, String(r.id));
    if (!body) return true;
    const own = body.html && body.text?.trim() && isGeneratedText(body.text, body.html, source) ? null : body.text;
    const snippet = makeSnippet(own, body.html);
    if (snippet && snippet !== r.snippet) {
      this.ctx.messages.rewriteSnippets([{ id: r.id, snippet }]);
      this.changed.push(r);
    }
    return true;
  }

  private pause(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
      this.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  /** Resolves when every broken snippet is repaired (test hook). */
  whenDone(): Promise<void> {
    return this.finished;
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }
}
