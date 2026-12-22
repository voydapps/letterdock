// Writes errors nobody caught to the app log (the same channel the error boundary uses). Log only.
import { logRenderer } from './api';

const MAX_REPORTS = 20;

function describe(reason: unknown): string {
  if (reason instanceof Error) return reason.stack ?? reason.message;
  const o = reason as { code?: unknown; message?: unknown } | null;
  if (o && typeof o.message === 'string')
    return typeof o.code === 'string' ? `${o.code}: ${o.message}` : o.message;
  return String(reason);
}

export function installErrorReports(windowName: 'main' | 'compose' | 'viewer'): void {
  const seen = new Set<string>();
  let busy = false;
  const report = (text: string) => {
    const line = `${windowName} window, ${text}`.slice(0, 2000);
    // A failure while reporting must not report itself again, and a loop must not fill the log.
    if (busy || seen.size >= MAX_REPORTS || seen.has(line)) return;
    seen.add(line);
    busy = true;
    try {
      logRenderer('error', line);
    } catch {
      /* nothing more can be done */
    } finally {
      busy = false;
    }
  };
  window.addEventListener('error', (e) => {
    report(`uncaught error: ${e.error ? describe(e.error) : e.message}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    report(`unhandled rejection: ${describe(e.reason)}`);
  });
}
