/**
 * Key providers: keys that are loaded at run time (from a KMS, a vault or a
 * secrets manager) and can be refreshed without a restart.
 *
 * Responsibility: load key material, keep the last good set, refresh it on a
 * timer, and check a new set before it is put in use.
 * Depends on: `crypto.ts`, `errors.ts`. Used by: `columns.ts`, which reads the
 * current keys for every value. TypeORM's transformers are synchronous, so
 * keys must be loaded before a query runs: `await keyProvider.ready()`.
 *
 * Security choices:
 * - Fail closed. Until a first load succeeded, every read and write throws
 *   `KeysUnavailableError`; nothing is stored or returned unencrypted.
 * - A failed refresh keeps the previous keys (a KMS outage must not stop an
 *   application that already has its keys) and is reported.
 * - A malformed key or a missing search key never replaces working keys.
 * - The search key stays the same for the life of the process. A
 *   query that was already built contains hashes, so after a change it would
 *   silently miss rows.
 * - A key id never gets other key bytes: values name their key by its id.
 *
 * Adapted from drizzle-encryption-decryption (same author, MIT).
 */
import {
  hideKeys,
  KeyRing,
  MISSING_SEARCH_KEY,
  parseKey,
  type KeyInput,
  type SearchKeyInput,
} from './crypto';
import { EncryptionConfigError, KeysUnavailableError } from './errors';

/**
 * What a key provider's `load` function returns: the keys (the first one
 * encrypts, all of them decrypt) and, optionally, the search key of
 * searchable fields.
 *
 * @since 1.0.0
 */
export interface KeyMaterial {
  /** Encryption keys, as for the `keys` option. */
  keys: KeyInput[];
  /**
   * Key of the search hashes (32 random bytes), or a list while it is being
   * changed. It is taken from the first load. If a later load returns another
   * one, that is reported to `onError` and has no effect until the process
   * restarts. The steps to change it are at {@link SearchKeyInput}.
   */
  searchKey?: SearchKeyInput;
}

/**
 * Options of {@link createKeyProvider}.
 *
 * @since 1.0.0
 */
export interface KeyProviderOptions {
  /**
   * Loads the keys, for example by asking a KMS to decrypt a wrapped data
   * key. Called once right away, then every `refreshInterval`. Return the
   * keys, or `{ keys, searchKey }`.
   */
  load: () => KeyInput[] | KeyMaterial | Promise<KeyInput[] | KeyMaterial>;
  /**
   * Milliseconds between refreshes (at least 1000). Leave out to load only
   * once; call `refresh()` to load again on demand.
   */
  refreshInterval?: number;
  /**
   * Milliseconds a `load` call may take before it counts as failed, so a KMS
   * call that never answers cannot block later refreshes. Default: 30000.
   */
  loadTimeout?: number;
  /**
   * Called when a refresh fails (the previous keys stay in use), when a load
   * no longer returns the key that encrypted new values until then (the new
   * set is used), and once if the search key changed. Without it, a process
   * warning with the code `TFE_KEY001`, `TFE_KEY004` or `TFE_KEY003` is emitted
   * (without the error, which may come from your own code).
   */
  onError?: (error: unknown) => void;
}

/**
 * Keys loaded at run time. Pass it as the `keyProvider` option of
 * {@link createEncryption}.
 *
 * @since 1.0.0
 */
export interface KeyProvider {
  /**
   * Resolves once keys are loaded. If none are loaded yet, it waits for the
   * load in progress, or starts one, and rejects if that load fails; calling
   * it again tries again. Await it before serving requests.
   */
  ready(): Promise<void>;
  /** Loads the keys now. On failure the previous keys stay in use and the promise rejects. */
  refresh(): Promise<void>;
  /** Stops the refresh timer. The loaded keys stay in use. */
  close(): void;
  /** Whether keys are loaded. */
  readonly loaded: boolean;
}

interface Loaded {
  ring: KeyRing;
  searchKey?: SearchKeyInput;
}

const MIN_INTERVAL = 1000;
// Node.js runs a timer with a longer delay after 1 ms instead (and warns):
// a refresh interval above this would call the KMS in a tight loop.
const MAX_DELAY = 2 ** 31 - 1;
const DEFAULT_LOAD_TIMEOUT = 30_000;

const PROVIDER = Symbol.for('typeorm-encryption-decryption/key-provider/1');

