import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { createWorkflowBrowser } from "../features/workflows/lib/workflow-browser.ts"
import { openUrl } from "../features/workflows/nodes/open-url.ts"
import { act } from "../features/workflows/nodes/act.ts"
import { observe } from "../features/workflows/nodes/observe.ts"
import { extract } from "../features/workflows/nodes/extract.ts"

const org = "fixture-org"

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

test(
  "two attachments reuse an existing authenticated Chrome session",
  { skip: !process.env.FALCON_TEST_CHROME },
  async (t) => {
    // This fixture issues its own short-lived test login. Assertions check the
    // protected page as a user would, without reading or printing browser storage.
    const server = createServer((req, res) => {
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
          ? "<title>Test account</title><h1>Test account</h1><button onclick=\"document.title='Confirmed';this.textContent='Confirmed'\">Confirm</button>"
          : "<title>Sign in required</title>"
      )
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => server.close())
    const origin = `http://127.0.0.1:${server.address().port}`
    const profile = await mkdtemp(join(tmpdir(), "falcon-chrome-test-"))
    const child = spawn(
      process.env.FALCON_TEST_CHROME,
      [
        "--headless=new",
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
      await rm(profile, {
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
