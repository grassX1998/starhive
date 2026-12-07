const EMPTY_SEQ_SET: ReadonlySet<number> = new Set<number>()

/** 按 hostId 记录「已入队但尚未完成」的轮次触发条目 seq（构建上下文时排除，避免与实时尾部重复）。 */
export class HostPendingSeqs {
  private readonly byHost = new Map<string, Set<number>>()

  add(hostId: string, seq: number): void {
    let set = this.byHost.get(hostId)
    if (set === undefined) {
      set = new Set<number>()
      this.byHost.set(hostId, set)
    }
    set.add(seq)
  }

  remove(hostId: string, seq: number): void {
    const set = this.byHost.get(hostId)
    if (set === undefined) return
    set.delete(seq)
    if (set.size === 0) this.byHost.delete(hostId)
  }

  get(hostId: string): ReadonlySet<number> {
    return this.byHost.get(hostId) ?? EMPTY_SEQ_SET
  }

  has(hostId: string): boolean {
    return this.byHost.has(hostId)
  }

  clear(): void {
    this.byHost.clear()
  }
}
