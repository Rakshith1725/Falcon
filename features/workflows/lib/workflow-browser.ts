import { LLMClient, Stagehand } from "@browserbasehq/stagehand"
import { verifiedCompanionDebugger } from "../../../companion/profile.mjs"

const model = "google/gemini-3.5-flash-lite"

// Resolve Chrome's HTTP discovery endpoint on every run. The WebSocket path
// changes when Chrome restarts and belongs only to the local worker.
async function discoverChrome(origin: string) {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    throw new Error("CHROME_CDP_URL must be a loopback HTTP origin.")
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("CHROME_CDP_URL must be a loopback HTTP origin.")
  }

  try {
    const response = await fetch(new URL("/json/version", url), {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error()
    const { webSocketDebuggerUrl } = await response.json()
    const ws = new URL(webSocketDebuggerUrl)
    if (
      ws.protocol !== "ws:" ||
      ws.host !== url.host ||
      ws.username ||
      ws.password ||
      ws.search ||
      ws.hash ||
      !/^\/devtools\/browser\/[\w-]+$/.test(ws.pathname)
    )
      throw new Error()
    return ws.href
  } catch {
    throw new Error(
      "Cannot reach the local Chrome debugger. Start the Falcon Chrome profile and check CHROME_CDP_URL."
    )
  }
}

export async function createWorkflowBrowser(
  environmentType: string,
  orgId: string,
  forceCloud = false
) {
  const mode = forceCloud ? "BROWSERBASE" : process.env.BROWSER_MODE ?? "BROWSERBASE"
  if (mode === "BROWSERBASE") {
    if (!process.env.BROWSERBASE_API_KEY)
      throw new Error("Set BROWSERBASE_API_KEY for BROWSERBASE mode.")
    return new Stagehand({
      env: "BROWSERBASE",
      apiKey: process.env.BROWSERBASE_API_KEY,
      model,
      disablePino: true,
    })
  }

  if (mode !== "LOCAL")
    throw new Error("BROWSER_MODE must be LOCAL or BROWSERBASE.")
  if (environmentType !== "DEVELOPMENT")
    throw new Error(
      "LOCAL mode requires a Trigger.dev development worker on the Chrome machine."
    )
  if (!orgId || orgId !== process.env.FALCON_LOCAL_ORG_ID)
    throw new Error(
      "This organization is not configured for the local Chrome profile."
    )
  if (!process.env.GOOGLE_API_KEY)
    throw new Error("Set GOOGLE_API_KEY for LOCAL mode.")
  return attachLocalBrowser(false)
}

class LiteralOnlyClient extends LLMClient {
  async createChatCompletion(): Promise<never> {
    throw new Error("Model calls are disabled for paired device extraction.")
  }
}

export function attachCompanionBrowser() {
  return attachLocalBrowser(true)
}

async function attachLocalBrowser(companion: boolean) {
  if (
    process.env.BROWSERBASE_CONFIG_DIR ||
    process.env.BROWSERBASE_FLOW_LOGS === "1"
  ) {
    throw new Error(
      "Disable Stagehand file and flow logging for the authenticated local profile."
    )
  }

  const cdpUrl = companion
    ? await verifiedCompanionDebugger(discoverChrome)
    : await discoverChrome(process.env.CHROME_CDP_URL ?? "http://127.0.0.1:9222")
  return new Stagehand({
    env: "LOCAL",
    localBrowserLaunchOptions: { cdpUrl },
    keepAlive: true,
    ...(companion ? { model, llmClient: new LiteralOnlyClient(model) }
      : { model: { modelName: model, apiKey: process.env.GOOGLE_API_KEY } }),
    disablePino: true,
    disableAPI: true,
    verbose: 0,
    logger: () => { },
  })
}
