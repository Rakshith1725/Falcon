import type { RunStep } from "../workflows/tasks/run-workflow"
import type { DeviceOutcome } from "./execution"

// A durable device fence must survive an unavailable orchestration service.
// Only the realtime run status can confirm orchestration cancellation.
export async function requestCancellation(fence: () => Promise<boolean>, cancelTask: () => Promise<unknown>) {
  if (!await fence()) return "terminal"
  // Bound the UI wait by the existing acknowledgement window. A late
  // orchestration response cannot reopen the durable device fence.
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      cancelTask().then(() => "requested" as const),
      new Promise<"unconfirmed">(resolve => {
        timer = setTimeout(() => resolve("unconfirmed"), 10000)
      }),
    ])
  } catch {
    return "unconfirmed"
  } finally {
    clearTimeout(timer)
  }
}

export function outcomeLabel(outcome?: DeviceOutcome) {
  if (!outcome) return
  if (outcome.state === "cancelling") return "Cancellation requested"
  const review = outcome.review === "required" ? ". Outcome uncertain. Review required" : ""
  if (outcome.state === "cancelled") return "Cancellation confirmed" + review
  if (outcome.state === "lost") return "Connection lost" + review
  if (outcome.state === "failed") return "Device step failed"
}

export const activeTask = (status: string) =>
  ["QUEUED", "EXECUTING", "WAITING", "REATTEMPTING", "PENDING_VERSION", "DELAYED"].includes(status)

export function executionLabel(status: string, outcome?: DeviceOutcome) {
  const label = outcomeLabel(outcome)
  if (outcome?.state === "cancelled" || outcome?.state === "cancelling") {
    const local = outcome.state === "cancelled" ? label?.replace("Cancellation confirmed", "Local stop confirmed") : label
    const task = status === "CANCELED" ? "Trigger.dev cancellation confirmed"
      : activeTask(status) ? "Trigger.dev cancellation unconfirmed" : "Trigger.dev " + status
    return local + " · " + task
  }
  if (outcome?.state === "completed" && status !== "COMPLETED")
    return activeTask(status) ? "Result saved · awaiting workflow" : "Result saved · workflow " + status
  if (status === "CANCELED" && outcome && !label) return "Trigger.dev cancelled · local stop unconfirmed"
  return label ?? status
}

export function displaySteps(source: RunStep[], status: string, outcome?: DeviceOutcome): RunStep[] {
  const steps = [...source]
  if (outcome?.state === "completed" && outcome.step && typeof outcome.extraction === "string" &&
      !steps.some(step => step.nodeId === outcome.step)) {
    steps.push({ nodeId: outcome.step, type: "extract", title: "Extract", status: "done" })
  }
  const label = outcomeLabel(outcome)
  return steps.map((step): RunStep => {
    if (outcome?.step === step.nodeId && outcome.state === "completed" && typeof outcome.extraction === "string")
      return { ...step, status: "done", output: { extraction: outcome.extraction }, error: undefined }
    if (step.status === "done") return step
    if (label && step.nodeId === outcome?.step) {
      const state = outcome.review === "required" ? "uncertain" :
        outcome.state === "lost" ? "lost" : outcome.state === "cancelled" ? "cancelled" :
        outcome.state === "cancelling" ? "interrupted" : "failed"
      return { ...step, status: state, error: label }
    }
    if (step.status === "running" && !activeTask(status))
      return { ...step, status: status === "CANCELED" ? "cancelled" : "interrupted",
        error: "Execution interrupted. Review the last action before retrying." }
    return step
  })
}

export type DashboardSnapshot = {
  outcomes: DeviceOutcome[]
  devices: { id: string; name: string; status: "online" | "offline" }[]
}

// Serialize network requests and abort the transport, including body reads.
// The timeout is one normal refresh interval, below the 10-second lease.
export function watchExecution(workflow: string, update: (snapshot: DashboardSnapshot) => void,
  unavailable: () => void) {
  let closed = false
  let request: AbortController | undefined
  let timer: ReturnType<typeof setTimeout>
  async function refresh() {
    const controller = new AbortController()
    request = controller
    const limit = setTimeout(() => controller.abort(), 4000)
    let interval = 1000
    try {
      const response = await fetch("/api/devices/execution?workflow=" + encodeURIComponent(workflow),
        { signal: controller.signal, cache: "no-store", redirect: "error" })
      if (!response.ok) throw new Error("Status unavailable")
      const snapshot: DashboardSnapshot = await response.json()
      if (closed || controller.signal.aborted) return
      if (!Array.isArray(snapshot.outcomes) || !Array.isArray(snapshot.devices)) throw new Error("Invalid status")
      update(snapshot)
      if (!snapshot.outcomes.some(row => row.state === "cancelling")) interval = 4000
    } catch {
      if (!closed) unavailable()
    } finally {
      clearTimeout(limit)
      if (!closed) timer = setTimeout(refresh, interval)
    }
  }
  void refresh()
  return () => { closed = true; clearTimeout(timer); request?.abort() }
}

type RunVersion = { id: string; status: string; updatedAt: Date }

// Realtime channels can arrive out of order. A terminal run can't reopen,
// and control identity always comes from the same run as its visible label.
export function reconcileRuns<T extends RunVersion>(previous: T[], incoming: T[]): T[] {
  const known = new Map(previous.map(run => [run.id, run]))
  const rows = new Map<string,T>()
  for (const run of incoming) {
    const prior = rows.get(run.id) ?? known.get(run.id)
    rows.set(run.id, prior && (prior.updatedAt > run.updatedAt ||
      (!activeTask(prior.status) && activeTask(run.status))) ? prior : run)
  }
  return [...rows.values()]
}

export function stopControls<T extends {id:string; isLive:boolean; deviceRun?:string; target:string}>(runs: T[]) {
  return runs.filter(run => run.isLive).map(({id, deviceRun, target}) => ({ id, deviceRun, target }))
}
