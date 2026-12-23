// Runs the engine in a child process that dies (SIGKILL) at a named point of a send, or when the test says so.
// Nothing of the process survives except its data folder, exactly like a crash or "End task".
import { fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { build } from 'vite';
import type { SendPoint } from '../../src/engine/context';

export interface CrashEngineOptions {
  dataDir: string;
  passwords: Record<string, string>;
  imapCa: string;
  smtpCa: string;
  undoSendDelayMs?: number;
  crashAt?: SendPoint;
}

export interface CrashEngine {
  call<T>(channel: string, req?: unknown): Promise<T>;
  kill(): void;
  pid: number;
  /** Resolves when the process is gone. */
  gone: Promise<void>;
}

const outDir = join(__dirname, '..', '..', 'node_modules', '.cache', 'letterdock-crash');
let bundle: Promise<string> | null = null;

/** A test file builds it in `beforeAll`: on a busy PC it takes longer than a test may. */
export const BUILD_MS = 120_000;

/** The engine as one plain JavaScript file (once per test file). */
export function bundled(): Promise<string> {
  bundle ??= build({
    configFile: false,
    logLevel: 'silent',
    build: {
      ssr: join(__dirname, 'engineChild.ts'),
      outDir,
      emptyOutDir: false,
      minify: false,
      rollupOptions: { output: { format: 'es', entryFileNames: 'engineChild.mjs', inlineDynamicImports: true } },
    },
  }).then(() => join(outDir, 'engineChild.mjs'));
  return bundle;
}

export async function startCrashEngine(o: CrashEngineOptions): Promise<CrashEngine> {
  const child: ChildProcess = fork(await bundled(), [], {
    env: { ...process.env, CRASH_ENGINE: JSON.stringify(o) },
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  const waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  let next = 1;
  let killed = false;
  let ended: Error | null = null;
  const gone = new Promise<void>((res) =>
    child.once('exit', (code, signal) => {
      ended = new Error(`the engine process ended (${code ?? signal}) ${stderr}`);
      // In a crash that the test wants, calls in flight never get an answer. It must not die by itself.
      if (!killed && !o.crashAt) for (const w of waiting.values()) w.reject(ended);
      waiting.clear();
      res();
    }),
  );
  await new Promise<void>((res, rej) => {
    child.on('message', (m: { ready?: boolean; id?: number; value?: unknown; error?: string }) => {
      if (m.ready) return res();
      const w = waiting.get(m.id!);
      waiting.delete(m.id!);
      if (m.error !== undefined) w?.reject(new Error(m.error));
      else w?.resolve(m.value as never);
    });
    void gone.then(() => rej(ended));
  });
  return {
    call: (channel, req) =>
      new Promise((resolve, reject) => {
        if (ended) return reject(ended);
        const id = next++;
        waiting.set(id, { resolve, reject });
        child.send({ id, channel, req });
      }),
    kill: () => {
      killed = true;
      child.kill('SIGKILL');
    },
    pid: child.pid!,
    gone,
  };
}
