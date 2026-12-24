// Which compose window shows which draft. A draft is open once: two windows with the same draft could each send it,
// and the one that saves last would win. Kept free of Electron imports so it can be unit tested.
import type { PrepareComposeReq } from '../shared/ipc';

export interface DraftWindow {
  isDestroyed(): boolean;
}

export class OpenDrafts<W extends DraftWindow> {
  private readonly windows = new Map<W, { draftId?: string; rowId?: number }>();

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
    if (!other) this.windows.set(w, { draftId });
    return other;
  }
}
