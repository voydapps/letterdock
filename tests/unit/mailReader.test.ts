// Reading mail in a worker thread, the simple text version, and the depth limit.
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FALLBACK_TEXT_CHARS, fallbackText, htmlToLines } from '../../src/engine/messages/fallbackBody';
import { MailReader, needsWorker, WORKER_MIN_BYTES } from '../../src/engine/messages/mailReader';
import { isDeeperThan, MAX_HTML_DEPTH, parseSource } from '../../src/engine/messages/parseSource';
import { REAL_PARSE_WORKER } from '../fakes/engineHarness';

const STUCK = join(import.meta.dirname, '../fixtures/stuckMailParser.mjs');
const warnings: string[] = [];
const log = { warn: ((_o: unknown, m: string) => warnings.push(m)) as never };
const mail = (body: string, type = 'text/plain; charset=utf-8', extra = '') =>
  Buffer.from(`From: Anna <anna@example.com>\r\nSubject: Hello\r\nMIME-Version: 1.0\r\nContent-Type: ${type}\r\n${extra}\r\n${body}`);
const big = (word: string) => mail(`${word}\r\n${'line of text\r\n'.repeat(90_000)}`);

let reader: MailReader | null = null;
afterEach(() => {
  reader?.close();
  reader = null;
  warnings.length = 0;
});

describe('MailReader', () => {
  it('uses the worker only for big mail and mail with very many tags', () => {
    expect(needsWorker(mail('hi'))).toBe(false);
    expect(needsWorker(mail('<p>x</p>\r\n'.repeat(3000), 'text/html'))).toBe(false);
    expect(needsWorker(mail('<b>'.repeat(21_000), 'text/html'))).toBe(true);
    expect(needsWorker(Buffer.alloc(WORKER_MIN_BYTES))).toBe(true);
  });

  it('gives the same answer in the worker as in the engine, also twice in a row', async () => {
    const b = '--b\r\nContent-Type: text/html\r\n\r\n<p>Pic <img src="cid:p1"></p>\r\n--b\r\nContent-Type: image/png; name="a.png"\r\nContent-ID: <p1>\r\nContent-Transfer-Encoding: base64\r\n\r\n';
    const src = mail(`${b}${Buffer.alloc(900_000, 7).toString('base64')}\r\n--b--\r\n`, 'multipart/related; boundary=b');
    const here = await parseSource(src);
    reader = new MailReader(REAL_PARSE_WORKER, log);
    reader.warm();
    for (let i = 0; i < 2; i++) {
      const there = await reader.read(src);
      expect({ ...there, attachments: [] }).toEqual({ ...here, attachments: [] });
      expect(there.attachments[0]).toMatchObject({ cid: 'p1', filename: 'a.png', size: 900_000 });
      expect(Buffer.from(there.attachments[0]!.content).equals(Buffer.from(here.attachments[0]!.content))).toBe(true);
    }
    expect(warnings).toEqual([]);
  });

  it('stops a message that never ends, and reads the next one', async () => {
    reader = new MailReader(STUCK, log, 700);
    const t = Date.now();
    await expect(reader.read(big('HANG'))).rejects.toMatchObject({ reason: 'timeout' });
    expect(Date.now() - t).toBeLessThan(6000);
    await expect(reader.read(big('fine'), { limitMs: 10_000 })).resolves.toMatchObject({ text: 'read by the worker' });
    await expect(reader.read(big('CRASH'), { limitMs: 10_000 })).rejects.toMatchObject({ reason: 'error' });
    await expect(reader.read(big('fine'), { limitMs: 10_000 })).resolves.toMatchObject({ subject: 'ok' });
  });

  it('a stuck background download does not hold up a message the user opens', async () => {
    reader = new MailReader(STUCK, log, 3000);
    const stuck = reader.read(big('HANG'), { background: true }).catch((e: { reason: string }) => e.reason);
    const waiting = reader.read(big('fine'), { background: true });
    const t = Date.now();
    await reader.read(big('fine'));
    expect(Date.now() - t).toBeLessThan(2500);
    expect(await stuck).toBe('timeout');
    await expect(waiting).resolves.toMatchObject({ subject: 'ok' });
  });

  it('reads mail in the engine when the worker cannot start', async () => {
    reader = new MailReader(join(import.meta.dirname, 'no-such-file.js'), log);
    await expect(reader.read(big('hello'))).resolves.toMatchObject({ subject: 'Hello' });
    expect(warnings).toHaveLength(1);
    await reader.read(big('hello'));
    expect(warnings).toHaveLength(1); // not tried again and again
  });

  it('close() ends a running read', async () => {
    reader = new MailReader(STUCK, log);
    const p = reader.read(big('HANG')).catch((e: { reason: string }) => e.reason);
    await new Promise((r) => setTimeout(r, 200));
    reader.close();
    expect(await p).toBe('stopped');
  });
});

