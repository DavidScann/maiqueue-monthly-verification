import { afterEach, expect, it, vi } from 'vitest';
import { CookieJar } from 'tough-cookie';
import { commitment, restore, seal, selectionUrl } from './resume';
import { forget, readCheckpoint, saveCheckpoint } from './tab-checkpoint';
import { requireSimd } from './device';

const selection = 'https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=2';
afterEach(() => { forget(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('recovers the same commitment only for this ticket, game and lifetime', async () => {
  const end = Date.now() + 60_000;
  const jar = new CookieJar();
  await jar.setCookie('userId=synthetic-private; Secure; HttpOnly; Path=/', selection);
  const blinder = crypto.getRandomValues(new Uint8Array(16));
  const data = { selection, jar, blinder, reauths: 1 };
  const value = await seal('synthetic', end, data);
  expect(atob(value)).not.toMatch(/userId|synthetic|playlogDetail/);
  const saved = await restore('synthetic', end, 'maimai', value);
  expect(saved?.selection).toBe(selection);
  expect(saved?.reauths).toBe(1);
  const header = await saved!.jar.getCookieString(selection);
  expect(await commitment(header, saved!.blinder)).toBe(await commitment('userId=synthetic-private', blinder));
  expect(await restore('other', end, 'maimai', value)).toBeUndefined();
  expect(await restore('synthetic', end + 1, 'maimai', value)).toBeUndefined();
  expect(await restore('synthetic', end, 'chunithm', value)).toBeUndefined();
  expect(await restore('synthetic', end, 'maimai', value.slice(0, -4))).toBeUndefined();
  expect(await restore('synthetic', end, 'maimai', await seal('synthetic', end, { ...data, reauths: 3 }))).toBeUndefined();
  vi.useFakeTimers(); vi.setSystemTime(end);
  expect(await restore('synthetic', end, 'maimai', value)).toBeUndefined();
});
it('never restores a different proof route or credential origin', () => {
  for (const url of [selection + '&idx=3', selection + '#test', selection.replace('maimaidx-eng.com', 'lng-tgk-aime-gw.am-all.net'), selection.replace('playlogDetail', 'other')])
    expect(() => selectionUrl(url, 'maimai')).toThrow();
});
it('expires the tab copy, including memory-only fallback when storage is unavailable', async () => {
  vi.useFakeTimers();
  const store = new Map<string, string>();
  vi.stubGlobal('sessionStorage', { setItem: store.set.bind(store), getItem: store.get.bind(store), removeItem: store.delete.bind(store) });
  expect(saveCheckpoint('opaque', Date.now() + 100)).toBe(true);
  vi.resetModules();
  const reloaded = await import('./tab-checkpoint');
  expect(reloaded.readCheckpoint()).toBe('opaque');
  await vi.advanceTimersByTimeAsync(100);
  expect(store.size).toBe(0);
  expect(reloaded.readCheckpoint()).toBeUndefined();
  vi.stubGlobal('sessionStorage', undefined);
  expect(saveCheckpoint('opaque', Date.now() + 100)).toBe(false);
  expect(readCheckpoint()).toBe('opaque');
  forget();
  expect(readCheckpoint()).toBeUndefined();
});
it('uses a real SIMD capability probe before downloads', () => {
  expect(requireSimd).not.toThrow();
  vi.spyOn(WebAssembly, 'validate').mockReturnValue(false);
  expect(requireSimd).toThrow(/SIMD.*iOS 16.4/);
});

it('recovers a lost acknowledgement without registering another proof', async () => {
  const { confirmPart } = await import('./resume');
  vi.useFakeTimers();
  const pending = { state: 'pending', delivering: false, completed: [], exhausted: [] };
  const fetcher = vi.fn().mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce(Response.json(pending))
    .mockResolvedValueOnce(Response.json({ ...pending, completed: ['account'] }));
  vi.stubGlobal('fetch', fetcher);
  const receipt = confirmPart('https://fixture.test', 'synthetic', 'a'.repeat(64), 'account', Date.now() + 60_000);
  await vi.advanceTimersByTimeAsync(3000);
  await receipt;
  expect(fetcher).toHaveBeenCalledTimes(3);
  for (const [url] of fetcher.mock.calls) expect(url.pathname).toBe('/challenge/status');
});
