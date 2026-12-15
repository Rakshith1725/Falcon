import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { test } from "node:test"
import { agent } from "../features/workflows/nodes/agent.ts"

// Load the actual task with in-process SDK and provider boundaries. Only the
// task module's imports are redirected. No environment files or clients load.
const taskURL = new URL("../features/workflows/tasks/run-workflow.ts", import.meta.url)
const steps = []
const diagnostics = []
export const task = definition => definition
export class AbortTaskRunError extends Error {}
export const logger = { log: (...args) => diagnostics.push(args) }
export const metadata = {
  set(key, value) {
    if (key === "steps") steps.push(structuredClone(value))
  },
  async flush() {},
}
export const executions = {}
export const wait = {}
export const createWorkflowBrowser = () => assert.fail("Unexpected browser")
export const getWorkflow = () => assert.fail("Expected a frozen graph")
export const nodeExecutors = {}

async function loadTask() {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === taskURL.href) {
        if (specifier.startsWith("@/features/workflows/lib/") && !specifier.endsWith("/workflow-browser"))
          return { shortCircuit: true, url: new URL("../" + specifier.slice(2) + ".ts", import.meta.url).href }
        if (specifier === "@trigger.dev/sdk" || specifier.startsWith("@/"))
          return { shortCircuit: true, url: import.meta.url }
      }
      return next(specifier, context)
    },
  })
  try {
    return (await import(taskURL)).runWorkflowTask
  } finally {
    hooks.deregister()
  }
}

function graph(first) {
  return {
    nodes: ["start", first, "extract"].map(type => ({
      id: type, data: { type, title: "Private fixture title", values: { instruction: "h1", url: "https://test.invalid" } },
    })),
    edges: [{ source: "start", target: first }, { source: first, target: "extract" }],
  }
}

const context = { ctx: { attempt: { number: 1 } }, signal: new AbortController().signal }

test("Agent success=false fails the step, leaves its dependent pending and hides diagnostics", async () => {
  const workflow = await loadTask()
  let dependents = 0
  nodeExecutors.agent = () => agent({ instruction: "fixture", stagehand: {
    agent: () => ({ execute: async () => ({ success: false, message: "ws://fixture/devtools/browser/private" }) }),
  } })
  nodeExecutors.extract = () => { dependents++ }
  await assert.rejects(workflow.run({ graph: graph("agent"), target: "cloud" }, context), AbortTaskRunError)
  assert.equal(dependents, 0)
  assert.deepEqual(steps.at(-1).map(step => step.status), ["done", "failed", "pending"])
  assert.equal(steps.at(-1)[1].error, "Step execution failed.")
  assert.doesNotMatch(JSON.stringify(diagnostics), /private|ws:|devtools/i)
  assert.doesNotMatch(JSON.stringify(steps), /ws:|devtools/i)
})

test("worker retry reuses a completed step and reads a saved result after a lost wakeup", async () => {
  const workflow = await loadTask()
  nodeExecutors["open-url"] = nodeExecutors.extract = () => assert.fail("Unexpected worker execution")
  const waits = []
  const keys = []
  wait.createToken = async ({ idempotencyKey }) => {
    keys.push(idempotencyKey)
    return { id: idempotencyKey }
  }
  wait.forToken = async id => {
    waits.push(id)
    return { ok: false }
  }
  let attempts = 0
  executions.dispatch = async (_run, step) => {
    if (step === "open-url") return { text: "Portal title" }
    if (++attempts === 1) throw new Error("private transport details")
    return { wait: "persisted-wait" }
  }
  executions.canRetry = async () => true
  executions.result = async () => "Visible heading"
  const input = { graph: graph("open-url"), target: { deviceId: "fixture" }, deviceRun: "fixture-run" }
  await assert.rejects(workflow.run(input, context), { message: "Device step stopped. Check the run status." })
  const output = await workflow.run(input, { ...context, ctx: { attempt: { number: 2 } } })
  assert.deepEqual(keys.slice(0, 2), keys.slice(2))
  assert.deepEqual(waits, ["persisted-wait"])
  assert.equal(output.steps[2].output.extraction, "Visible heading")
  assert.doesNotMatch(JSON.stringify(diagnostics), /Visible heading|private/i)
})
