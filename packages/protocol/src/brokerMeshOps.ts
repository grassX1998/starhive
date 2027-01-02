import {
  accountAdoptLocalBodySchema,
  accountAdoptLocalPeerResponseSchema,
  accountLendBodySchema,
  accountLendResponseSchema,
  accountRevokeBodySchema,
  accountRevokeResponseSchema,
  accountStatusBodySchema,
  accountStatusResponseSchema,
} from './accountMesh.js'
import {
  agentConfigFetchSkillBlobBodySchema,
  agentConfigFetchSkillSourceBodySchema,
  agentConfigFetchSkillSourceResponseSchema,
  agentConfigSkillSourceSyncResponseSchema,
  agentConfigSyncSkillSourceBodySchema,
} from './agentConfig.js'
import { chunkedDataResponseSchema, emptyObjectSchema } from './common.js'
import {
  brokerDirectUpdateBodySchema,
  directorySyncBodySchema,
  nodeWebConfigResponseSchema,
  nodeWebConfigSetBodySchema,
  peerUsageQueryBodySchema,
  peerUsageQueryResponseSchema,
  projectAddResponseSchema,
  projectPathBodySchema,
  projectsChangedBodySchema,
  projectsListResponseSchema,
  proxyIssueUpstreamAuthBodySchema,
  proxyIssueUpstreamAuthResponseSchema,
} from './mesh.js'
import {
  sudoAuditRequestSchema,
  sudoAuditResponseSchema,
  sudoExecRequestSchema,
  sudoExecResponseSchema,
  sudoStatusResponseSchema,
} from './sudo.js'
import {
  tailnetIssueClientPreAuthKeyRequestSchema,
  tailnetIssueClientPreAuthKeyResponseSchema,
  tailnetPolicyPublishRequestSchema,
  tailnetPolicyPublishResponseSchema,
  tailnetPolicyRollbackRequestSchema,
  tailnetPolicySimulateRequestSchema,
  tailnetPolicySimulateResponseSchema,
  tailnetPolicyStateResponseSchema,
  tailnetPolicyValidateRequestSchema,
  tailnetPolicyValidateResponseSchema,
} from './tailnetPolicy.js'
import {
  telemetryPullClustersBodySchema,
  telemetryPullClustersResponseSchema,
} from './telemetry.js'
import { usageReportBodySchema, usageReportResponseSchema } from './usage.js'
import { workspaceSyncMessageSchema } from './workspaceSync.js'

/** mesh.v1 / workspace.v1 / tailnet-admin P2P 与用量上报 op 定义（拆出以保持 broker.ts 精简）。 */
export const brokerMeshOps = {
  'usage.report': {
    kind: 'req',
    direction: 'broker->gateway',
    body: usageReportBodySchema,
    response: usageReportResponseSchema,
  },
  'projects.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: emptyObjectSchema,
    response: projectsListResponseSchema,
  },
  'projects.add': {
    kind: 'req',
    direction: 'gateway->broker',
    body: projectPathBodySchema,
    response: projectAddResponseSchema,
  },
  'projects.remove': {
    kind: 'req',
    direction: 'gateway->broker',
    body: projectPathBodySchema,
    response: emptyObjectSchema,
  },
  'projects.changed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: projectsChangedBodySchema,
  },
  'node.webConfig.get': {
    kind: 'req',
    direction: 'gateway->broker',
    body: emptyObjectSchema,
    response: nodeWebConfigResponseSchema,
  },
  'node.webConfig.set': {
    kind: 'req',
    direction: 'gateway->broker',
    body: nodeWebConfigSetBodySchema,
    response: nodeWebConfigResponseSchema,
  },
  'usage.query': {
    kind: 'req',
    direction: 'gateway->broker',
    body: peerUsageQueryBodySchema,
    response: peerUsageQueryResponseSchema,
  },
  'directory.sync': {
    kind: 'evt',
    direction: 'gateway->broker',
    body: directorySyncBodySchema,
  },
  'workspace.sync': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: workspaceSyncMessageSchema,
  },
  'tailnet.policy.get': {
    kind: 'req',
    direction: 'gateway->broker',
    body: emptyObjectSchema,
    response: tailnetPolicyStateResponseSchema,
  },
  'tailnet.policy.validate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: tailnetPolicyValidateRequestSchema,
    response: tailnetPolicyValidateResponseSchema,
  },
  'tailnet.policy.publish': {
    kind: 'req',
    direction: 'gateway->broker',
    body: tailnetPolicyPublishRequestSchema,
    response: tailnetPolicyPublishResponseSchema,
  },
  'tailnet.policy.rollback': {
    kind: 'req',
    direction: 'gateway->broker',
    body: tailnetPolicyRollbackRequestSchema,
    response: tailnetPolicyPublishResponseSchema,
  },
  'tailnet.policy.simulate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: tailnetPolicySimulateRequestSchema,
    response: tailnetPolicySimulateResponseSchema,
  },
  'tailnet.issueClientPreAuthKey': {
    kind: 'req',
    direction: 'gateway->broker',
    body: tailnetIssueClientPreAuthKeyRequestSchema,
    response: tailnetIssueClientPreAuthKeyResponseSchema,
  },
  'broker.directUpdate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: brokerDirectUpdateBodySchema,
    response: emptyObjectSchema,
  },
  'agentConfig.syncSkillSource': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigSyncSkillSourceBodySchema,
    response: agentConfigSkillSourceSyncResponseSchema,
  },
  'agentConfig.fetchSkillSource': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigFetchSkillSourceBodySchema,
    response: agentConfigFetchSkillSourceResponseSchema,
  },
  'agentConfig.fetchSkillBlob': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigFetchSkillBlobBodySchema,
    response: chunkedDataResponseSchema,
  },
  'sudo.status': {
    kind: 'req',
    direction: 'gateway->broker',
    body: emptyObjectSchema,
    response: sudoStatusResponseSchema,
  },
  'sudo.exec': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sudoExecRequestSchema,
    response: sudoExecResponseSchema,
  },
  'sudo.audit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sudoAuditRequestSchema,
    response: sudoAuditResponseSchema,
  },
  'telemetry.pullClusters': {
    kind: 'req',
    direction: 'gateway->broker',
    body: telemetryPullClustersBodySchema,
    response: telemetryPullClustersResponseSchema,
  },
  'proxy.issueUpstreamAuth': {
    kind: 'req',
    direction: 'gateway->broker',
    body: proxyIssueUpstreamAuthBodySchema,
    response: proxyIssueUpstreamAuthResponseSchema,
  },
  'account.lend': {
    kind: 'req',
    direction: 'gateway->broker',
    body: accountLendBodySchema,
    response: accountLendResponseSchema,
  },
  'account.status': {
    kind: 'req',
    direction: 'gateway->broker',
    body: accountStatusBodySchema,
    response: accountStatusResponseSchema,
  },
  'account.revoke': {
    kind: 'req',
    direction: 'gateway->broker',
    body: accountRevokeBodySchema,
    response: accountRevokeResponseSchema,
  },
  'account.adoptLocal': {
    kind: 'req',
    direction: 'gateway->broker',
    body: accountAdoptLocalBodySchema,
    response: accountAdoptLocalPeerResponseSchema,
  },
} as const
