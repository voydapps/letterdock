// One-time repair of the list snippets of downloaded mail. It builds the snippet again from the stored
// body, with the same rules as for new mail: the real text part, else our own text from the HTML.
//   v2 (0.6.16), v3 (0.6.17): snippets that show code or start with a web address.
//   v4: opening a mail replaced a good snippet by one from the parser's text ("BIG NEWS [data:image/png...").
// Mail whose body was never downloaded has its snippet from the header sync (or from migrations 016-018).
// Works for a few milliseconds at a time with a pause in between, so a 50k mailbox is never blocked;
// progress is kept in the kv table, so a restart continues where it stopped.
import { promisify } from 'node:util';
import { inflate as inflateCb } from 'node:zlib';
import type { EngineContext } from '../context';
import { isGeneratedText, makeSnippet } from './bodyUtils';

const inflate = promisify(inflateCb);
const PAGE = 50;
const WORK_MS = 20;
const PAUSE_MS = 15;
const KEY = 'snippet_repair_id_v4';
const DONE = 'snippet_repair_done_v4';

function getKv(ctx: EngineContext, key: string): string | null {
  const r = ctx.db.prepare('SELECT v FROM kv WHERE k = ?').get(key) as { v: string } | undefined;
  return r?.v ?? null;
}
function setKv(ctx: EngineContext, key: string, value: string): void {
  ctx.db
    .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(key, value);
}

export class SnippetRepair {
  private stopped = false;
  private wake: (() => void) | null = null;
  private finished: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: EngineContext) {}

  start(): void {
    this.stopped = false;
    if (getKv(this.ctx, DONE) === '1') return;
    this.finished = this.run().catch((e: unknown) => {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'snippet repair failed');
    });
  }

  private async run(): Promise<void> {
    await this.pause(0);
    while (!this.stopped) {
      const rows = this.ctx.messages.snippetRepairRows(Number(getKv(this.ctx, KEY) ?? '0'), PAGE);
      if (rows.length === 0) {
        setKv(this.ctx, DONE, '1');
        return;
      }
      let since = performance.now();
      let changed: { id: number; folderId: number }[] = [];
      const tell = (): void => {
        if (changed.length > 0) {
          this.ctx.hub.changed({ folderIds: [...new Set(changed.map((c) => c.folderId))], updated: changed.map((c) => c.id) });
        }
        changed = [];
      };
      for (const r of rows) {
        const body = this.ctx.messages.getBody(r.id);
        // The raw source tells whether the stored text is a part of the mail.
        const z = body?.html && body.text?.trim() ? this.ctx.messages.getRawZ(r.id) : null;
        const source = z ? await inflate(z).catch(() => null) : null;
        if (this.stopped) return; // the database may be closed; the next start goes on with this message
        // Written before the work: if this message stops the engine, the next start goes on after it.
        setKv(this.ctx, KEY, String(r.id));
        if (body) {
          const own = body.html && body.text?.trim() && isGeneratedText(body.text, body.html, source) ? null : body.text;
          const snippet = makeSnippet(own, body.html);
          if (snippet !== r.snippet) {
            this.ctx.messages.rewriteSnippets([{ id: r.id, snippet }]);
            changed.push({ id: r.id, folderId: r.folderId });
          }
        }
        if (performance.now() - since >= WORK_MS) {
          tell();
          await this.pause(PAUSE_MS);
          if (this.stopped) return;
          since = performance.now();
        }
      }
      tell();
      await this.pause(PAUSE_MS);
    }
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
