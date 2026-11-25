import type { ErrorCode } from '@starhive/protocol'

import type { BrokerDomainError } from '../shared/errors.js'

/** SCM 凭据、远端托管 API（GitHub/GitLab）与 PR/MR 操作失败。 */
export class ScmError extends Error implements BrokerDomainError {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ScmError'
    this.code = code
  }
}
