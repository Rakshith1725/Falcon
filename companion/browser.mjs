import { attachCompanionBrowser } from "../features/workflows/lib/workflow-browser.ts"
import { openUrl, HttpNavigationError } from "../features/workflows/nodes/open-url.ts"
import { ProfileVerificationError, lockProfile } from "./profile.mjs"

class DeviceReadError extends Error {}
class NavigationUncertain extends Error {
  constructor() { super("Navigation outcome uncertain. Review required.") }
}

export async function navigateApproved(stagehand, page, address, allowed) {
  try {
    const { title } = await openUrl({ stagehand, page, url: address })
    if (!allowed(page.url())) throw new NavigationUncertain()
    return title
  } catch (error) {
    // An HTTP error is a known response. A timeout, lost CDP connection or
    // failed final-origin check cannot establish the effect of navigation.
    if (error instanceof HttpNavigationError) throw error
    throw new NavigationUncertain()
  }
}

export async function readHeading(page, origin, instruction) {
  const supported = ["return the signed-in h1 heading verbatim", "read heading", "read the heading", "h1"]
  if (typeof instruction !== "string" || !supported.includes(instruction.trim().toLowerCase()))
    throw new DeviceReadError("Device Extract supports only the literal h1 heading. Set the instruction to h1.")
  // Check the document's origin in the same evaluation that reads its text.
  const heading = await page.evaluate(approved => {
    if (location.origin !== approved) return null
    return document.querySelector("h1")?.innerText.trim() ?? ""
  }, origin)
  if (heading === null) throw new DeviceReadError("The page left the approved origin.")
  if (!heading) throw new DeviceReadError("Device Extract found no readable h1 on the approved page.")
  return heading.slice(0, 4096)
}

import { approvedOrigin } from "./origin.mjs"

export async function openWorkflowTab(origin, address) {
  const allowed = (raw) => {
    const url = new URL(raw)
    return (
      ["https:", "http:"].includes(url.protocol) &&
      url.origin === origin &&
      !url.username &&
      !url.password
    )
  }
  if (!allowed(address))
    throw new Error("URL is outside the locally approved origin.")
  const unlock = await lockProfile()
  let stagehand, page
  async function close() {
    try {
      await page?.close()
    } finally {
      try { await stagehand?.close() } finally { await unlock() }
    }
  }
  try {
    stagehand = await attachCompanionBrowser()
    await stagehand.init()
    page = await stagehand.context.newPage()
    await page.sendCDP("Network.setBypassServiceWorker", { bypass: true })
    const session = page.getSessionForFrame(page.mainFrameId())
    session.on("Fetch.requestPaused", ({ requestId, request }) => {
      const permit =
        ["GET", "HEAD"].includes(request.method) && allowed(request.url)
      void session
        .send(
          permit ? "Fetch.continueRequest" : "Fetch.failRequest",
          permit ? { requestId } : { requestId, errorReason: "BlockedByClient" }
        )
        .catch(() => {})
    })
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] })
    const title = await navigateApproved(stagehand, page, address, allowed)
    return {
      title,
      close,
      async read(instruction) {
        if (!allowed(page.url())) throw new Error("Unexpected navigation.")
        return readHeading(page, origin, instruction)
      },
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

// Only this child process owns the CDP connection. Terminating the child
// disconnects automation even while a provider call or navigation is blocked.
if (process.send) {
  let tab
  process.on("disconnect", () => process.exit())
  process.on("message", async ({ command, origin }) => {
    try {
      let text
      if (command.type === "open-url" && !tab) {
        tab = await openWorkflowTab(approvedOrigin(origin), command.value)
        text = tab.title
      } else if (command.type === "extract" && tab) {
        text = await tab.read(command.value)
        await tab.close()
        tab = undefined
      } else throw new Error("Unexpected step.")
      process.send({ text: text.slice(0, 4096) })
    } catch (error) {
      try {
        await tab?.close()
      } finally {
        const notice = error instanceof ProfileVerificationError ? "profile"
          : error instanceof DeviceReadError ? "heading" : undefined
        process.send({ text: null, notice, uncertain: error instanceof NavigationUncertain })
      }
    }
  })
}
