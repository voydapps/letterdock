// The real engine in its own process, so a test can kill it at an exact point of a send (see crashEngine.ts).
import { join } from 'node:path';
import { createEngine } from '../../src/engine/engine';
import { nullLogger } from '../../src/engine/logger';
import { DEFAULT_SETTINGS } from '../../src/main/settings';
import type { CrashEngineOptions } from './crashEngine';

const o = JSON.parse(process.env['CRASH_ENGINE'] ?? '{}') as CrashEngineOptions;
const passwords = new Map<string, string>(Object.entries(o.passwords));

const engine = createEngine({
  dataDir: o.dataDir,
  send: () => undefined,
  log: nullLogger(),
  settings: () => ({ ...DEFAULT_SETTINGS, undoSendDelayMs: o.undoSendDelayMs ?? 0 }),
  secrets: {
    getCredential: async (id) => ({ kind: 'password', password: passwords.get(id) ?? '' }),
    set: async () => undefined,
    delete: async () => undefined,
    peekOAuthSession: () => Promise.reject(new Error('no')),
    adoptOAuthSession: () => Promise.reject(new Error('no')),
  },
  discoverDeps: { fetchText: async () => null, resolveMx: async () => [] },
  imapTrustedCa: o.imapCa,
  smtpTrustedCa: o.smtpCa,
  prefetchStartDelayMs: 3_600_000,
  gapCheckDelayMs: 3_600_000,
});
engine.ctx.draftPushDelayMs = 0;
engine.ctx.sendCheckpoint = (point) => {
  if (point !== o.crashAt) return undefined;
  process.kill(process.pid, 'SIGKILL'); // the same as "End task": nothing runs after this line
  return new Promise<void>(() => undefined);
};
engine.start();

process.on('message', (m: { id: number; channel: string; req: unknown }) => {
  engine.handle(m.channel, m.req).then(
    (value) => process.send!({ id: m.id, value: value ?? null }),
    (e: unknown) => process.send!({ id: m.id, error: String((e as Error)?.message ?? e) }),
  );
});
process.send!({ ready: true, file: join(o.dataDir, 'mail.db') });