export class Provider implements KeyProvider {
  readonly [PROVIDER] = true;
  declare private material?: Loaded;
  /** Of every key loaded so far, also those that are no longer in use. */
  declare private known: Map<string, string>;
  private pending?: Promise<void>;
  /** A load asked for while one was running: runs after it. */
  private queued?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  /** A failure was reported since the last successful load. */
  private reported = false;
  /** The ignored change of the search key was reported. */
  private searchKeyReported = false;
  /** Set by `createEncryption` once a column is searchable. */
  needsSearchKey = false;

  constructor(private readonly options: KeyProviderOptions) {
    this.known = new Map();
    // Loading starts right away. A failure here is reported, and ready()
    // tries again, so nothing is left as an unhandled rejection.
    this.refresh().catch((error) => this.report(error));
    if (options.refreshInterval !== undefined) {
      this.timer = setInterval(() => {
        this.refresh().catch((error) => this.report(error));
      }, options.refreshInterval);
      // A refresh timer must not keep the process alive.
      this.timer.unref?.();
    }
  }

  get loaded(): boolean {
    return this.material !== undefined;
  }

  ready(): Promise<void> {
    if (this.material !== undefined) {
      return Promise.resolve();
    }
    // Wait for the load that runs (and a queued one), or start one.
    return this.queued ?? this.pending ?? this.refresh();
  }

  refresh(): Promise<void> {
    if (!this.pending) {
      this.pending = this.load().finally(() => {
        this.pending = undefined;
      });
      return this.pending;
    }
    // A load is running, but it may have read the keys before they changed:
    // load once more after it (one follow-up, however many calls).
    if (!this.queued) {
      this.queued = this.pending
        .catch(() => undefined)
        .then(() => {
          this.queued = undefined;
          return this.refresh();
        });
    }
    return this.queued;
  }

  close(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  current(): KeyRing {
    if (!this.material) {
      throw new KeysUnavailableError(
        'The encryption keys are not loaded yet (or loading failed): await keyProvider.ready() ' +
          'before running queries on encrypted columns.',
      );
    }
    return this.material.ring;
  }

  private async load(): Promise<void> {
    const timeout = this.options.loadTimeout ?? DEFAULT_LOAD_TIMEOUT;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      Promise.resolve().then(() => this.options.load()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new KeysUnavailableError(
                `The key provider's load() did not finish within ${timeout} ms.`,
              ),
            ),
          timeout,
        );
        // While there are no keys the application waits for this, so Node.js
        // must not exit silently. Later it must not keep the process alive.
        if (this.material) timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    const next = normalize(result);
    const previous = this.material;
    let changed = false;
    if (previous?.searchKey !== undefined) {
      changed = next.searchKey !== undefined && !sameKeys(next.searchKey, previous.searchKey);
      next.searchKey = previous.searchKey;
    }
    // Built first, so a broken set never replaces the keys in use.
    const ring = new KeyRing(next);
    const conflict = ring.conflictWith(this.known);
    if (conflict !== undefined) {
      throw new EncryptionConfigError(
        `The key "${conflict}" now has other bytes. Values name the key they were written with: ` +
          'give a new key a new id.',
      );
    }
    if (this.needsSearchKey && ring.searchKeyIds.length === 0) {
      throw new EncryptionConfigError(MISSING_SEARCH_KEY);
    }
    // For example an old version of the secret: new values would be written
    // with an older key again, and the newest ones cannot be read.
    const lost = previous && !ring.fingerprints().has(previous.ring.primaryId);
    this.material = { ring, searchKey: next.searchKey };
    for (const [id, print] of ring.fingerprints()) this.known.set(id, print);
    this.reported = false;
    if (changed && !this.searchKeyReported) {
      this.searchKeyReported = true;
      this.report(new EncryptionConfigError(SEARCH_KEY_CHANGED), 'TFE_KEY003', SEARCH_KEY_CHANGED);
    }
    if (lost) {
      const message =
        `load() no longer returns the key "${previous.ring.primaryId}", which encrypted new values until ` +
        'now. Values written with it cannot be read. Did it return an old version of the secret?';
      this.report(new EncryptionConfigError(message), 'TFE_KEY004', message);
    }
  }

  private report(error: unknown, code = 'TFE_KEY001', message?: string): void {
    if (this.options.onError) {
      try {
        this.options.onError(error);
      } catch {
        // An error handler must not break the refresh timer.
      }
      return;
    }
    if (this.reported && !message) {
      return; // once per run of failures, not on every retry
    }
    this.reported ||= !message;
    process.emitWarning(
      `typeorm-encryption-decryption: ${
        message ??
        'the key provider could not load keys' +
          (this.material
            ? '; the previous keys stay in use.'
            : '; encrypted columns cannot be used yet.') +
          ' Pass "onError" to see why.'
      }`,
      { type: 'Warning', code },
    );
  }
}

