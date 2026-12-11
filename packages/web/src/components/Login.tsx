import { useState, type FormEvent, type ReactNode } from 'react'

import { StarhiveBrandMark } from './CelestialIcons'

interface LoginProps {
  expired: boolean
  busy: boolean
  error: string
  onSubmit: (token: string) => void
}

export function Login({ expired, busy, error, onSubmit }: LoginProps): ReactNode {
  const [token, setToken] = useState('')

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    onSubmit(token.trim())
  }

  return (
    <div className="login">
      <form className="card" onSubmit={submit} aria-label="登录 starhive">
        <StarhiveBrandMark size="lg" />
        <h1>登录 starhive</h1>
        <p>{expired ? '登录已过期，请重新输入访问令牌。' : '输入访问令牌以继续。'}</p>
        <input
          className="input"
          type="password"
          autoComplete="off"
          placeholder="访问令牌"
          aria-label="访问令牌"
          aria-invalid={error !== ''}
          value={token}
          autoFocus
          onChange={event => setToken(event.target.value)}
        />
        {error === '' ? null : (
          <div className="formerr" role="alert">
            {error}
          </div>
        )}
        <button
          type="submit"
          className="btn pri"
          style={{ width: '100%', justifyContent: 'center', marginTop: 14, height: 34 }}
          disabled={busy}
        >
          {busy ? <span className="spin" aria-hidden="true" /> : null}
          {busy ? '登录中…' : '登录'}
        </button>
        <p className="muted small" style={{ marginTop: 12, marginBottom: 0, lineHeight: 1.5 }} data-testid="login-web-open-hint">
          本机免密打开：在终端运行 <code>starhive web open</code> 即可自动登录，无需手动输入令牌。
        </p>
      </form>
    </div>
  )
}
