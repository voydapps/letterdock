// What the preview page and its workers never need is gone before anything else runs (src/renderer/preview/takeAway.ts).
// The job `escape` in docs/test-desktop looks at the same names in the packaged app.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type * as TakeAway from '../../src/renderer/preview/takeAway';
import takenAway from '../../src/renderer/preview/takenAway.json';

const source = (file: string) => readFileSync(`src/renderer/preview/${file}`, 'utf8');

it('the list has every door that is known', () => {
  expect(takenAway.global).toEqual(expect.arrayContaining(['caches', 'indexedDB', 'localStorage', 'sessionStorage', 'cookieStore', 'BroadcastChannel', 'SharedWorker', 'EventSource', 'WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'open', 'print', 'moveTo', 'moveBy', 'resizeTo', 'resizeBy', 'history', 'navigation', 'Notification', 'AudioContext', 'speechSynthesis']));
  expect(takenAway.navigator).toEqual(expect.arrayContaining(['locks', 'storage', 'storageBuckets', 'serviceWorker', 'sendBeacon', 'gpu', 'clipboard', 'permissions', 'mediaDevices']));
  expect(takenAway.document).toEqual(expect.arrayContaining(['execCommand', 'open', 'write', 'cookie']));
  expect(takenAway.HTMLFormElement).toEqual(['submit', 'requestSubmit']);
  expect(takenAway.worker).toContain('Worker');
});
it('no name is in both lists, or twice', () => {
  const kept = new Set(readFileSync('tests/fixtures/previewKept.txt', 'utf8').split('\n').filter((l) => !l.startsWith('#')).join(' ').split(/\s+/));
  const names = [...takenAway.global, ...takenAway.navigator.map((n) => `navigator.${n}`), ...takenAway.document.map((n) => `document.${n}`)];
  expect(names.filter((n) => kept.has(n))).toEqual([]);
  expect(new Set(names).size).toBe(names.length);
});
it('it is the first thing in the page and in both workers, and there is no other worker', () => {
  for (const file of ['main.ts', 'pdfWorker.ts', 'pdfRenderer.ts']) expect(/^import .*$/m.exec(source(file))![0], file).toMatch(/^import .*'\.\/takeAway';/);
  const pdf = source('pdf.ts');
  expect(pdf.match(/new Worker\(/g)).toHaveLength(1);
  expect(pdf).toContain("new URL('./pdfWorker.ts', import.meta.url)");
  expect(pdf).toContain("import rendererUrl from './pdfRenderer?worker&url'"); // (the file of PDF.js itself would run without the list)
});

let page: typeof TakeAway;
const copied = vi.fn();
const nav = Object.create({ locks: {}, userAgent: 'x' }) as Record<string, unknown>;
const start = vi.fn();
class RealWorker {
  constructor(url: string) {
    start(url);
  }
}
beforeAll(async () => {
  const doc = Object.create({ execCommand: copied, title: 'x' }) as object;
  class HTMLFormElement {
    submit() {}
    reset() {}
  }
  for (const [k, v] of Object.entries({ document: doc, navigator: nav, HTMLFormElement, Worker: RealWorker, caches: {}, moveTo: () => 0 })) vi.stubGlobal(k, v);
  page = await import('../../src/renderer/preview/takeAway');
});
afterAll(() => vi.unstubAllGlobals());

it('takes a name away wherever it stands, and leaves the rest', () => {
  expect('locks' in nav).toBe(false);
  expect(nav.userAgent).toBe('x');
  expect('caches' in globalThis || 'moveTo' in globalThis || 'BroadcastChannel' in globalThis).toBe(false);
  expect('execCommand' in document).toBe(false);
  expect(document.title).toBe('x');
  expect(Object.getOwnPropertyNames(HTMLFormElement.prototype)).toEqual(['constructor', 'reset']);
  page.copySelection();
  expect(copied).toHaveBeenCalledWith('copy');
});
it('a few workers and no more, also by the way back from a worker', () => {
  const made = [new Worker('a'), new Worker('b')];
  expect(made[0]).toBeInstanceOf(Worker);
  expect(made[0]!.constructor).toBe(Worker);
  const Again = made[0]!.constructor as typeof Worker;
  for (let i = made.length; i < page.MAX_WORKERS; i++) new Again('c');
  expect(() => new Again('d')).toThrow('too many workers');
  expect(() => new Worker('d')).toThrow('too many workers');
  expect(start).toHaveBeenCalledTimes(page.MAX_WORKERS);
});
