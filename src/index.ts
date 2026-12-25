/**
 * Public API. Everything exported here is covered by semantic versioning;
 * nothing else is.
 */
export { generateKey, type KeyInput, type SearchKeyInput } from './crypto';
export {
  createEncryption,
  type EncryptedColumnOptions,
  type Encryption,
  type EncryptionOptions,
} from './encryption';
export {
  DecryptionError,
  EncryptionConfigError,
  EncryptionError,
  ErrorCodes,
  KeysUnavailableError,
  UnsupportedQueryError,
  type ErrorCode,
} from './errors';
export {
  createKeyProvider,
  type KeyMaterial,
  type KeyProvider,
  type KeyProviderOptions,
} from './keys';
export {
  encryptionStatus,
  reencrypt,
  type ColumnStatus,
  type ReencryptOptions,
  type ReencryptResult,
} from './maintenance';