describe('nesting depth', () => {
  it('counts open elements only', () => {
    expect(isDeeperThan('<div>'.repeat(MAX_HTML_DEPTH) + 'x', MAX_HTML_DEPTH)).toBe(false);
    expect(isDeeperThan('<div>'.repeat(MAX_HTML_DEPTH + 1) + 'x', MAX_HTML_DEPTH)).toBe(true);
    expect(isDeeperThan('<div><b>x</b></div>'.repeat(5000), 10)).toBe(false);
    expect(isDeeperThan('<table>' + '<tr><td>x'.repeat(5000), 10)).toBe(false); // unclosed cells are siblings
    expect(isDeeperThan('<img><br>'.repeat(5000), 10)).toBe(false);
    expect(isDeeperThan(`<!-- ${'<div>'.repeat(5000)} --><p>x`, 10)).toBe(false);
    expect(isDeeperThan('<div <div <div'.repeat(5000), 10)).toBe(false);
  });

  it('40,000 nested elements are read quickly and marked', async () => {
    const t = performance.now();
    const p = await parseSource(mail('<div>'.repeat(40_000) + 'deep text', 'text/html'));
    expect(p.tooDeep).toBe(true);
    expect(performance.now() - t).toBeLessThan(2000);
    expect(htmlToLines(p.html!)).toBe('deep text');
  });
});

describe('the simple text version', () => {
  it('takes the plain-text part, decoded', () => {
    const src = mail(
      '--b\r\nContent-Type: text/html\r\n\r\n<p>no</p>\r\n--b\r\nContent-Type: text/plain; charset="iso-8859-1"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=E9 =\r\nopen\r\n--b--\r\n',
      'multipart/alternative;\r\n boundary="b"',
    );
    expect(fallbackText(src)).toBe('Café open');
  });

  it('else the HTML part, with line breaks', () => {
    const html = Buffer.from('<html><head><style>p{color:red}</style></head><body><p>One &amp; two</p><div>Three<br>Four</div></body></html>').toString('base64');
    const inner = `--in\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${html}\r\n--in--`;
    const src = mail(`--out\r\nContent-Type: multipart/related; boundary=in\r\n\r\n${inner}\r\n--out--`, 'multipart/mixed; boundary=out');
    expect(fallbackText(src)).toBe('One & two\nThree\nFour');
  });

  it('else the source itself', () => {
    expect(fallbackText(Buffer.from('Content-Type: application/x-nothing\r\n\r\nabc'))).toContain('application/x-nothing');
    expect(fallbackText(Buffer.alloc(0))).toBe('');
  });

  it('is quick for hostile structure and big input', () => {
    const cases = [
      `Content-Type: multipart/mixed; boundary=b\r\n\r\n${'--b\r\n\r\n'.repeat(250_000)}`,
      `Content-Type: multipart/mixed; boundary=b\r\n\r\n${'--b\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n'.repeat(40_000)}`,
      `Content-Type: text/html\r\n\r\n${'<div>'.repeat(400_000)}`,
      `Content-Type: text/html\r\n\r\n${'<br'.repeat(600_000)}`,
      'A: b\r\n c\r\n'.repeat(200_000),
      `Content-Type: ${'; boundary '.repeat(100_000)}\r\n\r\nx`,
      '\r\n'.repeat(1_000_000),
    ];
    for (const c of cases) {
      const t = performance.now();
      expect(fallbackText(Buffer.from(c)).length).toBeLessThanOrEqual(FALLBACK_TEXT_CHARS);
      expect(performance.now() - t, c.slice(0, 60)).toBeLessThan(3000);
    }
  });
});
