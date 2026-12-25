// One-time repair of the search words and the list snippets of downloaded mail (after 0.9.1): words of two table cells
// stood there as one word, parts of one word as two, and words that are only in the HTML part were missing. Both texts are
// made again from the stored body as for new mail, and written when they differ. Nothing else of a message is touched.
// This is not urgent: it uses a small part of the time, and waits on battery and while the user or a sync is busy.
// The position is kept in the kv table, so no new database version is needed and an older app can still open the file.
import { promisify } from 'node:util';
import { inflate as inflateCb } from 'node:zlib';
import type { EngineContext } from '../context';
import { isCorrupt, noteDbError } from '../db/dbErrors';
import { ftsText, isGeneratedText, makeSnippet } from './bodyUtils';
import { getKv, setKv } from './snippetRepair';

const inflate = promisify(inflateCb);
const PAGE = 50;
/** Work this long, then rest this many times as long. */
const WORK_MS = 10;
const REST = 4;
const LOOK_AGAIN_MS = 2000;
/** After an error of the database (a full disk). */
const RETRY_MS = 10 * 60_000;
/** The windows load their lists again when they hear of new snippets: not more often than this. */
const TELL_EVERY_MS = 10_000;
export const WORDS_KEY = 'index_words_id';
export const WORDS_DONE = 'index_words_done';

const isDbError = (e: unknown): boolean => String((e as { code?: unknown } | null)?.code ?? '').startsWith('SQLITE_');

export class WordsRepair {
  private stopped = false;
  private wake: (() => void) | null = null;
  private finished: Promise<void> = Promise.resolve();
  /** While the source of a message is unpacked: the position before that message. */
  private unfinished: number | null = null;
  /** All messages up to this one are done. */
  private at = 0;
  private changed = new Map<number, number>();
  private told = 0;

  constructor(
    private readonly ctx: EngineContext,
    /** On battery, or there is something better to do. */
    private readonly mustWait: () => boolean = () => false,
    private readonly retryMs = RETRY_MS,
  ) {}

  /** Starts `delayMs` after `first` (the repair of the snippets, which reads the same bodies). */
  start(delayMs = 0, first: Promise<unknown> = Promise.resolve()): void {
    this.stopped = false;
    if (getKv(this.ctx, WORDS_DONE) === '1') return;
    this.finished = first
      .then(() => this.pause(delayMs))
      .then(() => this.run())
      .catch((e: unknown) => this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'the repair of the search words stopped'));
  }

  private async run(): Promise<void> {
    if (this.stopped) return;
    this.at = Number(getKv(this.ctx, WORDS_KEY) ?? '0');
    while (!this.stopped) {
      try {
        return await this.walk();
      } catch (e) {
        noteDbError(e);
        if (!isDbError(e) || isCorrupt(e)) throw e;
        this.ctx.log.warn({ err: String((e as Error).message) }, 'the repair of the search words waits: the database can not be written');
      }
      await this.pause(this.retryMs);
    }
  }

  private async walk(): Promise<void> {
    let worked = 0;
    for (;;) {
      if (!(await this.quiet())) return;
      const ids = this.ctx.messages.idsWithBody(this.at, PAGE);
      if (ids.length === 0) break;
      for (const id of ids) {
        const t = performance.now();
        if (!(await this.one(id, this.at))) return;
        this.at = id;
        worked += performance.now() - t;
        if (worked < WORK_MS) continue;
        await this.pause(worked * REST);
        worked = 0;
        if (!(await this.quiet())) return;
      }
    }
    setKv(this.ctx, WORDS_DONE, '1');
    this.tell(true);
  }

  /** Waits for a good moment. False: we were stopped (the database may be closed). */
  private async quiet(): Promise<boolean> {
    if (!this.stopped) this.tell();
    while (!this.stopped && this.mustWait()) await this.pause(LOOK_AGAIN_MS);
    return !this.stopped;
  }

  /** Repairs one message; `before` is the position before it. False: we were stopped. */
  private async one(id: number, before: number): Promise<boolean> {
    const { ctx } = this;
    try {
      // Written before the work: if this message stops the engine, the next start goes on after it.
      setKv(ctx, WORDS_KEY, String(id));
      const body = ctx.messages.getBody(id);
      if (!body) return true;
      let fix = this.fix(id, body.text, body.html);
      if (fix && body.html && body.text?.trim()) {
        // Before 0.7 the text could be one that the parser made from the HTML: the raw source tells.
        const z = ctx.messages.getRawZ(id);
        this.unfinished = before;
        const source = z ? await inflate(z).catch(() => null) : null;
        this.unfinished = null;
        if (this.stopped) return false;
        const now = ctx.messages.getBody(id); // (it may be gone, or loaded again)
        if (!now) return true;
        fix = this.fix(id, now.html && now.text?.trim() && isGeneratedText(now.text, now.html, source) ? null : now.text, now.html);
      }
      if (!fix) return true;
      ctx.messages.rewriteIndexedText(id, fix.snippet, fix.words);
      if (fix.shown) this.changed.set(id, fix.folderId);
      return true;
    } catch (e) {
      this.unfinished = null;
      if (this.stopped) return false;
      if (isDbError(e)) {
        this.goBack(before);
        throw e;
      }
      ctx.log.warn({ messageId: id, err: String((e as Error)?.message ?? e) }, 'the search words of a message could not be made again');
      return true;
    }
  }

  /** The two texts of a message, or null when the stored ones are the same. */
  private fix(id: number, text: string | null, html: string | null): { folderId: number; snippet: string; words: string; shown: boolean } | null {
    const old = this.ctx.messages.indexedText(id);
    if (!old) return null;
    // (Half a character, at a cut, is stored as another one.)
    const snippet = Buffer.from(makeSnippet(text, html)).toString();
    const words = Buffer.from(ftsText(text, html)).toString();
    const shown = snippet !== old.snippet;
    return shown || snippet !== old.ftsSnippet || words !== old.words ? { folderId: old.folderId, snippet, words, shown } : null;
  }

  private goBack(to: number): void {
    try {
      setKv(this.ctx, WORDS_KEY, String(to));
    } catch {
      /* `at` still knows it; only after a restart one message keeps its old words */
    }
  }

  private tell(now = false): void {
    if (this.changed.size === 0 || (!now && performance.now() - this.told < TELL_EVERY_MS)) return;
    this.told = performance.now();
    this.ctx.hub.changed({ folderIds: [...new Set(this.changed.values())], updated: [...this.changed.keys()] });
    this.changed.clear();
  }

  private pause(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
      this.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  /** Resolves when all is repaired, or the job was stopped (test hook). */
  whenDone(): Promise<void> {
    return this.finished;
  }

  /** Call it before the database is closed. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.unfinished !== null) this.goBack(this.unfinished);
    this.wake?.();
  }
}
