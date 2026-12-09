"use server"

import { revalidatePath } from "next/cache"
import { currentOwner, devices } from "./server"

export async function issueCode(_previous: string, form: FormData) {
  const owner = await currentOwner()
  return devices.issue(owner, owner.orgLabel, String(form.get("name") ?? ""))
}

export async function unpair(id: string) {
  await devices.revoke(await currentOwner(), id)
  revalidatePath("/devices")
}
