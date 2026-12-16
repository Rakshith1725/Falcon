import { executions } from "@/features/devices/execution-server"
import { isId } from "@/features/devices/execution"
import { currentOwner } from "@/features/devices/server"

// An abortable dashboard read. Clerk protects this route, unlike companion POSTs.
export async function GET(request: Request) {
  const workflow = new URL(request.url).searchParams.get("workflow")
  if (!isId(workflow)) return new Response(null, { status: 400 })
  const owner = await currentOwner()
  try {
    const [outcomes, devices] = await Promise.all([
      executions.outcomes(owner, workflow),
      executions.targets(owner),
    ])
    return Response.json({ outcomes, devices }, { headers: { "Cache-Control": "private, no-store" } })
  } catch {
    return new Response(null, { status: 503 })
  }
}
