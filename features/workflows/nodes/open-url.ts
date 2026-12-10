import type { Stagehand } from "@browserbasehq/stagehand"

export async function openUrl({
  stagehand,
  url,
  page = stagehand.context.pages()[0],
}: {
  stagehand: Stagehand
  url: string
  page?: ReturnType<Stagehand["context"]["pages"]>[number]
}) {
  await page.goto(url, { waitUntil: "load", timeoutMs: 30_000 })

  return { url: page.url(), title: await page.title() }
}
