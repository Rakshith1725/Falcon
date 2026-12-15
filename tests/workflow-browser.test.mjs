import assert from "node:assert/strict"
import { fork, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import html from "next/dist/compiled/node-html-parser/index.js"
import { setTimeout as delay } from "node:timers/promises"
import { attachCompanionBrowser, createWorkflowBrowser } from "../features/workflows/lib/workflow-browser.ts"
import { openUrl } from "../features/workflows/nodes/open-url.ts"
import { act } from "../features/workflows/nodes/act.ts"
import { observe } from "../features/workflows/nodes/observe.ts"
import { extract } from "../features/workflows/nodes/extract.ts"
import { openWorkflowTab, readHeading, navigateApproved } from "../companion/browser.mjs"
import { lockProfile } from "../companion/profile.mjs"
import { serveDevice } from "../companion/session.mjs"
import { WebSocketServer } from "ws"

const org = "fixture-org"
const fixturePage = await readFile(new URL("./fixtures/signed-in.html", import.meta.url), "utf8")

test("remote cancellation acknowledges only after disconnecting automation", async () => {
  const events = []
  const worker = new EventEmitter()
  worker.send = () => events.push("open")
  worker.kill = () => { events.push("detach"); worker.emit("exit") }
  const signal = new AbortController().signal
  await serveDevice({
    signal, origin: "https://test.invalid", launch: () => worker,
    notify: message => events.push(message),
    post: async (action, body, request) => {
      if (action === "poll") {
        if (events.length) return { run: "demo", cancel: true }
        return { run: "demo", command: { run: "demo", command: { type: "open-url" },
          operation: randomUUID(), claim: randomUUID(), deadline: new Date(Date.now() + 15000).toISOString() } }
      }
      if (action === "stop") {
        assert.ok(request instanceof AbortSignal)
        assert.equal(body.stopped, true)
        events.push("ack")
        return { ...body, state: "cancelled" }
      }
    },
  })
  assert.deepEqual(events, ["open", "Cancellation requested.", "detach", "ack", "Cancellation confirmed."])
})

test("device reads only the literal heading and fails closed", async t => {
  const document = html.parse(fixturePage)
  const origin = "https://test.invalid"
  const logs = ["log", "error", "warn", "debug", "info"].map(key => t.mock.method(console, key, () => {}))
  const model = t.mock.fn(() => { throw new Error("Unexpected inference") })
  const requests = t.mock.method(globalThis, "fetch", model)
  const page = { extract: model, evaluate(fn, approved) {
    return runInNewContext(`(${fn.toString()})(approved)`, { document, location: {origin}, approved, console })
  } }
  assert.equal(await readHeading(page, origin, "h1"), "Test account")
  await assert.rejects(readHeading(page, "https://other.invalid", "h1"), /left the approved origin/)
  await assert.rejects(readHeading(page, origin, "summarize my account"), /literal h1/)
  document.querySelector("h1").remove()
  await assert.rejects(readHeading(page, origin, "h1"), /no readable h1/)
  assert.equal(model.mock.callCount(), 0)
  assert.equal(requests.mock.callCount(), 0)
  assert.ok(logs.every(log => log.mock.callCount() === 0))
})

test("local Stop disconnects a busy browser before another command can run", async () => {
  const stop = new AbortController()
  const calls = []
  const worker = new EventEmitter()
  worker.kill = () => { calls.push("disconnect"); worker.emit("exit") }
  worker.send = () => { calls.push("execute"); stop.abort() }
  await serveDevice({
    signal: stop.signal, origin: "https://test.invalid", launch: () => worker,
    post: async action => {
      calls.push(action)
      if (action === "poll") return { run: "demo", command: {
        run: "demo", claim: randomUUID(), operation: randomUUID(), command: { type: "open-url" }, deadline: new Date(Date.now() + 10000).toISOString(),
      } }
    },
  })
  assert.deepEqual(calls, ["connect", "poll", "authorize", "execute", "disconnect", "stop", "disarm"])
})

test("local Stop reports connection loss if the acknowledgement times out", async () => {
  const stop = new AbortController()
  const messages = []
  await serveDevice({
    signal: stop.signal, origin: "https://test.invalid", notify: message => messages.push(message),
    post: async (action, body, signal) => {
      if (action === "poll") return { run: "timeout", cancel: true }
      if (action === "stop") {
        assert.equal(body.stopped, true)
        assert.ok(signal instanceof AbortSignal)
        throw new DOMException("private details", "TimeoutError")
      }
    },
  })
  assert.deepEqual(messages, ["Cancellation requested.", "Connection lost. Check the run before retrying."])
})

test("delayed commands withdrawn by cancellation or revocation never reach Chrome", async () => {
  for (const status of [401, 409]) {
    let executions = 0
    const calls = []
    const serve = serveDevice({
      origin: "https://test.invalid", signal: new AbortController().signal,
      launch() { executions++; throw new Error("Unexpected browser") },
      async post(action) {
        calls.push(action)
        if (action === "poll") return { run:"demo", command:{ run:"demo", step:"open",
          command:{type:"open-url"}, operation:"op", claim:"claim", deadline:new Date(Date.now()+90000).toISOString() } }
        if (action === "authorize") throw Object.assign(new Error("withdrawn"), {status})
        if (action === "status") return {state:"cancelling"}
      },
    })
    if (status === 401) await assert.rejects(serve, /withdrawn/)
    else await serve
    assert.equal(executions, 0)
    assert.equal(calls.filter(action => action === "poll").length, 1)
  }
})

test("conflict recovery reads status only and an unmatched acknowledgement cannot confirm", async () => {
  const worker = new EventEmitter(), messages = []
  let count = 0, polls = 0, checks = 0
  worker.send = () => worker.emit("message", {text:String(++count)})
  worker.kill = () => worker.emit("exit")
  await serveDevice({ origin:"https://test.invalid", signal:new AbortController().signal,
    launch:() => worker, notify:m => messages.push(m),
    async post(action, body) {
      if (action === "poll") {
        assert.equal(++polls, 1)
        return {run:"demo", command:{run:"demo", operation:"op", claim:"claim", step:"open",
          command:{type:"open-url"}, deadline:new Date(Date.now()+90000).toISOString()}}
      }
      if (action === "result") throw Object.assign(new Error("conflict"), {status:409})
      if (action === "status") { checks++; return {state:"cancelling"} }
      if (action === "stop") return {...body, run:"other", state:"cancelled"}
    } })
  assert.deepEqual([polls, count, checks], [1,1,1])
  assert.ok(!messages.includes("Cancellation confirmed."))
})

test("post-navigation validation failure is uncertain and never repeats navigation", async () => {
  let count = 0
  const page = { goto:async () => { count++; return null }, title:async () => "title", url:() => "other" }
  await assert.rejects(navigateApproved({}, page, "fixture", () => false), /uncertain/)
  assert.equal(count, 1)
  page.goto = async () => ({status:() => 503})
  page.title = async () => "Error document with h1"
  await assert.rejects(navigateApproved({}, page, "fixture", () => true), /HTTP 503/)
})

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
}

