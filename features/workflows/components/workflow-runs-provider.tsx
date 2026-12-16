"use client"

import { createContext, useContext, useEffect, useMemo, useState } from "react"
import type { DeviceOutcome } from "@/features/devices/execution"
import { activeTask, displaySteps, executionLabel, outcomeLabel, reconcileRuns, watchExecution, type DashboardSnapshot } from "@/features/devices/outcome"
import { useRealtimeRunsWithTag } from "@trigger.dev/react-hooks"

import type { RunStep, runWorkflowTask } from "@/features/workflows/tasks/run-workflow"

type WorkflowRun = ReturnType<
  typeof useRealtimeRunsWithTag<typeof runWorkflowTask>
>["runs"][number]

interface WorkflowRunsContextValue {
  runs: WorkflowRun[]
  outcomes: DeviceOutcome[]
  devices: DashboardSnapshot["devices"]
  unavailable: boolean
  error?: Error
}

const WorkflowRunsContext = createContext<WorkflowRunsContextValue | null>(null)

interface WorkflowRunsProviderProps {
  workflowId: string
  userId: string
  // A Public Access Token scoped to read this workflow's runs, minted on the
  // server (auth.createPublicToken) and handed down as a prop.
  accessToken: string
  children: React.ReactNode
}

// Only the signed-in owner's device tag carries device step outputs.
export function WorkflowRunsProvider({
  workflowId,
  userId,
  accessToken,
  children,
}: WorkflowRunsProviderProps) {
  const { runs, error } = useRealtimeRunsWithTag<typeof runWorkflowTask>(
    `workflow:${workflowId}`,
    { accessToken }
  )

  const deviceRuns = useRealtimeRunsWithTag<typeof runWorkflowTask>(`device:${workflowId}:${userId}`, { accessToken })
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>({ outcomes: [], devices: [] })
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => watchExecution(workflowId, next => {
    setSnapshot(next)
    setUnavailable(false)
  }, () => setUnavailable(true)), [workflowId, userId])
  const [previous, setPrevious] = useState<WorkflowRun[]>([])
  const current = reconcileRuns(previous, [...runs, ...deviceRuns.runs])
  if (current.length !== previous.length || current.some((run, i) =>
      run.id !== previous[i].id || run.status !== previous[i].status ||
      run.updatedAt.getTime() !== previous[i].updatedAt.getTime())) {
    setPrevious(current)
  }
  const value: WorkflowRunsContextValue = {
    runs: current, ...snapshot, unavailable, error: error ?? deviceRuns.error,
  }

  return (
    <WorkflowRunsContext.Provider value={value}>
      {children}
    </WorkflowRunsContext.Provider>
  )
}

export function useWorkflowRuns() {
  const ctx = useContext(WorkflowRunsContext)
  if (!ctx) {
    throw new Error(
      "useWorkflowRuns must be used within a WorkflowRunsProvider"
    )
  }
  return ctx
}

// A run is still producing steps while it's queued or executing.
function isRunLive(run: WorkflowRun, outcomes: DeviceOutcome[]): boolean {
  const outcome = outcomes.find(row => row.id === run.metadata?.deviceRun)
  return activeTask(run.status) && outcome?.state !== "completed" && !outcomeLabel(outcome)
}

// The steps of a run, wherever they live. Prefer the run's final output steps
// (guaranteed once it succeeds) and fall back to the live metadata steps the
// task publishes while it runs — a failed or in-flight run only has the latter.
function stepsForRun(run: WorkflowRun, outcomes: DeviceOutcome[]): RunStep[] {
  const metadataSteps = run.metadata?.steps as RunStep[] | undefined
  const outcome = outcomes.find(row => row.id === run.metadata?.deviceRun)
  return displaySteps(run.output?.steps ?? metadataSteps ?? [], run.status, outcome)
}

interface LatestRunSteps {
  steps: RunStep[]
  // True while the latest run is queued or executing — i.e. still producing steps.
  isLive: boolean
}

// The steps of the most recent run, plus whether it's still going.
export function useLatestRunSteps(): LatestRunSteps {
  const { runs, outcomes } = useWorkflowRuns()

  return useMemo<LatestRunSteps>(() => {
    const latest = runs.reduce<WorkflowRun | undefined>((newest, run) => {
      if (!newest || run.createdAt > newest.createdAt) return run
      return newest
    }, undefined)

    if (!latest) return { steps: [], isLive: false }

    return { steps: stepsForRun(latest, outcomes), isLive: isRunLive(latest, outcomes) }
  }, [runs, outcomes])
}

function targetLabel(run: WorkflowRun, outcomes: DeviceOutcome[]) {
  if (run.metadata?.deviceRun)
    return outcomes.find(row => row.id === run.metadata?.deviceRun)?.name ?? "Paired device"
  const target = run.metadata?.executionTarget ?? run.payload?.target
  return target === "cloud" ? "Browserbase" : target === "worker" ? "Development worker" : "Workflow"
}

// The Browserbase session id a finished run drove, read from its final output so
// a panel can fetch the replay. Only the output carries it — the recording lags
// the session close, so the live metadata never has it — so an in-flight or
// failed run reports undefined.
function sessionIdForRun(run: WorkflowRun): string | undefined {
  return run.output?.browserbaseSessionId
}

// One run flattened for the console: its identity and status, whether it's still
// live, and its steps with everything each one produced.
export interface ConsoleRun {
  id: string
  status: string
  target: string
  deviceRun?: string
  createdAt: Date
  isLive: boolean
  steps: RunStep[]
  // The Browserbase session id to replay, present only once the run has finished.
  browserbaseSessionId?: string
}

// Every run, newest first, with its steps resolved — the full history a console
// panel below the canvas renders as a list of runs to drill into.
export function useConsoleRuns(): ConsoleRun[] {
  const { runs, outcomes } = useWorkflowRuns()

  return useMemo<ConsoleRun[]>(
    () =>
      [...runs]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((run) => ({
          id: run.id,
          status: executionLabel(run.status, outcomes.find(row => row.id === run.metadata?.deviceRun)),
          deviceRun: typeof run.metadata?.deviceRun === "string" ? run.metadata.deviceRun : undefined,
          target: targetLabel(run, outcomes),
          createdAt: run.createdAt,
          isLive: isRunLive(run, outcomes),
          steps: stepsForRun(run, outcomes),
          browserbaseSessionId: sessionIdForRun(run),
        })),
    [runs, outcomes]
  )
}
