import { devices } from "@/features/devices/server"

export async function POST(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
  const active = token && await devices.heartbeat(token)
  return new Response(null, { status: active ? 204 : 401 })
}