test("a persistently unavailable result endpoint exhausts three attempts and detaches", async () => {
  const worker = new EventEmitter()
  const submissions = []
  let executed = 0, detached = 0
  worker.send = () => { executed++; worker.emit("message", { text: "Title" }) }
  worker.kill = () => { detached++ }
  const stop = new AbortController()
  await assert.rejects(serveDevice({
    origin: "https://test.invalid", signal: stop.signal, launch: () => worker,
    post: async (action, body, signal) => {
      if (action === "poll") return { run: "run", command: { run: "run", step: "open", claim: "claim", operation: randomUUID(),
        command: { type: "open-url" }, deadline: new Date(Date.now() + 90000).toISOString() } }
      if (action === "result") {
        assert.ok(signal instanceof AbortSignal)
        submissions.push(body.operation)
        throw Object.assign(new Error("Unavailable"), { status: 503 })
      }
    },
  }), /Unavailable/)
  assert.equal(executed, 1)
  assert.equal(detached, 1)
  assert.equal(submissions.length, 3)
  assert.equal(new Set(submissions).size, 1)
})

test("local browser access is limited to the configured development organization and loopback origin", async (t) => {
  setEnv(t, {
    BROWSER_MODE: "LOCAL",
    FALCON_LOCAL_ORG_ID: org,
    GOOGLE_API_KEY: "fixture",
    CHROME_CDP_URL: "https://example.com",
  })
  await assert.rejects(
    createWorkflowBrowser("PRODUCTION", org),
    /development worker/
  )
  await assert.rejects(
    createWorkflowBrowser("DEVELOPMENT", "other-org"),
    /organization/
  )
  await assert.rejects(createWorkflowBrowser("DEVELOPMENT", org), /loopback/)
})

