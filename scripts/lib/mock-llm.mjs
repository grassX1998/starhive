/**
 * Minimal Anthropic-Messages-compatible mock upstream (formerly rv3/mock-llm).
 *
 * Behaviour is selected by the model id so one process can serve every case:
 *   - model containing "error500" -> HTTP 500 with an Anthropic error body
 *   - model containing "slow"     -> holds the request open for 25s
 *   - anything else               -> a plain JSON or SSE assistant message
 *
 * `startMockLlm()` is the shared-fixture form. Running this file directly keeps
 * the historical CLI behaviour: it prints `{"port":N}` and serves until
 * SIGTERM. GET /stats returns per-model attempt counters.
 *
 * @module scripts/lib/mock-llm
 */
import http from 'node:http'
import { pathToFileURL } from 'node:url'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** Start the mock on an ephemeral loopback port. */
export async function startMockLlm({ host = '127.0.0.1', port = 0 } = {}) {
  const attempts = Object.create(null)
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ attempts }))
      return
    }
    const pathname = (req.url ?? '').split('?')[0]
    if (req.method !== 'POST' || !pathname.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
      return
    }

    let body = {}
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'bad json' }))
      return
    }

    const model = String(body.model ?? '')
    attempts[model] = (attempts[model] ?? 0) + 1

    if (model.includes('error500')) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: 'mock upstream 500 internal server error' },
        }),
      )
      return
    }

    if (model.includes('slow')) {
      await sleep(25_000)
      if (res.destroyed || res.writableEnded) return
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'msg_mock_slow',
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'slow response finished' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      )
      return
    }

    // Streaming requests need Anthropic SSE frames; the pi-ai adapter rejects
    // a plain JSON body when stream=true.
    if (body.stream === true) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const frames = [
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              id: 'msg_mock_ok',
              type: 'message',
              role: 'assistant',
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
        ],
        [
          'content_block_start',
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        ],
        [
          'content_block_delta',
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'mock ok' },
          },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 1 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ]
      for (const [event, data] of frames) {
        if (res.destroyed || res.writableEnded) return
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      }
      res.end()
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'msg_mock_ok',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'mock ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    )
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  return {
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    attempts,
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  const mock = await startMockLlm()
  console.log(JSON.stringify({ port: mock.port }))
  process.on('SIGTERM', () => mock.close().then(() => process.exit(0)))
}
