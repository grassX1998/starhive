import type { ReactNode } from 'react'

import styles from './CanvasHost.module.css'

export interface CanvasHostProps {
  className?: string
  children: ReactNode
}

/** 统一主展示区/编辑器画布宿主：严格约束 flex 子元素高度与裁剪边界。 */
export function CanvasHost({ className, children }: CanvasHostProps): ReactNode {
  return (
    <div className={`${styles.canvasHost}${className === undefined ? '' : ` ${className}`}`}>
      {children}
    </div>
  )
}