test("default and explicit cloud mode construct the existing Stagehand provider", async (t) => {
  setEnv(t, {
    BROWSER_MODE: undefined,
    BROWSERBASE_API_KEY: "fixture",
    GOOGLE_API_KEY: undefined,
  })
  for (const mode of [undefined, "BROWSERBASE"]) {
    if (mode) process.env.BROWSER_MODE = mode
    const browser = await createWorkflowBrowser("PRODUCTION", org)
    await browser.close()
  }
  delete process.env.BROWSERBASE_API_KEY
  await assert.rejects(
    createWorkflowBrowser("PRODUCTION", org),
    /BROWSERBASE_API_KEY/
  )
})

test("rejected discovery responses cannot redirect the worker or supply a remote debugger", async (t) => {
  const server = createServer((req, res) => {
    if (responder === "redirect")
      res.writeHead(302, { Location: "/unexpected" }).end()
    else
      res.end(
        JSON.stringify({
          webSocketDebuggerUrl: "ws://example.com/devtools/browser/fake",
        })
      )
  })
  let responder = "redirect"
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  setEnv(t, {
    BROWSER_MODE: "LOCAL",
    GOOGLE_API_KEY: "fixture",
    FALCON_LOCAL_ORG_ID: org,
    CHROME_CDP_URL: `http://127.0.0.1:${server.address().port}`,
  })
  await assert.rejects(
    createWorkflowBrowser("DEVELOPMENT", org),
    /Cannot reach/
  )
  responder = "remote"
  await assert.rejects(
    createWorkflowBrowser("DEVELOPMENT", org),
    /Cannot reach/
  )
})

test("two paired identities cannot control one physical profile concurrently", async t => {
  const root = await mkdtemp(join(tmpdir(), "falcon-isolation-"))
  t.after(() => rm(root, {recursive:true,force:true}))
  await mkdir(join(root, "FalconChrome"))
  setEnv(t, {LOCALAPPDATA:root})
  const release = await lockProfile()
  try {
    await assert.rejects(openWorkflowTab("https://test.invalid", "https://test.invalid/"), /busy/)
  } finally { await release() }
  const again = await lockProfile()
  await again()
})

