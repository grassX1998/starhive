/**
 * Minimal DSH-compatible tool-definition builder (docs/21 §4.7, docs/09 §2).
 *
 * `control` does not depend on `@deepseek-ai/dsh-tools` at compile time; dshkit
 * forwards a definition object to the host's `ctx.tools.register`. The host
 * expects the *compiled* JSON-Schema shape produced by `defineTool`, so this
 * module compiles the author-facing parameter DSL into that subset:
 *
 * ```
 * { type: 'object', properties: { … }, required?: [...] }
 * ```
 *
 * Only the schema features used by the nine M1 tools are supported; anything
 * else is rejected at construction time rather than silently accepted.
 *
 * @module @starhive/control/mainagent/tool-schema
 */
import { MainagentToolError } from './context.js'

export type JsonSchemaType =
  | 'object'
  | 'array'
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'null'

/** Enforced JSON-Schema subset (mirrors dsh-tools `JsonSchemaNode`). */
export interface JsonSchemaNode {
  type?: JsonSchemaType
  oneOf?: JsonSchemaNode[]
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  additionalProperties?: boolean
  items?: JsonSchemaNode
  enum?: Array<string | number | boolean | null>
  const?: string | number | boolean | null
  description?: string
}

/** Author-facing parameter property (DSH's `ParameterPropertySpec`). */
export interface ParameterSpec {
  type?: JsonSchemaType | 'json'
  description?: string
  required?: true
  enum?: ReadonlyArray<string | number | boolean | null>
  const?: string | number | boolean | null
  items?: ParameterSpec
  properties?: Record<string, ParameterSpec>
  additionalProperties?: boolean
  oneOf?: readonly ParameterSpec[]
}

export type ParameterMap = Record<string, ParameterSpec>

/** A validated canonical result rendered as one text block. */
export interface ToolContentBlock {
  readonly type: 'text'
  readonly text: string
}

/** Compiled definition accepted by `ctx.tools.register` / dshkit.registerTool. */
export interface CompiledToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaNode
  readonly output: {
    readonly schema: JsonSchemaNode
    render(args: unknown, value: unknown): ToolContentBlock[]
  }
  readonly timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  execute(args: unknown, exec: unknown): Promise<unknown>
}

function compileNode(spec: ParameterSpec, path: string): JsonSchemaNode {
  if (spec.oneOf !== undefined) {
    if (spec.oneOf.length < 2) {
      throw new MainagentToolError(
        'invalid_tool_definition',
        `${path}.oneOf needs at least two branches`,
      )
    }
    return {
      oneOf: spec.oneOf.map((branch, index) =>
        compileNode(branch, `${path}.oneOf[${index}]`),
      ),
      ...(spec.description === undefined ? {} : { description: spec.description }),
    }
  }

  const node: JsonSchemaNode = {}
  if (spec.description !== undefined) node.description = spec.description
  if (spec.enum !== undefined) node.enum = [...spec.enum]
  if (spec.const !== undefined) node.const = spec.const

  if (spec.type === 'json') {
    // DSH compiles the author-only `json` node to an annotation-only schema.
    return node
  }
  if (spec.type !== undefined) node.type = spec.type

  if (spec.type === 'array') {
    node.items = spec.items === undefined ? {} : compileNode(spec.items, `${path}[]`)
  }
  if (spec.type === 'object') {
    const properties: Record<string, JsonSchemaNode> = {}
    for (const [key, value] of Object.entries(spec.properties ?? {})) {
      properties[key] = compileNode(value, `${path}.${key}`)
    }
    node.properties = properties
    node.additionalProperties = spec.additionalProperties ?? true
  }
  return node
}

/** Compile the implicit open parameter root. */
export function compileParameters(spec: ParameterMap): JsonSchemaNode {
  const properties: Record<string, JsonSchemaNode> = {}
  const required: string[] = []
  for (const [key, value] of Object.entries(spec)) {
    properties[key] = compileNode(value, key)
    if (value.required === true) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

/** Text-only result projection (transcript bodies stay out of tool context). */
export function textResult(value: unknown): ToolContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/** Build one definition with DSH's compiled shape. */
export function defineMainagentTool(options: {
  name: string
  description: string
  parameters: ParameterMap
  timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  execute(args: unknown, exec: unknown): Promise<unknown>
}): CompiledToolDefinition {
  return {
    name: options.name,
    description: options.description,
    parameters: compileParameters(options.parameters),
    output: {
      schema: {},
      render: (_args, value) => textResult(value),
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.isConcurrencySafe === undefined
      ? {}
      : { isConcurrencySafe: options.isConcurrencySafe }),
    execute: options.execute,
  }
}
