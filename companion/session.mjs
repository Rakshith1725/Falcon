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
  notify = () => {},
}) {
  let child, activeRun, pending, answer
  const completed = new Map()
  const armedUntil = Date.now() + 30 * 60_000
  let cancellation = false
  let detached = Promise.resolve(true)
  let expires = 0
  let lastPoll = Date.now()
  let childFailed = false
  function disconnectBrowser() {
    if (child) {
      const worker = child
      // Wait for the automation subprocess to exit before acknowledging Stop.
      detached = new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), 1500)
        worker.once("exit", () => { clearTimeout(timer); resolve(true) })
        worker.kill()
      })
    }
    child = activeRun = pending = answer = undefined
    expires = 0
  }
  function stopLocally() {
    cancellation = true
    notify("Cancellation requested.")
    disconnectBrowser()
  }
  signal.addEventListener("abort", stopLocally)
  try {
    signal.throwIfAborted()
    await post("connect", {}, AbortSignal.any([signal, AbortSignal.timeout(4500)]))
    while (!signal.aborted && Date.now() < armedUntil) {
      if (
        childFailed ||
        Date.now() - lastPoll >= 10000 ||
        (expires && Date.now() >= expires)
      ) {
        throw new Error("Device execution interrupted")
      }
      if (answer && pending) {
        if (answer.uncertain) {
          notify("Navigation outcome uncertain. Review the page before another attempt.")
          throw new Error("Navigation outcome uncertain")
        }
        if (answer.notice === "profile")
          notify("Cannot verify FalconChrome. Check the dedicated profile launch command in the README.")
        if (answer.notice === "heading")
          notify("Device Extract requires a readable h1 on the approved page. Set the instruction to h1.")
        const { run, step, claim, operation, deadline } = pending
        const submission = { run, step, claim, operation, text: answer.text }
        completed.set(operation, { submission, deadline, command: pending.command })
        const until = Math.min(expires, lastPoll + 9500, Date.now() + 6500)
        for (let attempt = 1; ; attempt++) {
          signal.throwIfAborted()
          const remaining = until - Date.now()
          if (remaining <= 0) throw new Error("Result deadline elapsed")
          const request = AbortSignal.any([signal, AbortSignal.timeout(Math.min(2000, remaining))])
          try {
            await post("result", submission, request)
            break
          } catch (error) {
            if (error.status === 409) {
              // Stop can win the race with a result POST.
              const lease = await post("poll", {}, AbortSignal.timeout(2000))
              if (lease?.cancel && lease.run === run) {
                cancellation = true
                return
              }
              throw error
            }
            if (attempt >= 3 || (error.status && error.status < 500) || Date.now() + 150 >= until) throw error
            await sleep(150, undefined, { signal })
          }
        }
        if (signal.aborted) break
        const done = pending.command.type === "extract" || answer.text === null
        pending = answer = undefined
        if (done) disconnectBrowser()
      }
      const pollTime = Math.min(4500, lastPoll + 10000 - Date.now(), (expires || armedUntil) - Date.now())
      if (pollTime <= 0) throw new Error("Device execution interrupted")
      const lease = await post("poll", {}, AbortSignal.any([signal, AbortSignal.timeout(pollTime)]))
      if (signal.aborted) break
      if (Date.now() - lastPoll >= 10000)
        throw new Error("Companion session expired")
      lastPoll = Date.now()
      if (lease.cancel) {
        cancellation = true
        notify("Cancellation requested.")
        break
      }
      if (activeRun && lease.run !== activeRun) {
        disconnectBrowser()
        if (!await detached) throw new Error("Automation did not disconnect")
        if (signal.aborted) break
      }
      for (const [id, entry] of completed) {
        if (Date.parse(entry.deadline) <= Date.now()) completed.delete(id)
      }
      if (lease.command) {
        const incoming = lease.command
        const { operation, run, step, claim, command } = incoming
        if (!operation || !claim || run !== lease.run || !Number.isFinite(Date.parse(incoming.deadline)) ||
            Date.parse(incoming.deadline) <= Date.now()) throw new Error("Invalid or expired operation")
        const known = completed.get(operation)
        if (known) {
          const prior = known.submission
          if (prior.run !== run || prior.step !== step || prior.claim !== claim ||
              known.command.type !== command.type || known.command.value !== command.value)
            throw new Error("Conflicting operation")
          await post("result", prior, AbortSignal.any([signal, AbortSignal.timeout(2000)]))
          await sleep(750)
          continue
        }
        if (pending) {
          if (operation !== pending.operation || claim !== pending.claim || step !== pending.step ||
              run !== pending.run || command.type !== pending.command.type || command.value !== pending.command.value)
            throw new Error("Unexpected operation")
          await sleep(750)
          continue
        }
        pending = incoming
        expires = Date.parse(pending.deadline)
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
  } catch (error) {
    if (!signal.aborted || error.status === 401) throw error
  } finally {
    signal.removeEventListener("abort", stopLocally)
    disconnectBrowser()
    const stopped = cancellation && await detached
    try {
      await post("stop", { stopped }, AbortSignal.timeout(3500))
      if (stopped) notify("Cancellation confirmed.")
      else if (cancellation) notify("Connection lost. Check the run before retrying.")
    } catch (error) {
      if (error.status === 401) throw error
      notify("Connection lost. Check the run before retrying.")
    }
  }
}
