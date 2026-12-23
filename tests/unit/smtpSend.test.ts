// sendOnce(): is a message delivered, certainly not delivered, or is it unknown? Checked against a real SMTP
// conversation, because it depends on what nodemailer reports for each kind of broken connection.
import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendOnce, smtpRefusalCode } from '../../src/engine/smtp/smtpSend';
import { createSmtpTransport } from '../../src/engine/smtp/transport';
import { SMTP_PASSWORD, SMTP_USER, startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let smtp: FakeSmtpServer | null = null;
afterEach(async () => {
  await smtp?.close();
  smtp = null;
});

const small = Buffer.from('Message-ID: <one@x>\r\nSubject: Hi\r\n\r\nText\r\n');
const big = Buffer.concat([small, Buffer.alloc(9 * 1_000_000, 'abcdefg\r\n')]);

async function send(o: { raw?: Buffer; to?: string[]; password?: string; beforeEnd?: () => void; overrides?: Record<string, unknown>; port?: number } = {}) {
  const t = createSmtpTransport(
    { host: smtp!.host, port: o.port ?? smtp!.port, security: 'ssl' },
    SMTP_USER,
    { kind: 'password', password: o.password ?? SMTP_PASSWORD },
    { smtpTrustedCa: smtp!.ca, smtpOverrides: o.overrides },
  );
  let marks = 0;
  const outcome = await sendOnce(t, { envelope: { from: 'me@example.com', to: o.to ?? ['you@example.com'] }, raw: o.raw ?? small }, () => {
    o.beforeEnd?.();
    marks++;
  });
  return { outcome, marks };
}

describe('sendOnce', () => {
  it('accepted: the hand-over is reported exactly once, before the message is complete, and the bytes arrive unchanged', async () => {
    smtp = await startFakeSmtp({ rejectRcpt: ['bad@example.com'] });
    let seen = -1;
    const r = await send({ raw: big, to: ['you@example.com', 'bad@example.com'], beforeEnd: () => (seen = smtp!.mails.length) });
    expect(r).toEqual({ outcome: { kind: 'accepted', rejected: ['bad@example.com'] }, marks: 1 });
    expect(seen).toBe(0);
    expect(smtp.mails[0]!.raw.equals(big)).toBe(true);
  });

  it('delivered, then the connection is cut without an answer: unknown', async () => {
    smtp = await startFakeSmtp();
    smtp.nextData('acceptThenDrop');
    const r = await send();
    expect(r.outcome.kind).toBe('unknown');
    expect(smtp.mails).toHaveLength(1);
  });

  it('delivered, then silence until the timeout: unknown', async () => {
    smtp = await startFakeSmtp();
    smtp.nextData('acceptThenHold');
    const r = await send({ overrides: { socketTimeout: 400 } });
    expect(r.outcome).toMatchObject({ kind: 'unknown', error: { code: 'ETIMEDOUT' } });
  });

  it('cut in the middle of a big message: refused (it cannot have been delivered), no hand-over', async () => {
    smtp = await startFakeSmtp();
    smtp.nextData('dropInData');
    const r = await send({ raw: big });
    expect(r).toMatchObject({ outcome: { kind: 'refused' }, marks: 0 });
    expect(smtp.mails).toHaveLength(0);
  });

  it.each([451, 554])('the server answers %i after the whole message: refused', async (code) => {
    smtp = await startFakeSmtp();
    smtp.failNextData(1, code);
    const r = await send();
    expect(r).toMatchObject({ outcome: { kind: 'refused' }, marks: 1 });
    expect(r.outcome.kind === 'refused' && smtpRefusalCode(r.outcome.error)).toBe(code);
  });

  it('wrong password, no accepted recipient, nobody listening: refused, no hand-over', async () => {
    smtp = await startFakeSmtp({ rejectRcpt: ['bad@example.com'] });
    expect(await send({ password: 'no' })).toMatchObject({ outcome: { kind: 'refused', error: { code: 'EAUTH' } }, marks: 0 });
    expect(await send({ to: ['bad@example.com'] })).toMatchObject({ outcome: { kind: 'refused' }, marks: 0 });
    const s = createServer();
    const port = await new Promise<number>((res) => s.listen(0, '127.0.0.1', () => res((s.address() as { port: number }).port)));
    await new Promise((res) => s.close(res));
    expect(await send({ port })).toMatchObject({ outcome: { kind: 'refused' }, marks: 0 });
  });

  it('when the hand-over cannot be written down, the end of the message is never sent', async () => {
    smtp = await startFakeSmtp();
    const r = await send({
      beforeEnd: () => {
        throw new Error('disk full');
      },
    });
    expect(r.outcome).toMatchObject({ kind: 'refused', error: { message: expect.stringContaining('disk full') } });
    await new Promise((res) => setTimeout(res, 200));
    expect(smtp.mails).toHaveLength(0);
  });
});
