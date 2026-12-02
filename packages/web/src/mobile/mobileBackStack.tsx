import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react'

type BackHandler = () => boolean

interface MobileBackStackApi {
  register(handler: BackHandler): () => void
  dispatch(): boolean
}

const MobileBackStackContext = createContext<MobileBackStackApi | null>(null)

/**
 * 移动端统一返回键浮层拦截上下文（LIFO 栈）：
 * - Bottom Sheet / 弹窗打开时压栈注册关闭回调；
 * - Android 返回键触发时优先消费栈顶浮层，确保遵循
 *   「浮层/Sheet → 软键盘 → 二级页退栈 → 切回首页 → 2 秒双击退出」的严格优先级。
 */
export function MobileBackStackProvider(props: {
  children: ReactNode
  apiRef?: { current: MobileBackStackApi | null }
}): ReactNode {
  const stackRef = useRef<BackHandler[]>([])

  const api = useRef<MobileBackStackApi>({
    register(handler: BackHandler): () => void {
      stackRef.current.push(handler)
      return () => {
        const idx = stackRef.current.lastIndexOf(handler)
        if (idx !== -1) stackRef.current.splice(idx, 1)
      }
    },
    dispatch(): boolean {
      for (let i = stackRef.current.length - 1; i >= 0; i -= 1) {
        const handler = stackRef.current[i]
        if (handler && handler()) return true
      }
      return false
    },
  }).current

  if (props.apiRef) props.apiRef.current = api

  return (
    <MobileBackStackContext.Provider value={api}>
      {props.children}
    </MobileBackStackContext.Provider>
  )
}

/** 浮层组件在打开态注册返回键关闭回调。 */
export function useMobileBackHandler(active: boolean, onBack: () => void): void {
  const ctx = useContext(MobileBackStackContext)
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack

  useEffect(() => {
    if (!active || ctx === null) return
    return ctx.register(() => {
      onBackRef.current()
      return true
    })
  }, [active, ctx])
}
