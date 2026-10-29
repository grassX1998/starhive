/**
 * `@starhive/vault` — B′ local vault provider (docs/21 §4.5, docs/16 §2).
 *
 * The package is a library, not a control plugin: `vaultsvc` (control runtime)
 * assembles it in-process for M4. The interface is the seam for the P1
 * independent `vault-broker` process; the provider imports no business domain
 * (D-3) and depends only on `node:crypto`/`node:fs` plus contracts types.
 *
 * @module @starhive/vault
 */
export {
  KDF_PARAMS,
  decryptStore,
  deriveKek,
  encryptStore,
  isVaultStoreFile,
  newSalt,
  saltFromFile,
  zeroizeBuffer,
  type VaultStoreFile,
} from './crypto.js'
export { VaultError, VAULT_ERROR_CODES, type VaultErrorCode } from './errors.js'
export { LocalVaultProvider } from './local.js'
export type {
  ConsumedGrant,
  IssueVaultGrantRequest,
  LocalVaultProviderOptions,
  ReadProbeReport,
  VaultAuditEvent,
  VaultAuditFilter,
  VaultCredentialMeta,
  VaultCredentialSummary,
  VaultFillProxyCall,
  VaultGrantRecord,
  VaultGrantStatus,
  VaultHttpBasicProxyCall,
  VaultProxyOperation,
  VaultProxyResult,
} from './types.js'
