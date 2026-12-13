import { devices } from "@/features/devices/server"

export async function POST(request: Request) {
  const code = request.headers.get("authorization")?.match(/^Pair ([0-9a-f]{10}-[0-9a-f]{10})$/)?.[1]
  const confirm = new URL(request.url).searchParams.get("confirm") === "1"
  const result = code && await devices.pair(code, confirm)
  if (result === "rate-limited") {
    return new Response(null, { status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" } })
  }
  return Response.json(result || { error: "Pairing code unavailable" }, {
    status: result ? 200 : 401, headers: { "Cache-Control": "no-store" },
  })
}
