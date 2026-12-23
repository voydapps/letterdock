// What the renderer may send for senders and clean-up is checked in main.
import { describe, expect, it } from 'vitest';
import { schemas } from '../../src/main/ipcSchemas';
import { mergeSettings } from '../../src/main/settings';

const ok = (channel: keyof typeof schemas, req: unknown) => schemas[channel].safeParse(req).success;

describe('schemas', () => {
  it('cleanup.run needs a job id, a clear word about people, and a choice that makes sense', () => {
    const run = { jobId: 'j', addresses: ['a@x.example'], includeProtected: false };
    expect(ok('cleanup.run', run)).toBe(true);
    expect(ok('cleanup.run', { ...run, choice: { mode: 'age', days: 7 }, olderThanDays: 7, asOf: 5, period: '90' })).toBe(true);
    expect(ok('cleanup.run', { ...run, choice: { mode: 'age' } })).toBe(false);
    expect(ok('cleanup.run', { ...run, choice: { mode: 'trash', days: 3 } })).toBe(false);
    expect(ok('cleanup.run', { ...run, choice: { mode: 'age', days: 1 } })).toBe(false);
    expect(ok('cleanup.run', { ...run, addresses: [] })).toBe(false);
    expect(ok('cleanup.run', { jobId: 'j', addresses: ['a@x.example'] })).toBe(false);
    expect(ok('cleanup.run', { ...run, jobId: undefined })).toBe(false);
  });

  it('accepts the sender scope and the setting', () => {
    expect(ok('messages.list', { scope: { kind: 'sender', address: 'a@x.example', includeTrash: true }, cursor: null, limit: 50 })).toBe(true);
    expect(ok('messages.list', { scope: { kind: 'sender', address: '' }, cursor: null, limit: 50 })).toBe(false);
    expect(ok('settings.set', { offerCleanup: false })).toBe(true);
    expect(mergeSettings({}).offerCleanup).toBe(true);
    expect(mergeSettings({ offerCleanup: false }).offerCleanup).toBe(false);
  });
});
