/** 在字符串或错误消息中脱敏所有非空密钥（含 URL 编码形式）。 */
export function redactSecrets(input: string, secrets: readonly (string | undefined)[]): string {
  const unique = new Set<string>()
  for (const raw of secrets) {
    if (raw === undefined || raw.length === 0) continue
    unique.add(raw)
    try {
      const encoded = encodeURIComponent(raw)
      if (encoded.length > 0) unique.add(encoded)
    } catch {
      // ignore invalid surrogate
    }
  }
  if (unique.size === 0) return input
  let output = input
  const sorted = [...unique].sort((a, b) => b.length - a.length)
  for (const secret of sorted) {
    if (output.includes(secret)) {
      output = output.split(secret).join('***')
    }
  }
  return output
}
