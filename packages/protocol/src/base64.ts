/** 标准 base64 解码后的真实字节数（调用方已通过标准 base64 校验）。 */
export function base64DecodedBytes(encoded: string): number {
  if (encoded.length === 0) return 0
  let padding = 0
  if (encoded.endsWith('==')) padding = 2
  else if (encoded.endsWith('=')) padding = 1
  return (encoded.length / 4) * 3 - padding
}

/** 不用字面量字符集，避免正则转义歧义：A-Z a-z 0-9 + /，末尾最多两个 =。 */
export function isStandardBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false
  let bodyEnd = value.length
  while (bodyEnd > 0 && value[bodyEnd - 1] === '=') bodyEnd -= 1
  if (value.length - bodyEnd > 2) return false
  for (let index = 0; index < bodyEnd; index += 1) {
    const code = value.charCodeAt(index)
    const alphanumeric =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    if (!alphanumeric && code !== 43 && code !== 47) return false
  }
  return true
}
