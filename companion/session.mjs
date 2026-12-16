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
  let scope, lastRun = null
  const completed = new Map()
  const armedUntil = Date.now() + 30 * 60_000
  let cancellation = false
  let detached = Promise.resolve(true)
  let expires = 0
  let lastPoll = Date.now()
  let childFailed = false
  async function submit(entry) {
    while (entry.attempts < 3) {
      signal.throwIfAborted()
      const remaining = entry.until - Date.now()
      if (remaining <= 0) break
      entry.attempts++
      try {
        await post("result", entry.submission,
          AbortSignal.any([signal, AbortSignal.timeout(Math.min(2000, remaining))]))
        entry.accepted = true
        return
      } catch (error) {
        if (error.status === 409) {
          const { run, operation, claim } = entry.submission
          const status = await post("status", { run, operation, claim }, AbortSignal.timeout(2000))
          if (status?.state === "cancelling") {
            cancellation = true
            notify("Cancellation requested.")
            return
          }
          throw error
        }
        if (entry.attempts >= 3 || (error.status && error.status < 500) || Date.now() + 150 >= entry.until)
          throw error
        await sleep(150, undefined, { signal })
      }
    }
    // Already acknowledged duplicates outside the original budget need no POST.
    if (!entry.accepted) throw new Error("Result deadline elapsed")
  }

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
        const entry = { submission, deadline, command: pending.command, attempts: 0,
          until: Math.min(expires, lastPoll + 9500, Date.now() + 6500) }
        completed.set(operation, entry)
        await submit(entry)
        if (signal.aborted || cancellation) break
        const done = pending.command.type === "extract" || answer.text === null
        pending = answer = undefined
        if (done) {
          scope = undefined
          disconnectBrowser()
          if (!await detached) throw new Error("Automation did not disconnect")
        }
      }
      const pollTime = Math.min(4500, lastPoll + 10000 - Date.now(), (expires || armedUntil) - Date.now())
      if (pollTime <= 0) throw new Error("Device execution interrupted")
      const lease = await post("poll", { protocol: 2 }, AbortSignal.any([signal, AbortSignal.timeout(pollTime)]))
      if (signal.aborted) break
      if (Date.now() - lastPoll >= 10000)
        throw new Error("Companion session expired")
      lastPoll = Date.now()
      if (!lease.run) scope = undefined
      if (lease.run) {
        lastRun = lease.run
        scope = { run: lease.run, operation: lease.command?.operation ?? lease.operation ?? null,
          claim: lease.command?.claim ?? lease.claim ?? null }
      }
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
          await submit(known)
          if (cancellation) break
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
        // Never start a delayed delivery based on its original poll alone.
        try {
          await post("authorize", { run, operation, claim, step, command },
            AbortSignal.any([signal, AbortSignal.timeout(4500)]))
        } catch (error) {
          if (error.status === 409 && (await post("status", scope, AbortSignal.timeout(2000)))?.state === "cancelling") {
            cancellation = true
            notify("Cancellation requested.")
            break
          }
          throw error
        }
        signal.throwIfAborted()
        if (Date.now() >= Date.parse(incoming.deadline) || Date.now() - lastPoll >= 10000)
          throw new Error("Expired authorization")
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
    const timeout = AbortSignal.timeout(3500)
    try {
      const ack = scope && await post("stop", { ...scope, stopped }, timeout)
      if (stopped && ack?.state === "cancelled" && ack.run === scope.run &&
          ack.operation === scope.operation && ack.claim === scope.claim)
        notify("Cancellation confirmed.")
      else if (cancellation) notify(scope ? "Connection lost. Check the run before retrying." : "Automation disarmed. Check the dashboard for any outstanding run.")
    } catch (error) {
      if (error.status === 401) throw error
      notify("Connection lost. Check the run before retrying.")
    } finally {
      await post("disarm", { run: lastRun }, timeout).catch(error => {
        if (error.status === 401) throw error
      })
    }
  }
}
