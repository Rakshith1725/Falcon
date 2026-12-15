import { serveDevice } from "./session.mjs"
import { randomUUID } from "node:crypto"
import { executionExitCode, executionPost } from "./transport.mjs"

import { approvedOrigin } from "./browser.mjs"

const [base, input] = process.argv.slice(2)
const origin = (() => {
  try { return approvedOrigin(input) }
  catch { throw new Error("Enter a valid test origin.") }
})()
const credential = process.env.FALCON_DEVICE_TOKEN
delete process.env.FALCON_DEVICE_TOKEN
if (
  !process.stdin.isTTY ||
  !URL.canParse(base) || new URL(base).protocol !== "https:" ||
  !credential
) {
  throw new Error(
    "Execution requires an interactive terminal and a paired HTTPS dashboard."
  )
}
const endpoint = new URL("/api/companion/execution", base)
const post = executionPost(endpoint, credential, randomUUID())

const stop = new AbortController()
console.log(
  `Approved test origin: ${origin}. STOP: press S or Ctrl+C at any time.`
)
process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.on("data", (bytes) => {
  if (/[sS\x03]/.test(bytes.toString())) stop.abort()
})
process.on("SIGINT", () => stop.abort())
process.on("SIGTERM", () => stop.abort())
try {
  await serveDevice({ post, origin, signal: stop.signal, notify: message => console.log(message) })
} catch (error) {
  process.exitCode = executionExitCode(error)
  if (process.exitCode !== 41) console.error(
    "Device execution stopped. Check the connection and restart locally to arm again."
  )
} finally {
  process.stdin.setRawMode(false)
  process.stdin.pause()
}
