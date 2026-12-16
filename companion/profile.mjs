import { createHash } from "node:crypto"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { lstat, readFile, realpath } from "node:fs/promises"
import { isAbsolute, join } from "node:path"

export class ProfileVerificationError extends Error {
  constructor() {
    super("Cannot verify the dedicated Falcon Chrome profile. Launch FalconChrome with --enable-automation, loopback debugging and port 0 as shown in the README.")
  }
}

// Keep the lock in the automation child. Windows releases its named pipe
// on exit, including a forced local Stop. No lock file touches Chrome.
export async function lockProfile() {
  const path = await realpath(join(process.env.LOCALAPPDATA, "FalconChrome"))
    .catch(() => { throw new ProfileVerificationError() })
  const id = createHash("sha256").update(path.toLowerCase()).digest("hex").slice(0, 32)
  const name = "falcon-chrome-" + id
  const endpoint = process.platform === "win32" ? "\\\\.\\pipe\\" + name : join(tmpdir(), name)
  const server = createServer(socket => socket.destroy())
  await new Promise((resolve, reject) => {
    server.once("error", () => reject(new Error("Falcon Chrome profile is busy or unavailable.")))
    server.listen(endpoint, resolve)
  })
  return () => new Promise(resolve => server.close(resolve))
}

async function browserArguments(endpoint) {
  const socket = new WebSocket(endpoint)
  let timer
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => reject(new ProfileVerificationError())
      timer = setTimeout(fail, 3000)
      socket.onerror = socket.onclose = fail
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Browser.getBrowserCommandLine" }))
      socket.onmessage = event => {
        try {
          const reply = JSON.parse(event.data)
          if (reply.id === 1) resolve(reply.result?.arguments)
        } catch { fail() }
      }
    })
  } finally {
    clearTimeout(timer)
    socket.close()
  }
}

export async function verifiedCompanionDebugger(discover) {
  try {
    const profile = join(process.env.LOCALAPPDATA, "FalconChrome")
    if (!isAbsolute(profile) || (await lstat(profile)).isSymbolicLink()) throw new ProfileVerificationError()
    // Chrome publishes a fresh browser WebSocket ID here for port 0.
    const [port, browserPath] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/)
    if (!/^\d{1,5}$/.test(port) || !/^\/devtools\/browser\/[\w-]+$/.test(browserPath))
      throw new ProfileVerificationError()
    const origin = process.env.CHROME_CDP_URL ?? `http://127.0.0.1:${port}`
    const url = new URL(origin)
    if (!["127.0.0.1", "[::1]"].includes(url.hostname) || url.port !== port) throw new ProfileVerificationError()
    const endpoint = await discover(origin)
    const ws = new URL(endpoint)
    if (ws.port !== port || ws.pathname !== browserPath) throw new ProfileVerificationError()
    const args = await browserArguments(endpoint)
    const dirs = args.filter(arg => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="))
    const binds = args.filter(arg => arg.startsWith("--remote-debugging-address"))
    if (dirs.length !== 1 || binds.length !== 1 || binds[0] !== "--remote-debugging-address=127.0.0.1")
      throw new ProfileVerificationError()
    const actual = dirs[0].slice("--user-data-dir=".length)
    if (!isAbsolute(actual) || await realpath(actual) !== await realpath(profile))
      throw new ProfileVerificationError()
    return endpoint
  } catch {
    // Command lines and debugger URLs are private. Only this fixed error is
    // safe to show in the local terminal.
    throw new ProfileVerificationError()
  }
}
