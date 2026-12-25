// A sender's name is text from a stranger. Direction marks in it must not show another name than the mail has, in any
// place of the app, and names in every script must stay as they are.
import { describe, expect, it, vi } from 'vitest';
import { Notifier, type ToastSpec } from '../../src/main/notifications';
import { DEFAULT_SETTINGS } from '../../src/main/settings';
import { buildPrintDocument } from '../../src/main/print/printDocument';
import { quoteHtml } from '../../src/engine/smtp/mime';
import { optionLabel } from '../../src/renderer/src/features/compose/RecipientSuggestions';
import { participantText, participantView } from '../../src/renderer/src/features/list/ConversationBits';
import { chipLabel } from '../../src/renderer/src/lib/compose';
import { addressList, senderName } from '../../src/renderer/src/lib/format';
import { defaultNameFor } from '../../src/renderer/src/lib/rules';
import type { MessageHeader } from '../../src/shared/ipc';
import { personAddress, personLine, personName } from '../../src/shared/personName';

/** Reads "Jane Cooper" on the screen, and turns what comes after it. */
const TRICK = '\u202Erepoo\u202CC enaJ';
const PLAIN = 'repooC enaJ';
const address = 'x@example.com';

describe('names', () => {
  it('direction marks and everything that shows nothing go', () => {
    const marks = ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069', '\u200E', '\u200F', '\u061C', '\u200B', '\u2060', '\uFEFF', '\u00AD', '\u0000', '\u007F'];
    for (const c of marks) {
      expect(personName({ name: `${c}Jane${c} Cooper${c}`, address }).replace(/ +/g, ' '), c.charCodeAt(0).toString(16)).toBe('Jane Cooper');
      expect(personAddress(`x${c}@example.com`).replace(' ', ''), c.charCodeAt(0).toString(16)).toBe(address);
    }
    expect(personName({ name: 'Jane\r\n\tCooper', address })).toBe('Jane Cooper');
  });

  it.each([
    'דוד לוי',
    'محمد عبد الله',
    'مُحَمَّد',
    'דוד לוי (Example Ltd)',
    'José Ñúñez',
    '山田 太郎',
    'नेहा शर्मा',
    'สมชาย',
    'Zoë 🎄',
    "O'Brien, Tim",
  ])('%s stays as it is', (name) => {
    expect(personName({ name, address })).toBe(name);
    expect(personLine({ name, address })).toBe(`${name} <${address}>`);
  });

  it('a name with marks around it keeps its letters in their order', () => {
    expect(personName({ name: '\u202Bדוד לוי\u202C', address })).toBe('דוד לוי');
    expect(personName({ name: '\u2067محمد\u2069 \u200F(Oslo)', address })).toBe('محمد (Oslo)');
  });

  it('joiners go too, as in file names: every letter stays', () => {
    expect(personName({ name: 'علی\u200Cرضا', address })).toBe('علیرضا');
    expect(personName({ name: 'Love \u2764\uFE0F Shop', address })).toBe('Love \u2764 Shop');
  });

  it('nothing that can be seen: the address', () => {
    for (const name of [undefined, null, '', '  ', '\u202E', '\u200B \u2066']) {
      expect(personName({ name, address })).toBe(address);
      expect(personLine({ name, address })).toBe(address);
    }
    expect(personLine({ name: address, address })).toBe(address);
    expect(senderName(null)).toBe('(unknown sender)');
  });
});

describe('every place that shows one', () => {
  const p = { name: TRICK, address };
  const header = { id: 1, accountId: 'a', from: p, to: [p], cc: [], subject: 'Hi', snippet: '', date: 0, seen: false, messageIdHeader: '<1@x>' } as unknown as MessageHeader;

  it('list, header, preview bar, lists of people, chips, suggestions, rules', () => {
    expect(senderName(p)).toBe(PLAIN);
    expect(addressList([p, { address }])).toBe(`${PLAIN} <${address}>, ${address}`);
    expect(chipLabel(p)).toBe(PLAIN);
    expect(optionLabel({ ...p, isOwn: false, sentCount: 0, lastUsed: 0 } as never)).toBe(`${PLAIN}, ${address}`);
    expect(defaultNameFor(p)).toBe(`Mail from ${PLAIN}`);
    expect(defaultNameFor(null)).toBe('Mail from a sender');
  });

  it('conversation rows', () => {
    const people = [{ ...p, isMe: false, hasUnread: false }, { name: '\u202EmoT kraC', address: 'y@example.com', isMe: false, hasUnread: false }];
    expect(participantView(people as never).shown.map((s) => s.label)).toEqual(['repooC', 'moT']);
    expect(participantText([{ name: '\u202E', address, isMe: false, hasUnread: false }] as never)).toBe(address);
  });

  it('notifications: new mail, and snoozed mail that is back', async () => {
    const shown: ToastSpec[] = [];
    const n = new Notifier({ show: (t) => shown.push(t), settings: () => DEFAULT_SETTINGS, isMainFocused: () => false, accountName: async () => 'me', focusMain: vi.fn(), setTimer: (f) => f() });
    n.newMail('a', [header]);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    n.snoozeReturned('a', [header]);
    expect(shown[0]!.title).toBe(PLAIN);
    expect(shown[1]!.lines[0]).toBe(PLAIN);
  });

  it('the printed page, and the line above a quote', () => {
    const page = buildPrintDocument({ subject: 'Hi', from: p, to: [p], cc: [], date: 0, bodyHtml: null, text: 'x' } as never);
    expect(page).toContain(PLAIN);
    expect(page).not.toMatch(/[\u202A-\u202E]/);
    const quote = quoteHtml({ header, text: 'x', html: null } as never);
    expect(quote).toContain(`${PLAIN} &lt;${address}&gt; wrote:`);
  });
});
