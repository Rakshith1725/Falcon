import { attachCompanionBrowser } from "../features/workflows/lib/workflow-browser.ts"
import { openUrl } from "../features/workflows/nodes/open-url.ts"
import { extract } from "../features/workflows/nodes/extract.ts"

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
    const { title } = await openUrl({ stagehand, page, url: address })
    if (!allowed(page.url())) throw new Error("Unexpected navigation.")
    return {
      title,
      close,
      async read(instruction) {
        if (!allowed(page.url())) throw new Error("Unexpected navigation.")
        const { extraction } = await extract({ stagehand, page, instruction })
        if (!allowed(page.url())) throw new Error("Unexpected navigation.")
        return extraction
      },
    }
  } catch (error) {
    await close()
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
    } catch {
      try {
        await tab?.close()
      } finally {
        process.send({ text: null })
      }
    }
  })
}
