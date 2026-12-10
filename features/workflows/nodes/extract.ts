import type { Stagehand } from "@browserbasehq/stagehand"

export async function extract({
  stagehand,
  instruction,
  page,
}: {
  stagehand: Stagehand
  instruction: string
  page?: ReturnType<Stagehand["context"]["pages"]>[number]
}) {
  const { extraction } = page
    ? await stagehand.extract(instruction, { page, selector: "h1", timeout: 50000 })
    : await stagehand.extract(instruction)

  return { extraction }
}
