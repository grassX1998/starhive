#!/usr/bin/env node
/**
 * Minimal Anthropic-Messages-compatible mock upstream for RV-3.
 *
 * Behaviour is selected by the model id so one process can serve every case
 * without restarting:
 *   - model containing "error500" -> HTTP 500 with an Anthropic error body
 *   - model containing "slow"     -> holds the request open for 25s
 *   - anything else               -> a plain JSON assistant message
 *
 * Prints one JSON line with the chosen port on stdout, then serves until
 * SIGTERM. Per-model attempt counters are exposed at GET /stats (used to prove
 * dsh-llm-retry retried the 5xx).
 */
import http from 'node:http'

const attempts = Object.create(null)

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  console.error(`[mock-llm] ${req.method} ${req.url} model=${model} attempt=${attempts[model]} stream=${Boolean(body.stream)}`)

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

server.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ port: server.address().port }))
})

process.on('SIGTERM', () => server.close(() => process.exit(0)))
