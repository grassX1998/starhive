import {
  botArchiveResponseSchema,
  botListResponseSchema,
  botTagsPutResponseSchema,
  botUpsertResponseSchema,
  type BotArchiveResponse,
  type BotListResponse,
  type BotTagsPutRequest,
  type BotTagsPutResponse,
  type BotUpsertInput,
  type BotUpsertResponse,
} from '@starhive/protocol'

import type { ApiRequestFn } from './transport'

/** Scenario Bot 注册表与领地标签 REST 子客户端（/api/bots*）。 */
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
}
