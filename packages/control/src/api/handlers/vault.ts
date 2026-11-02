/**
 * Vault routes. Every secret-bearing payload is validated by the contracts
 * schema before it reaches `VaultService`; responses keep the original DTO
 * shapes (no credential material is echoed).
 */
import {
  vaultIssueInputSchema,
  vaultProxyInputSchema,
  vaultPutInputSchema,
  vaultRevokeInputSchema,
  vaultUnlockInputSchema,
} from '@starhive/contracts'
import { emptySchema, parse } from './validation.js'
import type { HandlerScope, RouteTable } from './types.js'

export function createVaultRoutes(scope: HandlerScope): RouteTable {
  const { deps, principal } = scope

  return {
    'vault/unlock': (payload) => {
      const input = parse(vaultUnlockInputSchema, payload, 'vault/unlock')
      const resume = deps.vault.unlock(input.passphrase)
      return { unlocked: true, ...resume }
    },

    'vault/lock': (payload) => {
      parse(emptySchema, payload ?? {}, 'vault/lock')
      deps.vault.lock()
      return { unlocked: false }
    },

    'vault/status': (payload) => {
      parse(emptySchema, payload ?? {}, 'vault/status')
      return deps.vault.status()
    },

    'vault/put': (payload) => {
      const input = parse(vaultPutInputSchema, payload, 'vault/put')
      return deps.vault.put(principal, input)
    },

    'vault/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'vault/list')
      return { credentials: deps.vault.list(principal) }
    },

    'vault/grants': (payload) => {
      parse(emptySchema, payload ?? {}, 'vault/grants')
      return { grants: deps.vault.listGrants(principal) }
    },

    'vault/issue': (payload) => {
      const input = parse(vaultIssueInputSchema, payload, 'vault/issue')
      return deps.vault.issue(principal, input)
    },

    'vault/revoke': (payload) => {
      const input = parse(vaultRevokeInputSchema, payload, 'vault/revoke')
      return deps.vault.revoke(principal, input.grantId, input.reason)
    },

    'vault/proxy': async (payload) => {
      const input = parse(vaultProxyInputSchema, payload, 'vault/proxy')
      return deps.vault.useProxy(principal, input)
    },
  }
}
