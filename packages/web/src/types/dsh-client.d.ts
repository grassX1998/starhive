/**
 * Ambient declarations for shell-baseline modules and the DSH client loader.
 * These modules are provided by the DSH shell at runtime and are therefore
 * esbuild externals (see `build.client.mjs`).
 */
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type { ComponentType } from 'react'

  export interface IconProps {
    size?: number
    className?: string
  }

  /** Native product icons backed by the shell sprite (`dsw-icon-*`). */
  export const IconSearchOutlineRegular: ComponentType<IconProps>
  export const IconGoalOutlineRegular: ComponentType<IconProps>
  export const IconPlanOutlineRegular: ComponentType<IconProps>
  export const IconChevronDownOutlineRegular: ComponentType<IconProps>
}

interface Window {
  __ModuleLoader__: {
    load(definition: {
      id: string
      factory: (require: (id: string) => unknown) => unknown
    }): void
  }
}
