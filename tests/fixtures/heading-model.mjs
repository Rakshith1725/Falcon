// Loaded only by the disposable browser subprocess in the transport simulation.
// Only CDP discovery may use a real connection. Synthesize Gemini's structured
// responses after inspecting the actual Stagehand request from the fixture tab.
const fetchNormally = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.origin === new URL(process.env.CHROME_CDP_URL).origin)
    return fetchNormally(input, init)
  if (url.hostname !== "generativelanguage.googleapis.com")
    throw new Error("Unexpected test connection")
  const body = JSON.parse(init.body)
  const metadata = JSON.stringify(body.generationConfig).includes("completed")
  const seen = JSON.stringify(body.contents).includes("Test account")
  const reply = metadata
    ? { completed: true, progress: "done" }
    : { extraction: seen ? "Test account" : "" }
  return Response.json({
    candidates: [
      {
        content: { role: "model", parts: [{ text: JSON.stringify(reply) }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    },
  })
}
