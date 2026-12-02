export function buildDesktopHostBundle(options?: {
  entryPoint?: string
  outFile?: string
}): Promise<{ outFile: string; inputCount: number; bytes: number }>

export function assertZeroNativeHostBundle(
  metafile: { inputs?: Record<string, unknown> },
  outFilePath: string,
): { inputCount: number; bytes: number }
