import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createKeyProvider,
  EncryptionConfigError,
  KeysUnavailableError,
  type KeyMaterial,
} from '../src/index';
import { isKeyProvider, Provider } from '../src/keys';

const key = (n: number) => Buffer.alloc(32, n);
const K1 = { id: 'k1', key: key(1) };
const K2 = { id: 'k2', key: key(2) };
const provider = (load: () => any, options = {}) =>
  createKeyProvider({ load, onError: () => {}, ...options }) as Provider;

afterEach(() => vi.useRealTimers());

describe('key provider', () => {
  it('has no keys before ready()', async () => {
    const p = provider(async () => ({ keys: [K1] }));
    expect(isKeyProvider(p)).toBe(true);
    expect(p.loaded).toBe(false);
    expect(() => p.current()).toThrow(KeysUnavailableError);
    await p.ready();
    expect(p.loaded).toBe(true);
    expect(p.current().primaryId).toBe('k1');
    p.close();
  });

  it('loads once for many callers', async () => {
    const load = vi.fn(async () => ({ keys: [K1] }));
    const p = provider(load);
    await Promise.all([p.ready(), p.ready(), p.ready()]);
    await p.ready();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('fails closed: ready() gives the reason, a query only that there are no keys', async () => {
    const answers: any[] = [new Error('token SECRET expired'), { keys: [K1] }];
    const seen: unknown[] = [];
    const p = provider(
      async () => {
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      { onError: (error: unknown) => seen.push(error) },
    );
    await expect(p.ready()).rejects.toThrow('token SECRET expired');
    expect(() => p.current()).toThrow(KeysUnavailableError);
    expect(() => p.current()).not.toThrow(/SECRET/);
    await p.ready();
    expect(p.current().primaryId).toBe('k1');
    expect(seen).toHaveLength(1);
  });

  it('keeps the previous keys when a refresh fails or brings wrong keys', async () => {
    const answers: any[] = [
      { keys: [K1], searchKey: key(9) },
      new Error('down'),
      { keys: [{ id: 'k2', key: 'short' }] },
      { keys: [] },
      null,
    ];
    const p = provider(async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    await p.ready();
    for (let i = 0; i < 4; i++) await expect(p.refresh()).rejects.toThrow();
    expect(p.current().primaryId).toBe('k1');
  });

  it('keeps the search key of the first load, and reports another one once', async () => {
    // A prepared query contains hashes: with new search keys it would miss rows.
    const answers: KeyMaterial[] = [
      { keys: [K1], searchKey: key(9) },
      { keys: [K2, K1] },
      { keys: [K2, K1], searchKey: key(9).toString('hex') },
      { keys: [K2, K1], searchKey: [key(8), key(9)] },
      { keys: [K1], searchKey: key(8) },
    ];
    const seen: any[] = [];
    const p = provider(async () => answers.shift(), { onError: (e: unknown) => seen.push(e) });
    await p.ready();
    const hashes = () => p.current().hashes('t.c', Buffer.from('x'));
    const old = hashes();
    await p.refresh();
    expect(p.current().primaryId).toBe('k2');
    await p.refresh();
    expect(seen).toEqual([]);
    await p.refresh();
    await p.refresh();
    expect(p.current().primaryId).toBe('k1'); // the encryption keys do change
    expect(hashes()).toEqual(old);
    expect(seen.map((e) => e.message)).toEqual([
      expect.stringMatching(/until it restarts/),
      expect.stringMatching(/no longer returns the key "k2"/),
    ]);
  });

  it('warns about another search key when there is no onError', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    let n = 9;
    const p = createKeyProvider({
      load: () => ({ keys: [K1], searchKey: key(n--) }),
    }) as Provider;
    await p.ready();
    await p.refresh();
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/another search key/), { type: 'Warning', code: 'TFE_KEY003' }],
    ]);
    warn.mockRestore();
  });

  it('refuses other key bytes under a known id', async () => {
    let n = 1;
    const p = provider(async () => [{ id: 'k1', key: key(n++) }]);
    await p.ready();
    const stored = p.current().seal('t.c', Buffer.from('x'));
    await expect(p.refresh()).rejects.toThrow(/give a new key a new id/);
    expect(p.current().open('t.c', stored).toString()).toBe('x');
  });

  it('is not changed when the caller wipes its buffers', async () => {
    const mine = key(9);
    const p = provider(async () => ({ keys: [K1], searchKey: mine }));
    await p.ready();
    const before = p.current().hashes('t.c', Buffer.from('x'));
    mine.fill(0);
    expect(p.current().hashes('t.c', Buffer.from('x'))).toEqual(before);
  });

  it('needs a search key once a column is searchable', async () => {
    const p = provider(async () => ({ keys: [K1] }));
    p.needsSearchKey = true;
    await expect(p.ready()).rejects.toThrow();
  });

  it('refreshes on a timer until it is closed', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => ({ keys: [K1] }));
    const p = provider(load, { refreshInterval: 60_000 });
    await p.ready();
    await vi.advanceTimersByTimeAsync(125_000);
    const calls = load.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(2);
    p.close();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(load.mock.calls.length).toBe(calls);
  });

  it('gives up on a load that hangs', async () => {
    vi.useFakeTimers();
    const p = provider(() => new Promise(() => {}), { loadTimeout: 1000 });
    const failed = expect(p.ready()).rejects.toThrow(KeysUnavailableError);
    await vi.advanceTimersByTimeAsync(1100);
    await failed;
  });

  it('warns once without onError, and never prints the error or keys', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const p = createKeyProvider({ load: () => Promise.reject(new Error('SECRET')) }) as Provider;
    await expect(p.ready()).rejects.toThrow();
    await expect(p.ready()).rejects.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('TFE_KEY001');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET');
    warn.mockRestore();
    const ok = provider(async () => ({ keys: [K1] }));
    await ok.ready();
    expect(inspect(ok, { depth: 9 })).toContain('[keys hidden]');
  });

  it('loads again after a running load, once, when refresh() is called twice', async () => {
    let n = 0;
    const p = provider(async () => ({ keys: [{ id: `k${++n}`, key: key(n) }] }));
    const first = p.ready();
    await Promise.all([p.refresh(), p.refresh(), first]);
    expect(p.current().primaryId).toBe('k2');
  });

  it('accepts a list of keys, and an error handler that throws', async () => {
    const p = provider(async () => [K1]);
    await p.ready();
    expect(p.current().primaryId).toBe('k1');
    const answers: any[] = [[K1]];
    const q = provider(async () => answers.shift(), {
      onError: () => {
        throw new Error('handler');
      },
    });
    await q.ready();
    await expect(q.refresh()).rejects.toThrow(EncryptionConfigError);
  });

  it('reports a failed timer refresh and keeps the keys', async () => {
    vi.useFakeTimers();
    const answers: any[] = [[K1]];
    const seen: unknown[] = [];
    const p = provider(async () => answers.shift(), {
      refreshInterval: 60_000,
      onError: (error: unknown) => seen.push(error),
    });
    await p.ready();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(seen.length).toBeGreaterThan(0);
    expect(p.current().primaryId).toBe('k1');
    p.close();
  });

  it('checks its options', () => {
    for (const options of [
      undefined,
      {},
      { load: 1 },
      { load() {}, refreshInterval: 5 },
      { load() {}, onError: 1 },
    ]) {
      expect(() => createKeyProvider(options as any)).toThrow(EncryptionConfigError);
    }
    expect(() => createKeyProvider({ load() {}, loadTimeout: 0 } as any)).toThrow(
      EncryptionConfigError,
    );
    expect(isKeyProvider({ ready() {} })).toBe(false);
  });
});
