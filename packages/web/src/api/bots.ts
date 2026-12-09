import {
  botArchiveResponseSchema,
  botListResponseSchema,
  botTagsPutResponseSchema,
  botUpsertResponseSchema,
  discoverNodeProjectsResultSchema,
  incubateScenarioBotsResultSchema,
  onboardRemoteNodeResultSchema,
  remoteNodeProbeResultSchema,
  sshCredentialTicketResponseSchema,
  type BotArchiveResponse,
  type BotListResponse,
  type BotTagsPutRequest,
  type BotTagsPutResponse,
  type BotUpsertInput,
  type BotUpsertResponse,
  type DiscoverNodeProjectsRequest,
  type DiscoverNodeProjectsResult,
  type IncubateScenarioBotsRequest,
  type IncubateScenarioBotsResult,
  type OnboardRemoteNodeRequest,
  type OnboardRemoteNodeResult,
  type RemoteNodeProbeResult,
  type SshCredentialSubmitInput,
  type SshCredentialTicketResponse,
  type SshTargetInput,
} from '@starhive/protocol'

import type { ApiRequestFn } from './transport'

/** Scenario Bot 注册表、领地标签与 Vibe Onboarding REST 子客户端（/api/bots* & /api/onboarding/*）。 */
export class BotsApi {
  constructor(private readonly request: ApiRequestFn) {}

  listBots(): Promise<BotListResponse> {
    return this.request('GET', '/api/bots', botListResponseSchema)
  }

  upsertBot(input: BotUpsertInput): Promise<BotUpsertResponse> {
    return this.request('POST', '/api/bots', botUpsertResponseSchema, input)
  }

  archiveBot(botId: string): Promise<BotArchiveResponse> {
    return this.request('DELETE', `/api/bots/${encodeURIComponent(botId)}`, botArchiveResponseSchema)
  }

  putBotTags(input: BotTagsPutRequest): Promise<BotTagsPutResponse> {
    return this.request('PUT', '/api/bots/tags', botTagsPutResponseSchema, input)
  }

  submitSshCredential(input: SshCredentialSubmitInput): Promise<SshCredentialTicketResponse> {
    return this.request('POST', '/api/onboarding/ssh-credential', sshCredentialTicketResponseSchema, input)
  }

  probeOnboardingNode(target: SshTargetInput): Promise<RemoteNodeProbeResult> {
    return this.request('POST', '/api/onboarding/probe', remoteNodeProbeResultSchema, target)
  }

  deployOnboardingNode(req: OnboardRemoteNodeRequest): Promise<OnboardRemoteNodeResult> {
    return this.request('POST', '/api/onboarding/deploy', onboardRemoteNodeResultSchema, req)
  }

  discoverOnboardingProjects(req: DiscoverNodeProjectsRequest): Promise<DiscoverNodeProjectsResult> {
    return this.request('POST', '/api/onboarding/discover', discoverNodeProjectsResultSchema, req)
  }

  incubateOnboardingBots(req: IncubateScenarioBotsRequest): Promise<IncubateScenarioBotsResult> {
    return this.request('POST', '/api/onboarding/incubate', incubateScenarioBotsResultSchema, req)
  }
}
