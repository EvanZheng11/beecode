/**
 * 跨窗口页签交接的状态机（纯逻辑，React 无关）。
 *
 * 源先冻结并给出唯一 transferId；目标只把快照放进不可见的暂存表；确认
 * 原生页面已经交给目标、目标也已经提交并开放编辑后，源才移除原件。
 * 任何一步失败都只回滚这一步，源的原页签始终留着。
 */

export interface TransferSnapshot<TRecord = unknown> {
  /** 派发时页签记录的完整快照；release/finish 必须逐字段比对这个对象。 */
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

let nextTransferSeq = 0
let nextStagingSeq = 0

/** transferId 全局唯一：同内容、同 id 的两次交接也不能互相冒充。 */
export function newTransferId(): string {
  nextTransferSeq += 1
  return `transfer-${nextTransferSeq}-${Date.now().toString(36)}`
}

export function newStagingToken(): string {
  nextStagingSeq += 1
  return `stage-${nextStagingSeq}-${Date.now().toString(36)}`
}

/**
 * 目标暂存表。键是 stagingToken；一个 transferId 同时最多有一份暂存，
 * 重复相同 transferId 时返回原 token（幂等），不同 transferId 撞同一个
 * tab id 必须冲突，绝不按“内容相同”当作同一次接收。
 */
export class IncomingStaging<TRecord = unknown> {
  private readonly byToken = new Map<
    string,
    {
      transferId: string
      sourceWindowId: string
      sourceEpoch: number
      snapshot: TransferSnapshot<TRecord>
      index?: number
    }
  >()

  stage(params: {
    stagingToken: string
    transferId: string
    sourceWindowId: string
    sourceEpoch: number
    snapshot: TransferSnapshot<TRecord>
    index?: number
    occupiedTabIds: ReadonlySet<string>
  }): StageResult {
    const { stagingToken, transferId, snapshot } = params
    if (!stagingToken || !transferId || !snapshot?.tab) {
      return { ok: false, reason: "invalid" }
    }
    for (const staged of this.byToken.values()) {
      if (staged.transferId !== transferId) continue
      // 同一份交接的重试：只认原暂存，不改内容、不追加副本。
      if (
        staged.sourceWindowId !== params.sourceWindowId ||
        staged.sourceEpoch !== params.sourceEpoch ||
        !sameValue(staged.snapshot, snapshot)
      ) {
        return { ok: false, reason: "invalid" }
      }
      // 同一次交接、同一份快照才幂等：不插入第二份，也不换 token。
      return { ok: true, stagingToken: findKey(this.byToken, transferId)! }
    }
    const tabId = tabIdOf(snapshot.tab)
    if (!tabId || params.occupiedTabIds.has(tabId)) {
      return { ok: false, reason: "collision" }
    }
    this.byToken.set(stagingToken, {
      transferId,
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

  delete(stagingToken: string): void {
    this.byToken.delete(stagingToken)
  }

  /** 有多少份暂存没有提交也没有回滚 —— 目标关闭时用它排查泄漏。 */
  get size(): number {
    return this.byToken.size
  }
}

function findKey(map: Map<string, { transferId: string }>, transferId: string) {
  for (const [key, value] of map)
    if (value.transferId === transferId) return key
  return null
}

function tabIdOf(record: unknown): string | null {
  if (!record || typeof record !== "object") return null
  const id = (record as { id?: unknown }).id
  return typeof id === "string" && id.length > 0 ? id : null
}

/** 结构相等，而非“看起来是同一个页面”。 */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
