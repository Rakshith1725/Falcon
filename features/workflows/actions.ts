"use server"

import * as Sentry from "@sentry/nextjs"
import { auth } from "@clerk/nextjs/server"
import { runs, tasks } from "@trigger.dev/sdk"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { after } from "next/server"

import type { runWorkflowTask } from "@/features/workflows/tasks/run-workflow";

import { liveblocks } from "@/lib/liveblocks"
import { createWorkflow, deleteWorkflow, saveWorkflowGraph } from "@/features/workflows/data"
import { WorkflowGraph } from "@/lib/db/schema"
import { randomUUID } from "node:crypto"
import { freezeRun, isId, type ExecutionTarget } from "@/features/devices/execution"
import { executions } from "@/features/devices/execution-server"
import { currentOwner } from "@/features/devices/server"

export async function listExecutionTargets() {
  return executions.targets(await currentOwner())
}

export async function deviceRunOutcomes(workflow: string) {
  return executions.outcomes(await currentOwner(), workflow)
}

export async function acknowledgeDeviceReview(run: string) {
  await executions.review(await currentOwner(), run)
}

export async function createWorkflowAction(name: string) {
  const { orgId } = await auth()

  if (!orgId) {
    throw new Error("No active organization")
  }

  Sentry.getIsolationScope().setAttributes({ action: "createWorkflowAction", orgId })

  const workflow = await createWorkflow(orgId, name)

  Sentry.logger.info("Workflow created", { workflowId: workflow.id, orgId })

  revalidatePath("/workflows", "layout")
  redirect(`/workflows/${workflow.id}`)
}

export async function deleteWorkflowAction(id: string) {
  const { orgId } = await auth()

  if (!orgId) {
    throw new Error("No active organization")
  }

  Sentry.getIsolationScope().setAttributes({
    action: "deleteWorkflowAction",
    orgId,
    workflowId: id,
  })

  const workflow = await deleteWorkflow(orgId, id)

  if (!workflow) {
    Sentry.logger.warn("Workflow delete skipped — not found", { workflowId: id, orgId })
    throw new Error("Workflow not found")
  }

  // The workflow id doubles as its Liveblocks room id — clean it up too.
  await liveblocks.deleteRoom(id)

  Sentry.logger.info("Workflow deleted", { workflowId: id, orgId })

  revalidatePath("/workflows", "layout")
  redirect("/")
}

export async function runWorkflowAction({
  id,
  graph,
  target = process.env.BROWSER_MODE === "LOCAL" ? "worker" : "cloud",
}: {
  id: string
  graph: WorkflowGraph
  target?: ExecutionTarget
}) {
  const { orgId, userId } = await currentOwner()

  Sentry.getIsolationScope().setAttributes({
    action: "runWorkflowAction",
    orgId,
    workflowId: id,
  })
  const snapshot = freezeRun(graph, target)
  const { name } = await saveWorkflowGraph({
    orgId,
    id,
    graph: snapshot.graph,
  }).catch((error) => {
    Sentry.logger.warn("Workflow run blocked while saving graph", {
      workflowId: id,
      orgId,
    })
    throw error
  })
  const deviceRun = typeof target === "object" ? randomUUID() : undefined
  if (deviceRun && typeof target === "object")
    await executions.reserve({ orgId, userId }, target.deviceId, deviceRun, id)
  const handle = await tasks
    .trigger<typeof runWorkflowTask>(
      "run-workflow",
      { workflowId: id, orgId, userId, name, ...snapshot, deviceRun },
      {
        tags: [deviceRun ? `device:${id}:${userId}` : `workflow:${id}`],
        ...(deviceRun ? { maxAttempts: 2, ttl: "45s", metadata: { deviceRun }, idempotencyKey: deviceRun } : {}),
      }
    )
    .catch(async () => {
      if (deviceRun) await executions.release(deviceRun)
      throw new Error("Could not queue the workflow.")
    })

  Sentry.logger.info("Workflow run triggered", {
    workflowId: id,
    orgId,
    runId: handle.id,
    nodeCount: graph.nodes.length,
  })

  return handle
}

export async function cancelWorkflowRunAction(runId: string, deviceRun?: string) {
  const { userId, orgId } = await currentOwner()
  if (isId(deviceRun)) {
    // Persist the fence first, even if the orchestration service is unreachable.
    if (!await executions.cancel({ userId, orgId }, deviceRun)) return
    after(async () => {
      try {
        const run = await runs.retrieve<typeof runWorkflowTask>(runId)
        if (run.taskIdentifier === "run-workflow" && run.payload?.deviceRun === deviceRun &&
            run.payload.orgId === orgId && run.payload.userId === userId) await runs.cancel(runId)
      } catch {
        // The durable fence also applies when the worker's bounded wait ends.
      }
    })
    return
  }
  const run = await runs.retrieve<typeof runWorkflowTask>(runId)
  if (
    run.taskIdentifier !== "run-workflow" ||
    run.payload?.orgId !== orgId ||
    (run.payload.deviceRun && run.payload.userId !== userId)
  )
    throw new Error("Run unavailable")
  if (run.payload.deviceRun) {
    const requested = await executions.cancel({ userId, orgId }, run.payload.deviceRun)
    if (!requested) return
  }

  Sentry.getIsolationScope().setAttributes({
    action: "cancelWorkflowRunAction",
    orgId,
    runId,
  })

  await runs.cancel(runId)

  Sentry.logger.info("Workflow cancellation requested", { runId, orgId })
}
