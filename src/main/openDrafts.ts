// Which compose window shows which draft. A draft is open once: two windows with the same draft could each send it,
// and the one that saves last would win. Kept free of Electron imports so it can be unit tested.
import type { PrepareComposeReq } from '../shared/ipc';

/** Longest wait for the engine to say which draft a row of the list is, before the window opens anyway. */
export const ASK_LIMIT_MS = 500;

export interface DraftWindow {
  isDestroyed(): boolean;
}

export interface DraftWindowActions<W> {
  /** Opens a window for the request (and calls `opened` for it). */
  create(req: PrepareComposeReq): void;
  /** Brings a window to the front. */
  focus(w: W): void;
  /** Asks the engine which draft this row of the list is now. null: one that was not opened before, or none. */
  draftOfRow(messageId: number): Promise<string | null>;
  /** The app is closing: open nothing. */
  leaving(): boolean;
}

export class OpenDrafts<W extends DraftWindow> {
  /** `shown`: the window has the text of its draft. */
  private readonly windows = new Map<W, { draftId?: string; rowId?: number; shown?: boolean }>();

  /**
   * Opens the draft, or brings the window that shows it to the front.
   * A row number says nothing about the windows whose draft is known (it may belong to another draft by now), so
   * with another window open the engine is asked first, and no window is made that has to go again at once.
   * Without an answer the window opens as always: `prepared` still finds a draft that is open twice.
   * The promise (only when the engine is asked) fails when no window could be opened: the caller must handle that.
   */
  open(req: PrepareComposeReq, d: DraftWindowActions<W>, limitMs = ASK_LIMIT_MS): void | Promise<void> {
    if (d.leaving()) return;
    const known = this.find(req);
    if (known) return d.focus(known);
    if (req.draftId !== undefined || req.draftMessageId === undefined || !this.anyDraft()) return d.create(req);
    return within(d.draftOfRow(req.draftMessageId), limitMs).then((draftId) => {
      if (d.leaving()) return;
      // (Look again: the same row can have been clicked twice, and windows close meanwhile.)
      const w = this.find(req) ?? (draftId === null ? null : this.find({ mode: 'new', draftId }));
      if (w) d.focus(w);
      else d.create(req);
    });
  }

  /** Is there a window whose draft is known or will be? */
  private anyDraft(): boolean {
    return [...this.windows].some(([w, d]) => !w.isDestroyed() && (d.draftId !== undefined || d.rowId !== undefined));
  }

  /** The window that shows the draft of this request already. */
  find(req: PrepareComposeReq): W | null {
    for (const [w, d] of this.windows) {
      if (w.isDestroyed()) continue;
      if (req.draftId !== undefined ? d.draftId === req.draftId : req.draftMessageId !== undefined && d.rowId === req.draftMessageId) return w;
    }
    return null;
  }

  opened(w: W, req: PrepareComposeReq): void {
    // (The number of a row in the list: only until the engine says which draft that is. It can be another mail later.)
    this.windows.set(w, req.draftId !== undefined ? { draftId: req.draftId } : { rowId: req.draftMessageId });
  }

  closed(w: W): void {
    this.windows.delete(w);
  }

  /** The engine gave this window its draft. Returns the window that shows it already: then this one is not needed. */
  prepared(w: W, draftId: string): W | null {
    if (!this.windows.has(w)) return null;
    this.windows.delete(w);
    const other = this.find({ mode: 'new', draftId });
    if (!other) this.windows.set(w, { draftId, shown: true });
    return other;
  }

  /** This window got no draft and shows an error. It must not keep a draft from opening: the next try gets a new window. */
  failed(w: W): void {
    // (A window that has its draft keeps it, whatever it asks later.)
    const d = this.windows.get(w);
    if (d && !d.shown) this.windows.set(w, {});
  }
}

/** The answer, or null when it fails or takes too long. */
async function within(p: Promise<string | null>, ms: number): Promise<string | null> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    t = setTimeout(() => r(null), ms);
  });
  try {
    return await Promise.race([p, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}
