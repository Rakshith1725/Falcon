import { wait } from "@trigger.dev/sdk"
import { executions } from "@/features/devices/execution-server"
import { isId } from "@/features/devices/execution"

export async function POST(request: Request) {
  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
  if (!token) return new Response(null, { status: 401 })
  const data = await request.json().catch(() => null)
  if (!isId(data?.session)) return new Response(null, { status: 400 })
  const conflict = () => new Response(null, { status: 409 })
  switch (data.action) {
    case "connect":
      return (await executions.connect(token, data.session))
        ? new Response(null, { status: 204 })
        : conflict()
    case "poll": {
      const lease = await executions.poll(token, data.session)
      return lease
        ? Response.json(lease, { headers: { "Cache-Control": "no-store" } })
        : conflict()
    }
    case "result": {
      if (
        !isId(data.run) ||
        !isId(data.claim) ||
        typeof data.step !== "string" ||
        !(
          data.text === null ||
          (typeof data.text === "string" && data.text.length <= 4096)
        )
      ) {
        return new Response(null, { status: 400 })
      }
      const id = await executions.answer(
        token,
        data.session,
        data.run,
        data.step,
        data.claim,
        data.text
      )
      if (!id) return conflict()
      await wait.completeToken(id, { received: true })
      return new Response(null, { status: 204 })
    }
    case "stop": {
      const id = await executions.disconnect(token, data.session)
      if (id) await wait.completeToken(id, { stopped: true })
      return new Response(null, { status: 204 })
    }
    default:
      return new Response(null, { status: 400 })
  }
}
