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

for (const scenario of ["unknown", "missing", "interpolation", "prepare", "flush", "publish", "act"]) {
  test("task stops dependents on " + scenario + " failure", async t => {
    const workflow = await loadTask()
    let dependents = 0, executions = 0
    const input = graph(scenario === "unknown" ? "constructor" : "act")
    nodeExecutors.extract = () => { dependents++ }
    nodeExecutors.act = () => { executions++; return {success:scenario !== "act"} }
    if (scenario === "missing") delete nodeExecutors.act
    if (scenario === "interpolation") input.nodes[1].data.values.url = null
    if (scenario === "prepare" || scenario === "publish") {
      const original = metadata.set
      let once = true
      t.mock.method(metadata, "set", (key,value) => {
        if (once && value[1].status === (scenario === "prepare" ? "running" : "done")) {
          once = false
          throw new Error("secret-input")
        }
        original(key,value)
      })
    }
    if (scenario === "flush")
      t.mock.method(metadata, "flush", async () => { throw new Error("secret-input") })
    await assert.rejects(workflow.run({graph:input, target:"cloud"},context), AbortTaskRunError)
    assert.equal(dependents, 0)
    assert.equal(executions, ["act", "publish"].includes(scenario) ? 1 : 0)
    assert.deepEqual(steps.at(-1).map(s => s.status), ["done","failed","pending"])
    assert.doesNotMatch(JSON.stringify(steps.at(-1)), /secret-input/)
  })
}

test("cloud and development retries never replay a previous consequential action", async () => {
  const workflow = await loadTask()
  let counter = 0
  nodeExecutors["send-email"] = () => ({count:++counter})
  nodeExecutors.extract = () => { throw new Error("fixture") }
  for (const target of ["worker","cloud"]) {
    const input = {graph:graph("send-email"),target}
    await assert.rejects(workflow.run(input, context), AbortTaskRunError)
    const previous = counter
    assert.equal(steps.at(-1)[1].output.count, previous)
    await assert.rejects(workflow.run(input, {...context,ctx:{attempt:{number:2}}}), /Review/)
    assert.equal(counter, previous)
  }
  assert.equal(counter, 2)
})

test("an uncertain device operation aborts the worker without another attempt", async () => {
  const workflow = await loadTask()
  let browserCount = 1, released = 0
  nodeExecutors["open-url"] = () => { browserCount++ }
  wait.createToken = async () => ({id:"wait"})
  executions.dispatch = async () => { throw new Error("claim lost") }
  executions.canRetry = async () => false
  executions.release = async () => { released++ }
  const input = {graph:graph("open-url"),target:{deviceId:"fixture"},deviceRun:"fixture-run"}
  for (const number of [1,2])
    await assert.rejects(workflow.run(input,{...context,ctx:{attempt:{number}}}),AbortTaskRunError)
  assert.equal(browserCount,1)
  assert.equal(released,2)
  assert.deepEqual(steps.at(-1).map(step=>step.status),["done","failed","pending"])
})

test("the dashboard keeps stop identity, execution outcome and orchestration status separate", async () => {
  const {executionLabel, reconcileRuns, stopControls, displaySteps} = await import("../features/devices/outcome.ts")
  const cloud = {id:"cloud-id",target:"Browserbase",isLive:true,status:"EXECUTING",updatedAt:new Date(100)}
  const local = {id:"local-id",target:"PC",deviceRun:"device-run",isLive:true,status:"WAITING",updatedAt:new Date(100)}
  const controls = stopControls(reconcileRuns([], [local,cloud]))
  assert.deepEqual(controls, [{id:"local-id",target:"PC",deviceRun:"device-run"},
    {id:"cloud-id",target:"Browserbase",deviceRun:undefined}])
  const finished = {...local,status:"FAILED",isLive:false,updatedAt:new Date(200)}
  assert.deepEqual(stopControls(reconcileRuns([finished], [cloud,local])),[controls[1]])
  assert.match(executionLabel("FAILED",{state:"completed"}),/Result saved.*FAILED/)
  const recovered = displaySteps([], "FAILED", {step:"extract", state:"completed", extraction:"Saved heading"})
  assert.equal(recovered[0].output.extraction,"Saved heading")
  const running = [{nodeId:"open",status:"running"}]
  for (const [state, review, expected] of [
    ["lost","required","uncertain"],["lost","clear","lost"],
    ["cancelled","clear","cancelled"],["cancelling","clear","interrupted"],
  ]) assert.equal(displaySteps(running,"FAILED",{step:"open",state,review})[0].status,expected)
  assert.equal(displaySteps(running,"FAILED")[0].status,"interrupted")
  assert.match(executionLabel("EXECUTING",{state:"cancelled"}),/Local stop confirmed.*unconfirmed/)
  assert.match(executionLabel("CANCELED",{state:"cancelling"}),/requested.*Trigger.dev cancellation confirmed/)
  assert.match(executionLabel("FAILED",{state:"lost",review:"required"}),/uncertain/)
})

test("dashboard aborts slow refreshes, preserves valid data, and resumes serially", async t => {
  const {watchExecution} = await import("../features/devices/outcome.ts")
  t.mock.timers.enable({apis:["setTimeout"]})
  let inFlight = 0, errors = 0, count = 0
  const snapshots = []
  t.mock.method(globalThis,"fetch",async (_url,{signal}) => {
    assert.equal(++inFlight,1)
    try {
      if (++count === 2) await new Promise((_, reject) => signal.addEventListener("abort",reject))
      return Response.json({devices:[],outcomes:[{state:"cancelling",id:count}]})
    } finally { inFlight-- }
  })
  const close = watchExecution("workflow", s=>snapshots.push(s.outcomes[0].id),()=>errors++)
  const advance = async ms => { t.mock.timers.tick(ms); await new Promise(resolve=>setImmediate(resolve)) }
  await advance(0)
  await advance(1000)
  await advance(4000)
  assert.deepEqual(snapshots,[1])
  assert.equal(errors,1)
  await advance(1000)
  close()
  await advance(5000)
  assert.deepEqual(snapshots,[1,3])
})

test("Trigger.dev cancellation fences only its owned device run", async () => {
  const workflow = await loadTask()
  const stopped = []
  executions.cancel = async (...args) => stopped.push(args)
  await workflow.onCancel({payload:{userId:"owner",orgId:"team",deviceRun:"intended"}})
  await workflow.onCancel({payload:{userId:"owner",orgId:"team",target:"cloud"}})
  assert.deepEqual(stopped,[[{userId:"owner",orgId:"team"},"intended"]])
})

test("unresponsive orchestration has a bounded unconfirmed state", async t => {
  const {requestCancellation} = await import("../features/devices/outcome.ts")
  t.mock.timers.enable({apis:["setTimeout"]})
  let fenced = false
  const result = requestCancellation(async () => (fenced = true), () => new Promise(()=>{}))
  await new Promise(resolve=>setImmediate(resolve))
  t.mock.timers.tick(10000)
  assert.equal(await result,"unconfirmed")
  assert.equal(fenced,true)
})
