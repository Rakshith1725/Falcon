import { attachCompanionBrowser } from "../features/workflows/lib/workflow-browser.ts"
import { openUrl } from "../features/workflows/nodes/open-url.ts"
import { ProfileVerificationError } from "./profile.mjs"

class DeviceReadError extends Error {}
class NavigationUncertain extends Error {}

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

export function approvedOrigin(input) {
  const url = new URL(input)
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.href !== url.origin + "/"
  ) {
    throw new Error("Approve an HTTPS origin or a loopback HTTP test origin.")
  }
  return url.origin
}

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
  const stagehand = await attachCompanionBrowser()
  let page
  async function close() {
    try {
      await page?.close()
    } finally {
      await stagehand.close()
    }
  }
  try {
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
    const { title } = await openUrl({ stagehand, page, url: address }).catch(() => {
      // A timeout does not establish whether the server processed the request.
      throw new NavigationUncertain()
    })
    if (!allowed(page.url())) throw new Error("Unexpected navigation.")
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
