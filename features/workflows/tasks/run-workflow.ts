import toposort from "toposort"
import { AbortTaskRunError, logger, metadata, task, wait } from "@trigger.dev/sdk"
import { checkedOutput } from "@/features/workflows/lib/step-result"
import type { WorkflowGraph } from "@/lib/db/schema"
import type { ExecutionTarget } from "@/features/devices/execution"
import { executions } from "@/features/devices/execution-server"
import type { DeserializedJson } from "@trigger.dev/core"
import type { Stagehand } from "@browserbasehq/stagehand"
import { createWorkflowBrowser } from "@/features/workflows/lib/workflow-browser"
import { nodeExecutors } from "@/features/workflows/nodes/node-executors"
import {
  interpolate,
  type NodeOutputs,
} from "@/features/workflows/lib/interpolate"
import { getWorkflow } from "@/features/workflows/data"
import type { NodeType } from "@/features/workflows/nodes/node-registry"

// One entry per node the run will walk, published to the run's metadata under
// "steps" so the canvas — and the run console below it — can watch each node
// move through its lifecycle live and inspect what it produced.
export type RunStep = {
  nodeId: string
  // The node's registry type (for its icon/accent) and title, denormalized so
  // the console can render a step without re-reading the graph.
  type: NodeType
  title: string
  status: "pending" | "running" | "done" | "failed" | "cancelled" | "interrupted" | "lost" | "uncertain"
  // Wall-clock time the executor took, set once the step leaves "running".
  durationMs?: number
  // Whatever the executor returned, kept for the console's per-step detail view.
  output?: unknown
  // Only a fixed diagnostic is safe to publish here.
  error?: string
}

type RunInput = { workflowId: string; orgId: string; userId?: string; name?: string;
  graph?: WorkflowGraph; target?: ExecutionTarget; deviceRun?: string }