test("only the debugger belonging to the dedicated Falcon profile is accepted", async t => {
  const root = await mkdtemp(join(tmpdir(), "falcon-profile-check-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profile = join(root, "FalconChrome")
  await mkdir(profile)
  const browserPath = "/devtools/browser/" + randomUUID()
  let port, args
  const calls = []
  const server = createServer((_req, res) => res.end(JSON.stringify({
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}${browserPath}`,
  })))
  const ws = new WebSocketServer({ server, path: browserPath })
  ws.on("connection", client => client.on("message", bytes => {
    const { method, id } = JSON.parse(bytes)
    calls.push(method)
    client.send(JSON.stringify(args ? { id, result: { arguments: args } } : { id, error: {} }))
  }))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  port = server.address().port
  t.after(() => { ws.close(); server.close() })
  await writeFile(join(profile, "DevToolsActivePort"), port + "\n" + browserPath)
  setEnv(t, { LOCALAPPDATA: root, CHROME_CDP_URL: undefined, GOOGLE_API_KEY: undefined })
  const flags = ["--enable-automation", "--remote-debugging-address=127.0.0.1"]
  args = [...flags, "--user-data-dir=" + profile]
  const browser = await attachCompanionBrowser()
  await browser.close()
  args = [...flags, "--user-data-dir=" + root]
  await assert.rejects(openWorkflowTab("https://test.invalid", "https://test.invalid/account"), /Cannot verify/)
  args = undefined
  await assert.rejects(attachCompanionBrowser(), /Cannot verify/)
  args = ["--enable-automation", "--remote-debugging-address=0.0.0.0", "--user-data-dir=" + profile]
  await assert.rejects(attachCompanionBrowser(), /Cannot verify/)
  process.env.CHROME_CDP_URL = `http://example.invalid:${port}`
  await assert.rejects(attachCompanionBrowser(), /Cannot verify/)
  delete process.env.CHROME_CDP_URL
  await writeFile(join(profile, "DevToolsActivePort"), port + "\n/devtools/browser/stale")
  await assert.rejects(attachCompanionBrowser(), /Cannot verify/)
  assert.deepEqual(calls, Array(4).fill("Browser.getBrowserCommandLine"))
})

test(
  "two attachments reuse an existing authenticated Chrome session",
  { skip: !process.env.FALCON_TEST_CHROME },
  async (t) => {
    // This fixture issues its own short-lived test login. Assertions check the
    // protected page as a user would, without reading or printing browser storage.
    let outsideRequests = 0
    const interrupt = new AbortController()
    let fixtureCounter = 0
    const server = createServer((req, res) => {
      if (req.url === "/slow") {
        fixtureCounter++
        interrupt.abort()
        const timer = setTimeout(() => res.end("<h1>Late</h1>"), 2000)
        res.on("close", () => clearTimeout(timer))
        return
      }
      if (req.url === "/error") {
        res.writeHead(503, {"Content-Type":"text/html"}).end("<h1>Failed fixture</h1>")
        return
      }
      if (req.url === "/outside") outsideRequests++
      if (req.url === "/leave-origin") {
        res.writeHead(302, { Location: `http://localhost:${server.address().port}/outside` }).end()
        return
      }
      if (req.url === "/fixture-login") {
        res
          .writeHead(302, {
            "Set-Cookie": "fixtureLogin=yes; HttpOnly; SameSite=Strict; Path=/",
            Location: "/account",
          })
          .end()
        return
      }
      const signedIn = req.headers.cookie?.includes("fixtureLogin=yes")
      res.writeHead(signedIn ? 200 : 401, { "Content-Type": "text/html" })
      res.end(
        signedIn
          ? fixturePage
          : "<title>Sign in required</title>"
      )
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => server.close())
    const origin = `http://127.0.0.1:${server.address().port}`
    const root = await mkdtemp(join(tmpdir(), "falcon-chrome-test-"))
    const profile = join(root, "FalconChrome")
    setEnv(t, { LOCALAPPDATA: root })
    const child = spawn(
      process.env.FALCON_TEST_CHROME,
      [
        "--headless=new",
        "--enable-automation",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        origin + "/fixture-login",
      ],
      { stdio: "ignore" }
    )
    const closed = once(child, "close")
    t.after(async () => {
      child.kill()
      await closed
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      })
    })
    let port
    for (let attempt = 0; attempt < 150; attempt++) {
      assert.equal(child.exitCode, null, "Chrome exited during startup")
      try {
        port = (
          await readFile(join(profile, "DevToolsActivePort"), "utf8")
        ).split("\n")[0]
      } catch {
        /* still starting */
      }
      if (port) break
      await delay(100)
    }
    assert.ok(port, "Chrome did not publish a debugger port")
    const cdp = `http://127.0.0.1:${port}`
    const liveModel = process.env.FALCON_TEST_LIVE_MODEL === "1"
    if (liveModel)
      assert.ok(
        process.env.GOOGLE_API_KEY,
        "Live model test requires GOOGLE_API_KEY"
      )
    setEnv(t, {
      BROWSER_MODE: "LOCAL",
      CHROME_CDP_URL: cdp,
      FALCON_LOCAL_ORG_ID: org,
      BROWSERBASE_API_KEY: undefined,
      GOOGLE_API_KEY: liveModel
        ? process.env.GOOGLE_API_KEY
        : "unused-for-navigation",
    })

    for (let run = 0; run < 2; run++) {
      const stagehand = await createWorkflowBrowser("DEVELOPMENT", org)
      try {
        await stagehand.init()
        assert.equal(stagehand.browserbaseSessionID, undefined)
        const page = stagehand.context.pages()[0]
        if (run === 0) {
          // Chrome may publish its CDP port before the startup navigation finishes.
          for (
            let i = 0;
            i < 50 && (await page.title()) !== "Test account";
            i++
          )
            await delay(100)
        }
        const result = await openUrl({ stagehand, url: origin + "/account" })
        assert.equal(result.title, "Test account")
        if (liveModel) {
          const found = await observe({
            stagehand,
            instruction: "Find the Confirm button",
          })
          assert.ok(found.matches.length > 0)
          assert.ok(
            (await act({ stagehand, instruction: "Click Confirm" })).success
          )
          const data = await extract({
            stagehand,
            instruction: "Read the current button label",
          })
          assert.match(JSON.stringify(data.extraction), /Confirmed/i)
        } else {
          await page.locator("button").click()
        }
        assert.equal(await page.title(), "Confirmed")
      } finally {
        await stagehand.close()
      }
      assert.ok((await fetch(cdp + "/json/version")).ok)
    }
    await t.test("local coordinator simulation returns the signed-in heading through the companion process", async () => {
      await assert.rejects(openWorkflowTab(origin, "https://example.org"), /approved origin/)
      await assert.rejects(openWorkflowTab(origin, origin + "/leave-origin"))
      await assert.rejects(openWorkflowTab(origin, origin + "/error"), /HTTP 503/)
      assert.equal(outsideRequests, 0)
      const targets = async () => (await (await fetch(cdp + "/json/list")).json()).filter(t => t.type === "page")
      const original = await targets()
      const stop = new AbortController()
      const run = randomUUID()
      const deadline = new Date(Date.now() + 90000).toISOString()
      const commands = [
        { type: "open-url", value: origin + "/account" },
        { type: "extract", value: "Return the signed-in h1 heading verbatim" },
      ].map(command => ({ run, step: command.type, command, operation: randomUUID(), claim: randomUUID(), deadline }))
      const outputs = []
      let sent = 0
      let disconnected = false
      async function post(action, result) {
        if (action === "poll") {
          return { run, command: sent === outputs.length ? commands[sent++] : undefined }
        }
        if (action === "result") {
          const { step, claim } = commands[outputs.length]
          assert.deepEqual({ run: result.run, step: result.step, claim: result.claim }, { run, step, claim })
          assert.ok(result.text, "browser returned an execution failure")
          outputs.push(result.text)
          if (outputs.length === 1) assert.equal((await targets()).length, original.length + 1)
          if (outputs.length === 2) stop.abort()
        }
        if (action === "stop") disconnected = true
      }
      await serveDevice({ origin, signal: stop.signal, post, launch: () =>
        fork(new URL("../companion/browser.mjs", import.meta.url), [], {
          stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
        }) })
      assert.equal(disconnected, true)
      assert.equal(outputs[0], "Test account")
      assert.match(outputs[1], /Test account/i)
      assert.deepEqual((await targets()).map(t => t.id), original.map(t => t.id))
    })
    await t.test("local Stop during real navigation disconnects automation and leaves Chrome open", async () => {
      const command = { run:randomUUID(), step:"open", operation:randomUUID(), claim:randomUUID(),
        deadline:new Date(Date.now()+30000).toISOString(), command:{type:"open-url",value:origin+"/slow"} }
      let delivered = false, results = 0
      const messages = []
      await serveDevice({origin, signal:AbortSignal.any([interrupt.signal,AbortSignal.timeout(30000)]),
        notify:message=>messages.push(message),
        async post(action, body) {
          if (action === "poll") {
            if (delivered) return {run:command.run, operation:command.operation, claim:command.claim}
            delivered = true
            return {run:command.run,command}
          }
          if (action === "result") results++
          if (action === "stop") return {...body,state:"cancelled"}
        }})
      assert.equal(fixtureCounter,1)
      assert.equal(results,0)
      assert.ok(messages.includes("Cancellation confirmed."))
      assert.ok((await fetch(cdp + "/json/version")).ok)
    })
  }
)

test(
  "live Browserbase session initializes and navigates",
  { skip: process.env.FALCON_TEST_LIVE_CLOUD !== "1" },
  async (t) => {
    setEnv(t, { BROWSER_MODE: "BROWSERBASE" })
    const stagehand = await createWorkflowBrowser("PRODUCTION", org)
    try {
      await stagehand.init()
      assert.ok(stagehand.browserbaseSessionID)
      const result = await openUrl({ stagehand, url: "https://example.com" })
      assert.equal(result.title, "Example Domain")
    } finally {
      await stagehand.close()
    }
  }
)
