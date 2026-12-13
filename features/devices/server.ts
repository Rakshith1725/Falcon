import { auth } from "@clerk/nextjs/server"
import { sql } from "@/lib/db"
import { deviceStore } from "./store"

export const devices = deviceStore((statement, params) => sql.query(statement, params))

export async function currentOwner() {
  const { userId, orgId, orgSlug } = await auth()
  if (!userId || !orgId) throw new Error("Sign in and select an organization.")
  return { userId, orgId, orgLabel: orgSlug || orgId }
}
