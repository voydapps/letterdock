// Renderer <-> main <-> engine routing. Validates channel + payload with zod, then dispatches.
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron';
import type { AppError, ComposeDraft, IpcChannel } from '../shared/ipc';
import { isMainChannel, type MainChannel } from '../shared/channels';
import { AppException, makeError, toAppError } from '../shared/errors';
import type { EngineHost } from './engineHost';
import type { Logger } from './logger';
import { isKnownChannel, schemas } from './ipcSchemas';

export type RpcEnvelope = { ok: true; value: unknown } | { ok: false; error: AppError };

export interface RouterDeps {
  engine: EngineHost;
  /** `from`: the page that asks. */
  mainHandlers: Record<MainChannel, (req: never, from: WebContents) => unknown>;
  /** Windows allowed to call the API (main window, later compose windows). */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  /** A compose window got its draft (`compose.prepare`). */
  onDraft?: (sender: IpcMainInvokeEvent['sender'], draftId: string) => void;
  /** A request that a compose window makes before it shows its draft failed. (Other windows make these too.) */
  onNoDraft?: (sender: IpcMainInvokeEvent['sender']) => void;
  log: Logger;
}

/** Pure dispatch used by the IPC handler (and tests). */
export async function dispatch(
  deps: Pick<RouterDeps, 'engine' | 'mainHandlers' | 'log'>,
  channel: unknown,
  payload: unknown,
  from?: WebContents,
): Promise<RpcEnvelope> {
  try {
    if (!isKnownChannel(channel)) {
      throw new AppException('INVALID_INPUT', 'Unknown request.');
    }
    const parsed = schemas[channel as IpcChannel].safeParse(payload);
    if (!parsed.success) {
      throw new AppException('INVALID_INPUT', 'The request was not valid.', {
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
    }
    const value = isMainChannel(channel)
      ? await deps.mainHandlers[channel](parsed.data as never, from as WebContents)
      : await deps.engine.request(channel, parsed.data);
    return { ok: true, value };
  } catch (e) {
    const err = toAppError(e);
    if (err.code === 'INTERNAL') {
      deps.log.error({ channel: String(channel), details: err.details }, 'rpc failed');
    }
    return { ok: false, error: err };
  }
}

/** ComposeApp asks for all of these when it opens. When one fails it shows the error, and never gets a draft. */
export const OPEN_CHANNELS = new Set<string>(['accounts.list', 'accounts.statuses', 'settings.get', 'compose.prepare']);

/** Requests that save the user's text. The app waits for these before it quits. */
const SAVE_CHANNELS = new Set(['compose.saveDraft', 'compose.discard', 'compose.send', 'scheduled.create']);
const pendingSaves = new Set<Promise<unknown>>();

/** Resolves when the saves in progress are done, or after `timeoutMs`. */
export async function waitForPendingSaves(timeoutMs: number): Promise<void> {
  if (pendingSaves.size === 0) return;
  await Promise.race([
    Promise.allSettled([...pendingSaves]),
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
}

export function registerIpc(deps: RouterDeps): void {
  ipcMain.handle('rpc', async (event, channel: unknown, payload: unknown): Promise<RpcEnvelope> => {
    if (!deps.isTrustedSender(event)) {
      return { ok: false, error: makeError('INVALID_INPUT', 'Request rejected.') };
    }
    const p = dispatch(deps, channel, payload, event.sender);
    if (typeof channel === 'string' && SAVE_CHANNELS.has(channel)) {
      pendingSaves.add(p);
      void p.finally(() => pendingSaves.delete(p));
    }
    if (typeof channel === 'string' && OPEN_CHANNELS.has(channel)) {
      const sender = event.sender; // (`event` may be gone when the answer comes)
      const r = await p;
      if (!r.ok) deps.onNoDraft?.(sender);
      else if (channel === 'compose.prepare') deps.onDraft?.(sender, (r.value as ComposeDraft).draftId);
    }
    return p;
  });
}

export function broadcast(windows: () => BrowserWindow[], event: unknown): void {
  for (const w of windows()) {
    if (!w.isDestroyed()) w.webContents.send('event', event);
  }
}
