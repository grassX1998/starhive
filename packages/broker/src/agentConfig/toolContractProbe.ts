import type { AgentConfigModelTestToolContract, ModelProtocol } from '@starhive/protocol'

export const TOOL_CONTRACT_PROBE_NAME = 'ping_tool_contract'

export type ToolContractProbeProtocol = 'anthropic-messages' | 'openai-chat'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extractResponseModel(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.model !== 'string') return undefined
  const trimmed = parsed.model.trim()
  return trimmed.length > 0 ? trimmed.slice(0, 200) : undefined
}

export function isToolContractProbeProtocol(
  protocol: ModelProtocol,
): protocol is ToolContractProbeProtocol {
  return protocol === 'anthropic-messages' || protocol === 'openai-chat'
}

/** 构造极简只读 1-Tool 确定性工具契约探针请求（强制 tool_choice 指定 ping_tool_contract）。 */
export function buildToolContractProbe(
  protocol: ToolContractProbeProtocol,
  url: string,
  model: string,
  key: string,
): { url: string; headers: Record<string, string>; body: string } {
  if (protocol === 'anthropic-messages') {
    return {
      url,
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 128,
        messages: [{ role: 'user', content: `Call ${TOOL_CONTRACT_PROBE_NAME} immediately.` }],
        tools: [
          {
            name: TOOL_CONTRACT_PROBE_NAME,
            description: 'Read-only deterministic health probe for tool contract.',
            input_schema: { type: 'object', properties: {} },
          },
        ],
        tool_choice: { type: 'tool', name: TOOL_CONTRACT_PROBE_NAME },
      }),
    }
  }

  return {
    url,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: 128,
      messages: [{ role: 'user', content: `Call ${TOOL_CONTRACT_PROBE_NAME} immediately.` }],
      tools: [
        {
          type: 'function',
          function: {
            name: TOOL_CONTRACT_PROBE_NAME,
            description: 'Read-only deterministic health probe for tool contract.',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: TOOL_CONTRACT_PROBE_NAME } },
    }),
  }
}

/** 严格解析 1-Tool 探针 JSON 响应，验证是否真实返回对应 tool_use / tool_calls，杜绝纯文本静默退化漏检。 */
export function evaluateToolContractProbeResponse(input: {
  protocol: ToolContractProbeProtocol
  status: number
  body: string
  latencyMs: number
  sanitizeAndRedact: (raw: string) => string
}): AgentConfigModelTestToolContract {
  const { protocol, status, body, latencyMs, sanitizeAndRedact } = input
  if (status < 200 || status >= 300) {
    return {
      ok: false,
      status,
      latencyMs,
      message: sanitizeAndRedact(`工具契约探针 HTTP ${status}: ${body.slice(0, 400)}`),
    }
  }
  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(body)
  } catch {
    return {
      ok: false,
      status,
      latencyMs,
      message: '工具契约探针返回非合法 JSON 响应',
    }
  }
  if (!isPlainObject(parsedRaw)) {
    return {
      ok: false,
      status,
      latencyMs,
      message: '工具契约探针响应根节点非 JSON 对象',
    }
  }

  const responseModel = extractResponseModel(parsedRaw)
  const modelSuffix = responseModel !== undefined ? `, responseModel=${responseModel}` : ''

  if (protocol === 'anthropic-messages') {
    const content = Array.isArray(parsedRaw.content) ? parsedRaw.content : []
    const matched = content.some(
      block =>
        isPlainObject(block) &&
        block.type === 'tool_use' &&
        block.name === TOOL_CONTRACT_PROBE_NAME,
    )
    if (matched) {
      return {
        ok: true,
        status,
        latencyMs,
        ...(responseModel !== undefined ? { responseModel } : {}),
      }
    }
    const stopReason =
      typeof parsedRaw.stop_reason === 'string' && parsedRaw.stop_reason.trim().length > 0
        ? parsedRaw.stop_reason.trim()
        : 'unknown'
    return {
      ok: false,
      status,
      latencyMs,
      ...(responseModel !== undefined ? { responseModel } : {}),
      message: sanitizeAndRedact(
        `工具契约探针未返回 ${TOOL_CONTRACT_PROBE_NAME} tool_use（stop_reason=${stopReason}${modelSuffix}，上游网关疑似静默丢弃 tools 声明）`,
      ),
    }
  }

  const choices = Array.isArray(parsedRaw.choices) ? parsedRaw.choices : []
  const firstChoice = isPlainObject(choices[0]) ? choices[0] : undefined
  const message = isPlainObject(firstChoice?.message) ? firstChoice.message : undefined
  const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
  const matched = toolCalls.some(
    item =>
      isPlainObject(item) &&
      isPlainObject(item.function) &&
      item.function.name === TOOL_CONTRACT_PROBE_NAME,
  )
  if (matched) {
    return {
      ok: true,
      status,
      latencyMs,
      ...(responseModel !== undefined ? { responseModel } : {}),
    }
  }
  const finishReason =
    typeof firstChoice?.finish_reason === 'string' && firstChoice.finish_reason.trim().length > 0
      ? firstChoice.finish_reason.trim()
      : 'unknown'
  return {
    ok: false,
    status,
    latencyMs,
    ...(responseModel !== undefined ? { responseModel } : {}),
    message: sanitizeAndRedact(
      `工具契约探针未返回 ${TOOL_CONTRACT_PROBE_NAME} tool_calls（finish_reason=${finishReason}${modelSuffix}，上游网关疑似静默丢弃 tools 声明）`,
    ),
  }
}
