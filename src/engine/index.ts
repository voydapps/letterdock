// Entry point of the engine utility process (ARCHITECTURE section 2).
import { join } from 'node:path';
import type { AppSettings } from '../shared/ipc';
import { AppException, isAppError } from '../shared/errors';
import type { Credential, DbProblem, EngineInit, EngineInitResult, OAuthSessionInfo } from '../shared/internal';
import { RpcPeer, type WireMessage } from '../shared/rpcPeer';
import { listBackups } from './db/backup';
import { dbProblemKind, noteDbError, setDamageListener } from './db/dbErrors';
import { createEngine, type Engine } from './engine';
import { createLogger, type Logger } from './logger';
import { setLongTaskListener } from './longTask';

interface ParentPort {
  postMessage(msg: unknown): void;
  on(event: 'message', cb: (e: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (!parentPort) {
  throw new Error('The engine must be started as an Electron utility process.');
}

let engine: Engine | null = null;
let closed = false;
let settings: AppSettings | null = null;
let log: Logger | null = null;

const peer: RpcPeer = new RpcPeer(
  (msg) => parentPort.postMessage(msg),
  async (channel, payload) => {
    if (channel === 'engine.ping') return undefined;
    if (channel === 'engine.init') return init(payload as EngineInit);
    if (closed) throw new AppException('CANCELLED', 'Letterdock is closing.');
    if (!engine) throw new Error('Engine not initialised');
    if (channel === 'engine.settings') {
      settings = payload as AppSettings;
      if (log) log.level = settings.verboseLogging ? 'debug' : 'info';
      return engine.handle(channel, payload);
    }
    if (channel === 'engine.shutdown') {
      const closing = engine;
      closed = true; // later requests get a clear answer instead of a closed database
      await closing.shutdown((payload as { limitMs: number }).limitMs);
      await new Promise((r) => setTimeout(r, 50)); // this process is ended after the answer: the last log line goes first
      return undefined;
    }
    return engine.handle(channel, payload);
  },
);

parentPort.on('message', (e) => peer.handleMessage(e.data as WireMessage));

// The main process gives the engine more time while a long database job blocks it.
setLongTaskListener((running, label) => {
  void peer.request('engine.longTask', { running, label }).catch(() => undefined);
});

/** What main needs to know to ask the user (it travels as JSON in the error's details). */
function dbProblem(e: unknown, dataDir: string): DbProblem {
  return {
    kind: dbProblemKind(e) ?? 'other',
    detail: String((e as Error)?.message ?? e).slice(0, 500),
    backupAt: listBackups(dataDir)[0]?.at ?? null,
  };
}

async function init(i: EngineInit): Promise<EngineInitResult> {
  try {
    return await boot(i);
  } catch (e) {
    log?.fatal({ err: String((e as Error)?.message ?? e), stack: (e as Error)?.stack }, 'the engine could not start');
    if (isAppError(e)) throw e;
    throw new AppException('DB_ERROR', 'The mail database could not be opened.', { details: JSON.stringify(dbProblem(e, i.dataDir)) });
  }
}

async function boot(i: EngineInit): Promise<EngineInitResult> {
  settings = i.settings;
  log = createLogger(join(i.dataDir, 'logs'), 'engine', i.settings.verboseLogging);
  engine = createEngine({
    dataDir: i.dataDir,
    nativeBinding: i.nativeBinding,
    appVersion: i.appVersion,
    recovery: i.recovery,
    parseWorkerFile: join(__dirname, 'mailParser.js'),
    log,
    online: i.online,
    settings: () => settings!,
    send: (event) => peer.emitEvent(event),
    secrets: {
      getCredential: (accountId, forceRefresh) =>
        peer.request<Credential>('secrets.getCredential', { accountId, forceRefresh }),
      set: (accountId, secret) => peer.request<void>('secrets.set', { accountId, secret }),
      delete: (accountId) => peer.request<void>('secrets.delete', { accountId }),
      peekOAuthSession: (sessionId) =>
        peer.request<OAuthSessionInfo>('secrets.peekOAuthSession', { sessionId }),
      adoptOAuthSession: (sessionId, accountId) =>
        peer.request<OAuthSessionInfo>('secrets.adoptOAuthSession', { sessionId, accountId }),
    },
  });
  log.info({ version: i.appVersion }, 'engine started');
  // Damage that shows up while the app runs (reported once per run).
  let told = false;
  setDamageListener((detail) => {
    if (told) return;
    told = true;
    log?.error({ detail }, 'the mail database is damaged');
    const problem: DbProblem = { kind: 'corrupt', detail: detail.slice(0, 500), backupAt: listBackups(i.dataDir)[0]?.at ?? null };
    void peer.request('engine.dbProblem', problem).catch(() => undefined);
  });
  engine.start();
  return engine.repaired ? { repaired: engine.repaired } : {};
}

process.on('uncaughtException', (err) => {
  log?.fatal({ err: err.message, stack: err.stack }, 'uncaught exception in engine');
  noteDbError(err);
  // Main restarts the engine with backoff.
  setTimeout(() => process.exit(1), 50);
});
process.on('unhandledRejection', (reason) => {
  log?.error({ reason: String(reason) }, 'unhandled rejection in engine');
});
