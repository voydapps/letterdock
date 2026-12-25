// One-time repair of the search words and the list snippets of downloaded mail (after 0.9.1): parts of one word stood there
// as two words, and words that are only in the HTML part were missing. Nothing else of a message is touched.
//   The words are made again from both parts as for new mail, and no word that could be found before gets lost.
//   A snippet only changes its spaces. From which part it was made is not looked at again: that would be a guess.
// This is not urgent: it uses a small part of the time, and waits on battery and while the user or a sync is busy.
// The position is kept in the kv table, so no new database version is needed and an older app can still open the file.
import type { EngineContext } from '../context';
import { dbProblemKind, noteDbError } from '../db/dbErrors';
import { ftsText, keepWords, makeSnippet, PREVIEW_CHARS } from './bodyUtils';
import { getKv, setKv } from './snippetRepair';

const PAGE = 50;
/** Work this long, then rest this many times as long. */
const WORK_MS = 10;
const REST = 4;
const LOOK_AGAIN_MS = 2000;
/** While the database can not be written (a full disk). */
const RETRY_MS = 10 * 60_000;
/** A message that can not be read is left out after this many tries ... */
const TRIES = 3;
const NEXT_TRY_MS = 1000;
/** ... and after so many of them, one after the other, it is not the messages: the next start goes on. */
const MAX_BAD = 20;
/** The windows load their lists again when they hear of new snippets: not more often than this. */
const TELL_EVERY_MS = 10_000;
export const WORDS_KEY = 'index_words_id';
export const WORDS_DONE = 'index_words_done';

/** It has nothing to do with the message, and it can end by itself. */
const passes = (e: unknown): boolean => {
  const kind = dbProblemKind(e);
  return kind === 'full' || kind === 'locked' || String((e as { code?: unknown } | null)?.code).startsWith('SQLITE_READONLY');
};

const letters = (s: string): string => s.replace(/\s+/g, '');
/** The same text with other spaces. (With less spaces, more letters fit in a snippet that was cut.) */
function sameLetters(old: string, now: string): boolean {
  const [a, b] = [letters(old), letters(now)];
  return a === b || (old.length >= PREVIEW_CHARS - 1 && b.startsWith(a));
}
/** (Half a character, at a cut, is stored as another one.) */
const asStored = (s: string): string => Buffer.from(s).toString();

export class WordsRepair {
  private stopped = false;
  private wake: (() => void) | null = null;
  private finished: Promise<void> = Promise.resolve();
  /** All messages up to this one are done. */
  private at = 0;
  /** Messages, one after the other, that could not be read. */
  private bad = 0;
  private changed = new Map<number, number>();
  private told = 0;

  constructor(
    private readonly ctx: EngineContext,
    /** On battery, or there is something better to do. */
    private readonly mustWait: () => boolean = () => false,
    private readonly retryMs = RETRY_MS,
  ) {}

  /** Stored mail may have been written by an older version: look at all of it once more. */
  startOver(): void {
    this.ctx.db.prepare('DELETE FROM kv WHERE k IN (?, ?)').run(WORDS_KEY, WORDS_DONE);
  }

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
        if (!passes(e)) throw e;
        this.waits(e);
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
        if (!(await this.tryOne(id))) return;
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

  private waits(e: unknown): void {
    this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'the repair of the search words waits: the database can not be written');
  }

  /** False: we were stopped. */
  private async tryOne(id: number): Promise<boolean> {
    for (let tries = 1; ; tries++) {
      try {
        this.one(id);
        this.bad = 0;
        return true;
      } catch (e) {
        if (passes(e)) {
          this.waits(e);
          try {
            setKv(this.ctx, WORDS_KEY, String(this.at)); // this message again, also after a restart
          } catch {
            /* `at` still knows it; only after a restart one message keeps its old words */
          }
          tries = 0;
          await this.pause(this.retryMs);
        } else {
          // The position stays behind this message: a start that comes before the last try does not begin with it again.
          if (tries === 1) noteDbError(e);
          if (tries >= TRIES) {
            this.ctx.log.warn({ messageId: id, err: String((e as Error)?.message ?? e) }, 'the search words of a message could not be made again');
            if (++this.bad >= MAX_BAD) throw e;
            return true;
          }
          await this.pause(Math.min(NEXT_TRY_MS, this.retryMs));
        }
        if (!(await this.quiet())) return false;
      }
    }
  }

  /** Repairs one message. */
  private one(id: number): void {
    const { messages } = this.ctx;
    // Written before the work: if this message stops the engine, the next start goes on after it.
    setKv(this.ctx, WORDS_KEY, String(id));
    const body = messages.getBody(id);
    const old = body && messages.indexedText(id);
    if (!old) return;
    const words = keepWords(old.words, asStored(ftsText(body.text, body.html)));
    const snippet = this.snippet(old.snippet, body.text, body.html);
    if (words === old.words && snippet === old.snippet && snippet === old.ftsSnippet) return;
    messages.rewriteIndexedText(id, snippet, words);
    if (snippet !== old.snippet) this.changed.set(id, old.folderId);
  }

  /** The stored snippet with the right spaces. It was made from both parts, or (0.7, 0.8) from the HTML alone. */
  private snippet(old: string, text: string | null, html: string | null): string {
    for (const part of text === null ? [null] : [text, null]) {
      const now = asStored(makeSnippet(part, html));
      if (sameLetters(old, now)) return now;
    }
    return old;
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

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.wake?.();
  }
}
