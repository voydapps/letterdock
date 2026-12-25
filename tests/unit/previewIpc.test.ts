// What a window may ask for a preview: only ids and tokens it already has, never a path; and main knows which window asks.
import { expect, it, vi } from 'vitest';
import { EmlService } from '../../src/engine/messages/emlService';
import { nullLogger } from '../../src/engine/logger';
import { isKnownChannel, schemas } from '../../src/main/ipcSchemas';
import { dispatch } from '../../src/main/ipcRouter';
import { isMainChannel } from '../../src/shared/channels';

vi.mock('electron', () => ({ ipcMain: {}, BrowserWindow: {} }));

it('the calls of a window are known and answered in main; those to the engine are not callable', () => {
  for (const c of ['open', 'close', 'step', 'retry', 'layout', 'focus', 'saveAs', 'openWith']) expect([isKnownChannel(`preview.${c}`), isMainChannel(`preview.${c}`)], c).toEqual([true, true]);
  for (const c of ['list', 'prepare', 'progress', 'cancel']) expect(isKnownChannel(`preview.${c}`), c).toBe(false);
});

it('only ids, tokens and small numbers', () => {
  const ok = (c: keyof typeof schemas, v: object) => schemas[c].safeParse({ opening: 7, ...v }).success;
  expect(ok('preview.open', { attachmentId: 3 })).toBe(true);
  expect(ok('preview.open', { attachmentId: 3, token: '3f2b8c1e-5d4a-4b7e-9c11-0a1b2c3d4e5f' })).toBe(true);
  for (const v of [{}, { attachmentId: '3' }, { attachmentId: -1 }, { attachmentId: 1.5 }, { attachmentId: 3, token: 'C:\\a.eml' }, { path: 'C:\\a.pdf' }]) expect(ok('preview.open', v), JSON.stringify(v)).toBe(false);
  // Something more is thrown away before main sees it.
  expect(schemas['preview.open'].parse({ attachmentId: 3, opening: 7, path: 'C:\\x', hold: 'y' })).toEqual({ attachmentId: 3, opening: 7 });
  expect(ok('preview.step', { by: 1 })).toBe(true);
  expect(ok('preview.step', { by: 2 })).toBe(false);
  expect(ok('preview.focus', { at: 'tools' })).toBe(false);
  const rect = { x: 0, y: 84, width: 900, height: 490, strip: 0 };
  expect(ok('preview.layout', rect)).toBe(true);
  for (const [k, v] of [['x', NaN], ['width', -1], ['height', Infinity], ['strip', -1], ['y', '84'], ['width', 1e9]] as const) expect(ok('preview.layout', { ...rect, [k]: v }), `${k} ${v}`).toBe(false);
});

it('every call says which opening it is about', () => {
  const rect = { x: 0, y: 84, width: 900, height: 490, strip: 0 };
  const calls = { open: { attachmentId: 3 }, close: {}, step: { by: 1 }, retry: {}, layout: rect, focus: { at: 'start' }, saveAs: {}, openWith: {} };
  for (const [c, req] of Object.entries(calls)) {
    const { [`preview.${c}` as 'preview.open']: schema } = schemas;
    expect(schema.safeParse({ ...req, opening: 1_800_000_000_000 }).success, c).toBe(true);
    for (const opening of [undefined, 0, -1, 1.5, '7', 2 ** 60]) expect(schema.safeParse({ ...req, opening }).success, `${c} ${opening}`).toBe(false);
    // Only a close may mean "whatever is open".
    expect(schema.safeParse({ ...req, opening: null }).success, c).toBe(c === 'close');
  }
});

it('main gets the page that asks, not something the page says', async () => {
  const open = vi.fn(() => 'done');
  const page = { id: 5 } as never;
  const deps = { engine: { request: vi.fn() }, mainHandlers: { 'preview.open': open }, log: nullLogger() } as never;
  expect(await dispatch(deps, 'preview.open', { attachmentId: 3, opening: 7, from: { id: 1 } }, page)).toEqual({ ok: true, value: 'done' });
  expect(open).toHaveBeenCalledWith({ attachmentId: 3, opening: 7 }, page);
});

it('an .eml file: its files without the pictures in the text; a closed or wrong token gives nothing', async () => {
  const svc = new EmlService({ log: nullLogger() }, async () => ({ draftId: 'x' }) as never);
  const part = (h: string, body: string) => ['--B', ...h.split('|'), 'Content-Transfer-Encoding: base64', '', Buffer.from(body).toString('base64')].join('\r\n');
  const raw = ['From: a@example.com', 'Subject: x', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="B"', '', part('Content-Type: text/html', '<img src="cid:l1">'), part('Content-Type: image/png; name="l.png"|Content-ID: <l1>|Content-Disposition: inline; filename="l.png"', 'x'), part('Content-Type: application/pdf; name="r.pdf"|Content-Disposition: attachment; filename="r.pdf"', '%PDF-1.7'), '--B--', ''].join('\r\n');
  const token = 'tok-000001-abcd';
  await svc.open({ token, data: new Uint8Array(Buffer.from(raw)), fileName: 'm.eml', filePath: 'C:\\x\\m.eml', mtimeMs: 0 });
  const { attachments } = svc.get(token).body;
  const pdf = attachments.find((a) => a.filename === 'r.pdf')!;
  expect(svc.previewList(token, pdf.id)).toEqual({ messageId: null, accountId: null, folderId: null, files: [{ id: pdf.id, filename: 'r.pdf', size: 8 }] });
  expect(() => svc.previewList(token, 99)).toThrow(expect.objectContaining({ appError: expect.objectContaining({ code: 'NOT_FOUND' }) }));
  svc.close(token);
  expect(() => svc.previewList(token, pdf.id)).toThrow(expect.objectContaining({ appError: expect.objectContaining({ code: 'NOT_FOUND' }) }));
});
