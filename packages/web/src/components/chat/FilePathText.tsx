import type { ReactNode } from 'react'

import { shortenDisplayPath, splitDisplayPath } from './toolKind'

/**
 * 渲染文件路径：按项目 cwd / 设备 home 缩短绝对路径，并拆成「目录（弱化、优先省略）+ / + 文件名（保留完整）」。
 * 完整原始路径保留在 `title` 中供悬停查看。
 */
export function FilePathText({
  path,
  cwd,
  deviceHome,
  className = 'p',
  prefix,
  title,
}: {
  path: string
  cwd?: string
  deviceHome?: string
  className?: string
  /** 可选前缀文本（例如单条工具卡标题中的「读取文件」）。 */
  prefix?: string
  title?: string
}): ReactNode {
  const display = shortenDisplayPath(path, cwd, deviceHome)
  const parts = splitDisplayPath(display)
  const tooltip = title ?? path

  if (parts === null) {
    const text = prefix === undefined ? display : `${prefix} ${display}`
    return (
      <span className={className} title={tooltip}>
        {text}
      </span>
    )
  }

  return (
    <span className={`${className} p-path`} title={tooltip}>
      {prefix === undefined ? null : (
        <>
          <span className="p-prefix">{prefix}</span>{' '}
        </>
      )}
      <span className="p-dir">{parts.dir}</span>
      <span className="p-sep">/</span>
      <span className="p-name">{parts.name}</span>
    </span>
  )
}
