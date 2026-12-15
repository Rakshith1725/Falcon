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
      if (data.protocol !== 2) return new Response(null, { status: 409 })
      const lease = await executions.poll(token, data.session)
      return lease
        ? Response.json(lease, { headers: { "Cache-Control": "no-store" } })
        : unavailable()
    }
    case "authorize":
      return await executions.authorize(token, data.session, data)
        ? new Response(null, { status: 204 }) : unavailable()
    case "status": {
      const state = await executions.status(token, data.session, data)
      return state ? Response.json({ state }) : unavailable()
    }
    case "disarm":
      if (data.run !== null && !isId(data.run)) return new Response(null, { status: 400 })
      return await executions.disarm(token, data.session, data.run)
        ? new Response(null, { status: 204 }) : unavailable()
    case "result": {
      const response = await acceptResult(token, data, executions,
        id => wait.completeToken(id, { received: true }, { retry: { maxAttempts: 1 } }),
        id => wait.retrieveToken<{ received?: boolean }>(id, { retry: { maxAttempts: 1 } }))
      return response.status === 409 ? unavailable() : response
    }
    case "stop": {
      const ended = await executions.disconnect(token, data.session, data, data.stopped === true)
      if (!ended) return unavailable()
      const waitId = ended.wait_id
      if (typeof waitId === "string") {
        after(async () => {
          const wake = await wait.completeToken(waitId, { stopped: true },
            { retry: { maxAttempts: 1 } }).catch(() => null)
          if (!wake?.success) console.warn("Device stop wakeup unconfirmed.")
        })
      }
      if (data.stopped === true && ended.state !== "cancelled") return unavailable()
      return Response.json({ state: ended.state, run: data.run, operation: data.operation, claim: data.claim })
    }
    default:
      return new Response(null, { status: 400 })
  }
}
