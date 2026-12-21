// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { discardCheckpoint, seal, storeCheckpoint, takeCheckpoint, unseal } from './session-checkpoint';
afterEach(() => { discardCheckpoint(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('authenticates the ticket and expiration, rejects modified, oversized and expired snapshots', async () => {
  const end = Date.now() + 30000;
  const sample = { secret: 'fixture-only', summary: '音楽' };
  const sealed = (await seal('ticket-one', end, sample))!;
  expect(sealed).toBeTruthy();
  expect(await seal('ticket-one', end, sample)).not.toBe(sealed);
  expect(atob(sealed)).not.toContain('fixture-only');
  expect(await unseal('ticket-one', end, sealed)).toEqual(sample);
  expect(await unseal('ticket-two', end, sealed)).toBeUndefined();
  expect(await unseal('ticket-one', end+1, sealed)).toBeUndefined();
  expect(await unseal('ticket-one', end, sealed.slice(0, 8)+'!!!!'+sealed.slice(12))).toBeUndefined();
  expect(await seal('ticket-one', end, 'x'.repeat(50000))).toBeUndefined();
  expect(await seal('ticket-one', Date.now(), sample)).toBeUndefined();
  vi.spyOn(Date, 'now').mockReturnValue(end);
  expect(await unseal('ticket-one', end, sealed)).toBeUndefined();
});

it('consumes the saved state only on refresh, and clears on expiry or cancellation', () => {
  vi.useFakeTimers();
  const nav = vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{type:'reload'} as PerformanceNavigationTiming]);
  const save = () => storeCheckpoint('encrypted', Date.now()+1000);
  save();
  expect(takeCheckpoint()).toBe('encrypted');
  expect(takeCheckpoint()).toBeUndefined();
  save(); discardCheckpoint();
  expect(takeCheckpoint()).toBeUndefined();
  save(); vi.advanceTimersByTime(1001);
  expect(takeCheckpoint()).toBeUndefined();
  save(); nav.mockReturnValueOnce([{type:'navigate'} as PerformanceNavigationTiming]);
  expect(takeCheckpoint()).toBeUndefined();
  expect(takeCheckpoint()).toBeUndefined();
  vi.stubGlobal('sessionStorage', { setItem(){throw Error('disabled')}, getItem(){throw Error('disabled')} });
  save(); expect(takeCheckpoint()).toBeUndefined();
});
