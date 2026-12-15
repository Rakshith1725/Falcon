import { wait } from "@trigger.dev/sdk"
import { after } from "next/server"
import { executions } from "@/features/devices/execution-server"
import { acceptResult, isId } from "@/features/devices/execution"

export async function POST(request: Request) {
  try {
    return await handle(request)
  } catch {
    return new Response(null, { status: 503 })
  }
}

async function handle(request: Request) {
  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
  if (!token) return new Response(null, { status: 401 })
  const data = await request.json().catch(() => null)
  if (!isId(data?.session)) return new Response(null, { status: 400 })
  const unavailable = async () =>
    new Response(null, { status: (await executions.authenticated(token)) ? 409 : 401 })
  switch (data.action) {
    case "connect":
      return (await executions.connect(token, data.session))
        ? new Response(null, { status: 204 })
        : unavailable()
    case "poll": {
      const lease = await executions.poll(token, data.session)
      return lease
        ? Response.json(lease, { headers: { "Cache-Control": "no-store" } })
        : unavailable()
    }
    case "result": {
      const response = await acceptResult(token, data, executions,
        id => wait.completeToken(id, { received: true }, { retry: { maxAttempts: 1 } }),
        id => wait.retrieveToken<{ received?: boolean }>(id, { retry: { maxAttempts: 1 } }))
      return response.status === 409 ? unavailable() : response
    }
    case "stop": {
      const ended = await executions.disconnect(token, data.session, data.stopped === true)
      if (!ended) return unavailable()
      const waitId = ended.wait_id
      if (typeof waitId === "string") {
        after(async () => {
          await wait.completeToken(waitId, { stopped: true },
            { retry: { maxAttempts: 1 } }).catch(() => {})
        })
      }
      if (data.stopped === true && ended.state === "lost") return new Response(null, { status: 409 })
      return new Response(null, { status: 204 })
    }
    default:
      return new Response(null, { status: 400 })
  }
}
