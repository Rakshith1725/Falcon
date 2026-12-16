import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { diagnosticOptions } from "../lib/diagnostics.ts"
import { approvedOrigin } from "../companion/origin.mjs"

let failure
const captured = []
export const tasks = { onFailure(fn) { failure = fn } }
export function init(options) {
  assert.equal(options.beforeSend, diagnosticOptions.beforeSend)
}
export function captureEvent(...args) { captured.push(args) }

test("worker hook, request hook and final Sentry filter discard untrusted data", async () => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (["@trigger.dev/sdk", "@sentry/node", "@sentry/nextjs"].includes(specifier))
      return { shortCircuit: true, url: import.meta.url }
    if (specifier.endsWith("/lib/diagnostics"))
      return { shortCircuit: true, url: new URL("../lib/diagnostics.ts", import.meta.url).href }
    return next(specifier, context)
  } })
  try {
    await import("../features/init.ts")
    const { onRequestError } = await import("../instrumentation.ts")
    const input = { payload: { instruction: "secret-instruction", graph: "private" },
      ctx: { token: "secret-token" }, error: new Error("ws://fixture/devtools/browser/private"),
      request: { url: "https://example.invalid/?secret=1" }, extra: { local: "secret-page" },
      message: "secret", breadcrumbs: ["secret"], user: { name: "private" } }
    await failure(input)
    onRequestError(input.error, input.request, input.ctx)
    assert.deepEqual(captured, [[{level:"error", message:"Workflow task failed"}],
      [{level:"error", message:"Server request failed"}]])
    assert.deepEqual(diagnosticOptions.beforeSend(input), {type:undefined, level:"error", message:"Application error"})
    assert.equal(diagnosticOptions.beforeSendTransaction(input), null)
    assert.equal(diagnosticOptions.beforeSendLog(input), null)
  } finally { hooks.deregister() }
})

test("origin approval validates before printing and uses the same canonical value", () => {
  assert.equal(approvedOrigin("HTTPS://EXAMPLE.invalid:443/"), "https://example.invalid")
  for (const input of ["invalid", "https://a:b@fixture.invalid", "https://fixture.invalid/?secret",
    "https://fixture.invalid/#secret", "https://fixture.invalid/secret/..", "http://external.invalid"]) {
    const result = spawnSync(process.execPath, ["companion/origin.mjs", input], {encoding:"utf8"})
    assert.equal(result.status, 1)
    assert.equal(result.stdout + result.stderr, "")
  }
})
