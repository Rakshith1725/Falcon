import { fork } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"

export function startBrowser() {
  return fork(new URL("./browser.mjs", import.meta.url), [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  })
}

export async function serveDevice({
  post,
  origin,
  signal,
  launch = startBrowser,
}) {
  let child, activeRun, pending, answer
  let expires = 0
  let lastPoll = Date.now()
  let childFailed = false
  function disconnectBrowser() {
    child?.kill()
    child = activeRun = pending = answer = undefined
    expires = 0
  }
  signal.addEventListener("abort", disconnectBrowser)
  try {
    signal.throwIfAborted()
    await post("connect")
    while (!signal.aborted) {
      if (
        childFailed ||
        Date.now() - lastPoll >= 10000 ||
        (expires && Date.now() >= expires)
      ) {
        throw new Error("Device execution interrupted")
      }
      if (answer && pending) {
        const { run, step, claim } = pending
        await post("result", { run, step, claim, text: answer.text })
        if (signal.aborted) break
        const done = pending.command.type === "extract" || answer.text === null
        pending = answer = undefined
        if (done) disconnectBrowser()
      }
      const lease = await post("poll")
      if (signal.aborted) break
      if (Date.now() - lastPoll >= 10000)
        throw new Error("Companion session expired")
      lastPoll = Date.now()
      if (activeRun && lease.run !== activeRun) disconnectBrowser()
      if (lease.command) {
        pending = lease.command
        expires = Date.parse(pending.deadline)
        if (!Number.isFinite(expires) || expires <= Date.now())
          throw new Error("Expired command")
        if (!child) {
          if (pending.command.type !== "open-url")
            throw new Error("Unexpected command")
          activeRun = pending.run
          const worker = launch()
          child = worker
          worker.on("message", (message) => {
            if (child === worker) answer = message
          })
          const lost = () => {
            if (child === worker) childFailed = true
          }
          worker.on("error", lost)
          worker.on("exit", lost)
        }
        child.send({ command: pending.command, origin })
      }
      await sleep(750)
    }
  } finally {
    signal.removeEventListener("abort", disconnectBrowser)
    disconnectBrowser()
    await post("stop").catch(() => {})
  }
}
