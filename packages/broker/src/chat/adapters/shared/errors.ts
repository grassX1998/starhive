/**
 * 跨引擎通用的错误文本分类规则（认证优先，其次网络/上游服务不可用，其余归引擎内部）。
 * 各 Adapter 仍可在调用前处理引擎特有的结构化状态码。
 */
export function classifyAdapterError(message: string): 'auth' | 'network' | 'engine' {
  if (
    /(401|403|unauthori[sz]ed|unauthor|invalid[ _-]?(api[ _-]?)?(key|token)|api[ _-]?key|authenticat|authorization|forbidden|not logged|credential|billing|credit|permission denied)/i.test(
      message,
    )
  ) {
    return 'auth'
  }
  if (
    /(econnrefused|econnreset|econn|etimedout|enotfound|eai_again|network|socket|connection|fetch failed|stream disconnected|timed? ?out|timeout|超时|\bdns\b|\b(429|500|502|503|504|52[0-9])\b|service unavailable|bad gateway|gateway timeout|too many requests|rate[ _-]?limit|overloaded|at capacity|upstream|proxy error|unexpected status 5\d\d)/i.test(
      message,
    )
  ) {
    return 'network'
  }
  return 'engine'
}
