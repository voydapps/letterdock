import { describe, expect, it } from 'vitest';
import { linkify } from '../../src/renderer/src/lib/linkify';

const urls = (text: string) => linkify(text).flatMap((p) => (typeof p === 'string' ? [] : [p.url]));
const whole = (text: string) =>
  linkify(text)
    .map((p) => (typeof p === 'string' ? p : p.url))
    .join('');

describe('links in plain text', () => {
  it('leaves sentence punctuation outside the address', () => {
    expect(urls('See https://a.com/x.')).toEqual(['https://a.com/x']);
    expect(
      urls('https://a.com, https://b.com; https://c.com: https://d.com! https://e.com?'),
    ).toEqual([
      'https://a.com',
      'https://b.com',
      'https://c.com',
      'https://d.com',
      'https://e.com',
    ]);
  });

  it('drops a closing bracket only when it does not belong to the address', () => {
    expect(urls('(see https://a.com/x).')).toEqual(['https://a.com/x']);
    expect(urls('a) https://a.com/y)')).toEqual(['https://a.com/y']);
    expect(urls('https://en.wikipedia.org/wiki/Foo_(bar)')).toEqual([
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ]);
    expect(urls('(https://en.wikipedia.org/wiki/Foo_(bar)).')).toEqual([
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ]);
  });

  it('keeps dots and question marks inside, and loses no text', () => {
    const text = 'Go to https://a.com/p.html?q=1&r=2... Or (https://b.com). https://.';
    expect(urls(text)).toEqual(['https://a.com/p.html?q=1&r=2', 'https://b.com']);
    expect(whole(text)).toBe(text);
  });
});
