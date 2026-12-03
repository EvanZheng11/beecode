/**
 * 跨窗口页签交接的状态机（纯逻辑，React 无关）。
 *
 * 源冻结后，目标暂存并预留页签身份。协调器确认源已退役后才发布。
 */

export interface TransferSnapshot<TRecord = unknown> {
  tab: TRecord
  preview: boolean
}

export interface PreparedTransfer<TRecord = unknown> {
  transferId: string
  tabId: string
  epoch: number
  snapshot: TransferSnapshot<TRecord>
  index: number
}

export type StageResult =
  | { ok: true; stagingToken: string }
  | { ok: false; reason: "invalid" | "collision" }

/**
 * 目标暂存表。键是 stagingToken；一个 transferId 同时最多有一份暂存，
 * 重复相同 transferId 时返回原 token（幂等），不同 transferId 撞同一个
 * tab id 必须冲突，绝不按“内容相同”当作同一次接收。
 */
export class IncomingStaging<TRecord = unknown> {
  private readonly byToken = new Map<
    string,
    {
      windowId: string
      sourceWindowId: string
      sourceEpoch: number
      snapshot: TransferSnapshot<TRecord>
      index?: number
    }
  >()

  stage(params: {
    transferId: string
    windowId: string
    sourceWindowId: string
    sourceEpoch: number
    snapshot: TransferSnapshot<TRecord>
    index?: number
    occupiedTabIds: ReadonlySet<string>
  }): StageResult {
    const { transferId: stagingToken, snapshot } = params
    if (!stagingToken || !snapshot?.tab) {
      return { ok: false, reason: "invalid" }
    }
    const staged = this.byToken.get(stagingToken)
    if (staged) {
      // 同一份交接的重试：只认原暂存，不改内容、不追加副本。
      if (
        staged.sourceWindowId !== params.sourceWindowId ||
        staged.windowId !== params.windowId ||
        staged.sourceEpoch !== params.sourceEpoch ||
        tabIdOf(staged.snapshot.tab) !== tabIdOf(snapshot.tab)
      ) {
        return { ok: false, reason: "invalid" }
      }
      return { ok: true, stagingToken }
    }
    const tabId = tabIdOf(snapshot.tab)
    if (!tabId || this.hasTab(tabId) || params.occupiedTabIds.has(tabId)) {
      return { ok: false, reason: "collision" }
    }
    this.byToken.set(stagingToken, {
      windowId: params.windowId,
      sourceWindowId: params.sourceWindowId,
      sourceEpoch: params.sourceEpoch,
      snapshot,
      index: params.index,
    })
    return { ok: true, stagingToken }
  }

  get(stagingToken: string) {
    return this.byToken.get(stagingToken)
  }

  hasTab(tabId: string): boolean {
    for (const staged of this.byToken.values()) {
      if (tabIdOf(staged.snapshot.tab) === tabId) return true
    }
    return false
  }

  delete(stagingToken: string): void {
    this.byToken.delete(stagingToken)
  }

  /** 有多少份暂存没有提交也没有回滚 —— 目标关闭时用它排查泄漏。 */
  get size(): number {
    return this.byToken.size
  }
}

function tabIdOf(record: unknown): string | null {
  if (!record || typeof record !== "object") return null
  const id = (record as { id?: unknown }).id
  return typeof id === "string" && id.length > 0 ? id : null
}
