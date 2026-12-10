import { serveDevice } from "./session.mjs"
import { randomUUID } from "node:crypto"

import { approvedOrigin } from "./browser.mjs"

const [base, input] = process.argv.slice(2)
const origin = approvedOrigin(input)
const credential = process.env.FALCON_DEVICE_TOKEN
delete process.env.FALCON_DEVICE_TOKEN
if (
  !process.stdin.isTTY ||
  new URL(base).protocol !== "https:" ||
  !credential ||
  !process.env.GOOGLE_API_KEY
) {
  throw new Error(
    "Execution requires an interactive terminal, paired HTTPS dashboard and local GOOGLE_API_KEY."
  )
}
const session = randomUUID()
const endpoint = new URL("/api/companion/execution", base)
async function post(action, data = {}) {
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(4500),
    headers: {
      authorization: "Bearer " + credential,
      "content-type": "application/json",
    },
    body: JSON.stringify({ action, session, ...data }),
  })
  if (!response.ok) throw new Error("Session unavailable")
  if (action === "poll") return response.json()
}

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
  await serveDevice({ post, origin, signal: stop.signal })
} catch {
  console.error(
    "Device execution stopped. Check the connection and restart locally to arm again."
  )
  process.exitCode = 1
} finally {
  process.stdin.setRawMode(false)
  process.stdin.pause()
}
