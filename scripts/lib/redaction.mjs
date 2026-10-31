/**
 * Secret-canary scanning shared by sensitive-data assertions.
 *
 * The retired password/key enrollment runners are gone (WP15); this module
 * keeps the generic "a secret must never appear on a durable or diagnostic
 * surface" semantics for current token/PoP canaries. A caller passes the raw
 * secret and the surfaces to scan; the scanner covers the raw value plus the
 * common encodings (base64, base64url, hex) so a leak in a serialized DTO is
 * still caught.
 *
 * @module scripts/lib/redaction
 */

/** All simple encodings of a secret that must never be persisted. */
export function secretForms(secret) {
  const raw = String(secret)
  const bytes = Buffer.from(raw, 'utf8')
  return [
    { form: 'raw', value: raw },
    { form: 'base64', value: bytes.toString('base64') },
    { form: 'base64url', value: bytes.toString('base64url') },
    { form: 'hex', value: bytes.toString('hex') },
  ]
}

/** Return `{ form, value }` hits for `text` (a string or Buffer). */
export function scanSecret(text, secret) {
  const haystack = Buffer.isBuffer(text) ? text.toString('latin1') : String(text)
  return secretForms(secret).filter((entry) => haystack.includes(entry.value))
}

/** Throw if any of `secrets` appears in `text`; the error names the form only. */
export function assertNoSecret(text, secrets, label = 'surface') {
  for (const secret of secrets) {
    const hits = scanSecret(text, secret)
    if (hits.length > 0) {
      throw new Error(`${label} leaked a secret (${hits.map((hit) => hit.form).join(',')})`)
    }
  }
}

/** Scan a `{ path, bytes }` list and return the offending paths. */
export function leakedFiles(files, secrets) {
  const leaks = []
  for (const file of files) {
    const hits = secrets.flatMap((secret) => scanSecret(file.bytes, secret))
    if (hits.length > 0) leaks.push({ path: file.path, forms: hits.map((hit) => hit.form) })
  }
  return leaks
}

/** Replacement used in logs/evidence so a matched value is never echoed. */
export function redact(value, secrets) {
  let text = String(value)
  for (const secret of secrets) {
    for (const entry of secretForms(secret)) text = text.split(entry.value).join('[REDACTED]')
  }
  return text
}