export const runWorkflowTask = task({
  id: "run-workflow",
  // One local profile has one active browser shared by all local runs.
  queue: process.env.BROWSER_MODE === "LOCAL" ? { concurrencyLimit: 1 } : undefined,
  async onCancel({ payload }: { payload: RunInput }) {
    if (payload.deviceRun && payload.userId) {
      await executions.cancel({ userId: payload.userId, orgId: payload.orgId }, payload.deviceRun)
    }
  },
  run: async ({ workflowId, orgId, graph, name, target, deviceRun }: RunInput, { ctx, signal }) => {
    // An infrastructure retry can re-enter after a click, Agent or email.
    // Only the paired-device path has durable receipts for safe replay.
    if (ctx.attempt.number > 1 && (!deviceRun || typeof target !== "object" || !target))
      throw new AbortTaskRunError("Execution interrupted. Review earlier actions before another attempt.")
    const workflow = graph ? { graph, name } : await getWorkflow(orgId, workflowId)
    if (!workflow?.graph) throw new Error(`Workflow ${workflowId} has no graph`)

    const { nodes, edges } = workflow.graph
    const byId = new Map(nodes.map((n) => [n.id, n]))

    // Run only connected nodes — anything touching an edge. Orphans dropped on
    // the canvas are skipped. toposort orders them and throws on a cycle.
    const connected = new Set(edges.flatMap((e) => [e.source, e.target]))
    const order = toposort
      .array(
        nodes.map((n) => n.id),
        edges.map((e) => [e.source, e.target])
      )
      .filter((id) => connected.has(id))

    logger.log("Running workflow", { steps: order.length })

    // Seed every step as "pending" up front and publish, so the canvas can render
    // the full run as a list of spinners before any node starts. type and title
    // are denormalized from the graph so the console can label each step without
    // it. We mutate these entries in place and re-publish on every status change.
    const steps: RunStep[] = order.map((nodeId) => {
      const node = byId.get(nodeId)!
      return {
        nodeId,
        type: node.data?.type,
        title: typeof node.data?.title === "string" ? node.data.title : "Unknown step",
        status: "pending",
      }
    })

    // steps carries an arbitrary `output`, which is wider than trigger's
    // DeserializedJson metadata type; the values are JSON at runtime, so cast at
    // this one boundary rather than constraining the shape the console reads.
    const publishSteps = () =>
      metadata.set("steps", steps as unknown as DeserializedJson[])

    let stagehand: Stagehand | undefined
    const getStagehand = async () => {
      if (stagehand) return stagehand
      if (target === "worker" && process.env.BROWSER_MODE !== "LOCAL") {
        throw new Error("Select a development worker configured for LOCAL mode.")
      }
      stagehand = await createWorkflowBrowser(ctx.environment.type, orgId, target === "cloud")
      try {
        await stagehand.init()
      } catch (error) {
        // Transport errors may include the private debugger WebSocket URL.
        if (target !== "cloud" && process.env.BROWSER_MODE === "LOCAL") {
          throw new Error("Could not attach to Falcon Chrome. Check the debugging port and leave a tab open.")
        }
        throw error
      }
      return stagehand
    }

    // Each node's result, keyed by its id, so later nodes can pull from it.
    // Because we walk in dependency order, every id a node references is already
    // populated by the time we run it.
    const outputs: NodeOutputs = {}

    try {
      for (let i = 0; i < order.length; i++) {
        const id = order[i]
        const step = steps[i]
        const node = byId.get(id)!
        const startedAt = Date.now()
        let failure = "Step execution failed."
        try {
          signal.throwIfAborted()
          if (i === 0 && deviceRun) metadata.set("deviceRun", deviceRun)
          logger.log("Running step", { index: i })
          if (step.type === "start") {
            step.status = "done"
            publishSteps()
            continue
          }
          const executor = Object.hasOwn(nodeExecutors, step.type) && nodeExecutors[step.type]
          if (!executor || typeof executor !== "function") {
            failure = "Unsupported workflow action."
            throw new Error(failure)
          }
          step.status = "running"
          publishSteps()
          await metadata.flush()
          const values = Object.fromEntries(
            Object.entries(node.data.values).map(([key, text]) => [
              key, interpolate({ text, outputs }),
            ])
          )
          signal.throwIfAborted()
          let output: unknown
          if (typeof target === "object") {
            const type = node.data.type
            if (!deviceRun || (type !== "open-url" && type !== "extract")) throw new Error("Unsupported device step")
            const token = await wait.createToken({ timeout: "90s", idempotencyKey: `${deviceRun}:${id}` })
            signal.throwIfAborted()
            const operation = await executions.dispatch(deviceRun, id, {
              type, value: type === "open-url" ? values.url : values.instruction,
            }, token.id)
            let text = operation.text
            if (text === undefined && operation.wait) {
              // A lost wakeup can time out even when Postgres accepted the
              // result on time. Only a matching persisted receipt can advance.
              await wait.forToken(operation.wait)
              text = await executions.result(deviceRun, id)
            }
            if (text === undefined) throw new Error("Missing device result.")
            output = type === "extract" ? { extraction: text } : { url: values.url, title: text }
          } else {
            output = checkedOutput(await executor({ values, getStagehand }))
          }
          outputs[id] = output
          step.output = output
          step.status = "done"
          step.durationMs = Date.now() - startedAt
          publishSteps()
          await metadata.flush()
        } catch {
          // Flush the "failed" state before the throw unwinds the run: a thrown run
          // returns no output, so this flushed metadata is the only way the canvas
          // ever learns which node failed — and the only place its error survives.
          step.status = signal.aborted ? "cancelled" : "failed"
          step.durationMs = Date.now() - startedAt
          step.error = signal.aborted ? "Execution cancelled." :
            deviceRun ? "Device step stopped. Check the run status." : failure
          try {
            publishSteps()
            await metadata.flush()
          } catch {
            // A broken metadata channel must never turn an executor failure
            // into an automatic retry of an unprotected browser action.
            logger.log("Step status unavailable", { index: i })
          }
          if (deviceRun && ctx.attempt.number < 2 && !signal.aborted &&
              await executions.canRetry(deviceRun).catch(() => true))
            throw new Error(step.error)
          if (deviceRun && !signal.aborted) await executions.release(deviceRun).catch(() => {})
          throw new AbortTaskRunError(step.error)
        }
      }
      return { steps, browserbaseSessionId: stagehand?.browserbaseSessionID }
    } finally {
      // In v3 this disconnects an externally attached CDP context. Cloud
      // sessions retain their original end-of-run cleanup behavior.
      await stagehand?.close().catch(() => {
        throw new AbortTaskRunError("Browser cleanup failed.")
      })
    }
  },
})
