/** 千位以上用 1.2k 形式，避免上下文环/详情里出现长数字。 */
export function formatTokenCount(value: number): string {
  if (value < 1000) return String(value)
  const digits = value >= 100_000 ? 0 : 1
  return `${(value / 1000).toFixed(digits)}k`
}