const list = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

const sameKeys = (a: SearchKeyInput, b: SearchKeyInput): boolean => {
  const [left, right] = [list(a), list(b)];
  const bytes = (key: Buffer | string) => parseKey(key, '"searchKey"');
  return left.length === right.length && left.every((key, i) => bytes(key).equals(bytes(right[i])));
};

const SEARCH_KEY_CHANGED =
  'load() returned another search key. The one this process started with stays in use until it ' +
  'restarts, because queries that are already built contain its hashes.';

function normalize(result: unknown): { keys: KeyInput[]; searchKey?: SearchKeyInput } {
  const material: any = Array.isArray(result) ? { keys: result } : result;
  if (material === null || typeof material !== 'object' || !Array.isArray(material.keys)) {
    throw new EncryptionConfigError(
      "The key provider's load() must return [{ id, key }, ...] or { keys, searchKey }.",
    );
  }
  if (material.keys.length === 0) {
    throw new EncryptionConfigError("The key provider's load() returned no keys.");
  }
  // Copied, so wiping the caller's buffers later does not change the search
  // key that the next load is compared with. (The ring copies the others.)
  const copy = <T>(key: T): T =>
    key instanceof Uint8Array ? (Buffer.from(key) as T & Buffer) : key;
  return {
    keys: material.keys,
    searchKey: Array.isArray(material.searchKey)
      ? material.searchKey.map(copy)
      : copy(material.searchKey),
  };
}

/**
 * Creates a key provider: keys loaded at run time, for example from AWS
 * KMS, Google Cloud KMS, Azure Key Vault or HashiCorp Vault, and optionally
 * refreshed on a timer. The package has no dependency on any of them: your
 * `load` function makes the call.
 *
 * Until the first load succeeds, reads and writes of encrypted columns throw
 * `KeysUnavailableError` (`ERR_TFE_KEYS`). A failed refresh keeps the
 * previous keys.
 *
 * @param options - See {@link KeyProviderOptions}.
 * @returns The provider, already loading.
 * @throws {@link EncryptionConfigError} (`ERR_TFE_CONFIG`) for invalid options.
 * @example
 * ```ts
 * import { KMSClient, DecryptCommand } from '@aws-sdk/client-kms';
 * import { createEncryption, createKeyProvider } from 'typeorm-encryption-decryption';
 *
 * const kms = new KMSClient({});
 * export const keyProvider = createKeyProvider({
 *   // The data key is stored encrypted by KMS (envelope encryption): a
 *   // stolen .env file is useless without access to KMS.
 *   async load() {
 *     const wrapped = Buffer.from(process.env.WRAPPED_DATA_KEY!, 'base64');
 *     const { Plaintext } = await kms.send(new DecryptCommand({ CiphertextBlob: wrapped }));
 *     return [{ id: 'k2026', key: Buffer.from(Plaintext!) }];
 *   },
 *   refreshInterval: 60 * 60 * 1000,
 * });
 * export const enc = createEncryption({ keyProvider });
 *
 * // before the first query:
 * await keyProvider.ready();
 * ```
 * @since 1.0.0
 */
export function createKeyProvider(options: KeyProviderOptions): KeyProvider {
  if (!options || typeof options.load !== 'function') {
    throw new EncryptionConfigError('createKeyProvider needs a "load" function.');
  }
  const interval = options.refreshInterval;
  if (
    interval !== undefined &&
    (typeof interval !== 'number' ||
      !Number.isFinite(interval) ||
      interval < MIN_INTERVAL ||
      interval > MAX_DELAY)
  ) {
    throw new EncryptionConfigError(
      `"refreshInterval" must be a number of milliseconds from ${MIN_INTERVAL} to ${MAX_DELAY} (about 24.8 days).`,
    );
  }
  const timeout = options.loadTimeout;
  if (
    timeout !== undefined &&
    (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 1 || timeout > MAX_DELAY)
  ) {
    throw new EncryptionConfigError(
      `"loadTimeout" must be a number of milliseconds from 1 to ${MAX_DELAY}.`,
    );
  }
  if (options.onError !== undefined && typeof options.onError !== 'function') {
    throw new EncryptionConfigError('"onError" must be a function.');
  }
  return new Provider(options);
}

/** Whether a value is a provider made by {@link createKeyProvider}. */
export function isKeyProvider(value: unknown): value is Provider {
  // By a mark, not the class: the ES module and CommonJS builds have one each.
  return value !== null && typeof value === 'object' && PROVIDER in value;
}

hideKeys(Provider, 'KeyProvider', ['material', 'known']);
