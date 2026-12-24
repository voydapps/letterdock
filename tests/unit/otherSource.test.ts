// Is the text from the server the one of this mail? A wrong "no" costs one question, a wrong "yes" shows another mail.
import { describe, expect, it } from 'vitest';
import type { MessageRow } from '../../src/engine/db/repos/messageRepo';
import { isOtherSource } from '../../src/engine/messages/otherSource';

const AT = Date.UTC(2026, 10, 3, 10, 0, 0);
const source = (subject: string | Buffer, minutes = 0): Buffer =>
  Buffer.concat([
    Buffer.from(`From: Shop <shop@x.example>\r\nDate: ${new Date(AT + minutes * 60_000).toUTCString()}\r\nSubject: `),
    Buffer.from(subject),
    Buffer.from('\r\n\r\ntext'),
  ]);
const row = (subject: string, size: number): MessageRow =>
  ({ message_id: null, date_ms: AT, internal_ms: AT, from_addr: 'shop@x.example', size, subject }) as MessageRow;

describe('a mail without a Message-ID', () => {
  // Another day, so only the subject can say that it is the same mail.
  it.each([
    ['plain', 'Your order', 'Your order'],
    ['folded', 'Your very\r\n long order', 'Your very long order'],
    ['base64', '=?UTF-8?B?QsO8Y2hlcg==?=', 'B\u00fccher'],
    ['quoted, another character set', '=?iso-8859-1?Q?B=FCcher_da?=', 'B\u00fccher da'],
    ['a letter cut in two', '=?utf-8?B?QsM=?=\r\n =?utf-8?B?vGNoZXI=?=', 'B\u00fccher'],
    ['text around it', 'Re: =?utf-8?Q?B=C3=BCcher?= today', 'Re: B\u00fccher today'],
    ['raw UTF-8', Buffer.from('B\u00fccher'), 'B\u00fccher'],
    ['raw latin1: it says nothing', Buffer.from('B\u00fccher', 'latin1'), 'B\ufffdcher'],
    ['an unknown character set: it says nothing', '=?x-none?Q?abc?=', 'something'],
    ['no subject', '', ''],
  ])('the same subject (%s)', (_what, header, subject) => {
    const s = source(header, 5);
    expect(isOtherSource(row(subject, s.length), s)).toBe(false);
  });

  it('the same sender and size, another date and subject', () => {
    const s = source('Order 2', 5);
    expect(isOtherSource(row('Order 1', s.length), s)).toBe(true);
    expect(isOtherSource(row('Order 1', s.length), source('Order 2'))).toBe(false); // one difference is not enough
  });
});
