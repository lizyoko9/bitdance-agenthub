type Release = () => void
type Acquire = (signal: AbortSignal) => Promise<Release>

// Tool requests can enter via a separately bundled MCP route in the same server.
const root = globalThis as typeof globalThis & { __agenthubDispatchSlots?: Map<string, DispatchSlot> }
const slots = root.__agenthubDispatchSlots ??= new Map<string, DispatchSlot>()

export class DispatchSlot {
  private held?: Release
  private acquiring?: Promise<void>
  private runId?: string
  private closed = false

  constructor(private acquire: Acquire, private signal: AbortSignal) {}

  async resume(childSignal?: AbortSignal): Promise<void> {
    const signal = childSignal ? AbortSignal.any([this.signal, childSignal]) : this.signal
    signal.throwIfAborted()
    if (this.closed) throw new Error('Dispatch slot has ended')
    if (this.held) return
    this.acquiring ??= this.acquire(signal).then(release => {
      if (this.closed || signal.aborted) {
        release()
        throw new Error('Dispatch slot cancelled while waiting')
      }
      this.held = release
    }).finally(() => { this.acquiring = undefined })
    await this.acquiring
  }

  bind(runId: string) {
    if (this.runId) slots.delete(this.runId)
    this.runId = runId
    slots.set(runId, this)
  }

  yield() {
    this.held?.()
    this.held = undefined
  }

  close() {
    this.closed = true
    if (this.runId) slots.delete(this.runId)
    this.yield()
  }
}

export async function waitOutsideDispatchSlot<T>(runId: string, signal: AbortSignal, wait: () => Promise<T>): Promise<T> {
  const slot = slots.get(runId)
  if (!slot) return wait()
  slot.yield()
  try {
    return await wait()
  } finally {
    if (slots.get(runId) !== slot) throw new Error('Dispatch attempt no longer active')
    await slot.resume(signal)
  }
}
