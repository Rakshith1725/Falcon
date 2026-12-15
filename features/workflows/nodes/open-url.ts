import type { Stagehand } from "@browserbasehq/stagehand"

export class HttpNavigationError extends Error {
  constructor(status: number) {
    super(`Navigation returned HTTP ${status}.`)
  }
}

export async function openUrl({
  stagehand,
  url,
  page = stagehand.context.pages()[0],
}: {
  stagehand: Stagehand
  url: string
  page?: ReturnType<Stagehand["context"]["pages"]>[number]
}) {
  const response = await page.goto(url, { waitUntil: "load", timeoutMs: 30_000 })

  // Stagehand returns null for some same-document navigations.
  if (response && response.status() >= 400) throw new HttpNavigationError(response.status())
  return { url: page.url(), title: await page.title() }
}
