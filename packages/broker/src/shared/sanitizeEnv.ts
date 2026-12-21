const SENSITIVE_ENV_RE =
  /(KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|COOKIE|PRIVATE|MAGPIE)/i

/** 剔除包含敏感关键字的环境变量，供受控子进程（cron gate、task setupCommand 等）复用。 */
export function sanitizeSubprocessEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue
    if (SENSITIVE_ENV_RE.test(k)) continue
    env[k] = v
  }
  return env
}
