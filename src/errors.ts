/**
 * Errors thrown by the package.
 *
 * Responsibility: one class per kind of failure, each with a stable `code`
 * that callers can match on without parsing messages.
 * Depends on: nothing. Used by: every other module, and re-exported from
 * `index.ts` as public API.
 *
 * Invariant: messages name tables, columns and key ids, never a value or a
 * key, so an error can be logged without leaking data.
 */

/**
 * Stable error codes. A code never changes meaning once released; new codes
 * may be added in minor versions.
 *
 * @since 1.0.0
 */
export const ErrorCodes = {
  /** Wrong options, keys, or column definition. */
  CONFIG: 'ERR_TFE_CONFIG',
  /** A value could not be encrypted (for example it has the wrong type). */
  ENCRYPT: 'ERR_TFE_ENCRYPT',
  /** A stored value could not be decrypted: wrong key, changed or damaged. */
  DECRYPT: 'ERR_TFE_DECRYPT',
  /** A query cannot work on encrypted data (for example `Like` or sorting). */
  UNSUPPORTED: 'ERR_TFE_UNSUPPORTED',
  /** The keys of a key provider are not loaded (yet). */
  KEYS: 'ERR_TFE_KEYS',
} as const;

/**
 * One of the values of {@link ErrorCodes}.
 *
 * @since 1.0.0
 */
export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/**
 * Base class of every error this package throws, so callers can catch them
 * with one `instanceof` check.
 *
 * @example
 * ```ts
 * import { EncryptionError } from 'typeorm-encryption-decryption';
 *
 * try {
 *   await users.findBy({ email: Like('%@example.com') });
 * } catch (error) {
 *   if (error instanceof EncryptionError) console.error(error.code);
 * }
 * ```
 * @since 1.0.0
 */
export class EncryptionError extends Error {
  /** Stable machine-readable code, one of {@link ErrorCodes}. */
  readonly code: ErrorCode;

  /**
   * @param message - Description of the failure, without values or keys.
   * @param code - Stable code; subclasses pass their own.
   */
  constructor(message: string, code: ErrorCode = ErrorCodes.ENCRYPT) {
    super(message);
    // Written out: a minifier changes the names of classes.
    this.name = 'EncryptionError';
    this.code = code;
  }
}

/**
 * The options, keys or column definitions are wrong. Code: `ERR_TFE_CONFIG`.
 *
 * @since 1.0.0
 */
export class EncryptionConfigError extends EncryptionError {
  /** @param message - What is wrong. */
  constructor(message: string) {
    super(message, ErrorCodes.CONFIG);
    this.name = 'EncryptionConfigError';
  }
}

/**
 * A stored value could not be decrypted: it was changed, copied from another
 * column, written with a key that is not in `keys`, or is not an encrypted
 * value. Code: `ERR_TFE_DECRYPT`.
 *
 * @since 1.0.0
 */
export class DecryptionError extends EncryptionError {
  /** @param message - Which column or key failed; never the value. */
  constructor(message: string) {
    super(message, ErrorCodes.DECRYPT);
    this.name = 'DecryptionError';
  }
}

/**
 * A query uses an encrypted column in a way that cannot work on encrypted
 * data. Thrown before anything is sent to the database, instead of returning
 * wrong rows. Code: `ERR_TFE_UNSUPPORTED`.
 *
 * @since 1.0.0
 */
export class UnsupportedQueryError extends EncryptionError {
  /** @param message - What is not supported, and what to use instead. */
  constructor(message: string) {
    super(message, ErrorCodes.UNSUPPORTED);
    this.name = 'UnsupportedQueryError';
  }
}

/**
 * The keys of a key provider are not available: the first load has not
 * finished, or it failed. Await `keyProvider.ready()` before running queries.
 * Code: `ERR_TFE_KEYS`.
 *
 * @since 1.0.0
 */
export class KeysUnavailableError extends EncryptionError {
  /** @param message - Why the keys are not available; never key material. */
  constructor(message: string) {
    super(message, ErrorCodes.KEYS);
    this.name = 'KeysUnavailableError';
  }
}
