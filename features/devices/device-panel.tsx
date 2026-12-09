"use client"

import { useActionState, useEffect } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { issueCode, unpair } from "./actions"
import type { Device } from "./store"

export function DevicePanel({ devices }: { devices: Device[] }) {
  const [code, issue, busy] = useActionState(issueCode, "")
  const router = useRouter()
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) router.refresh() }, 15000)
    return () => clearInterval(timer)
  }, [router])
  return (
    <>
      <form action={issue} className="space-y-3">
        <label htmlFor="device-name" className="text-sm font-medium">Device name</label>
        <Input id="device-name" name="name" required maxLength={64} placeholder="Windows laptop" />
        <Button disabled={busy}>Create pairing code</Button>
        {code && <p role="status" className="text-sm">Enter <code data-sentry-mask className="font-mono">{code}</code> in the Windows companion within five minutes.</p>}
      </form>
      <section aria-label="Paired devices" className="divide-y">
        {!devices.length && <p className="text-muted-foreground">No paired devices yet.</p>}
        {devices.map(device => (
          <div key={device.id} className="flex items-center gap-3 py-3">
            <span className="flex-1 break-words">{device.name}</span>
            <span className="text-sm capitalize">{device.status}</span>
            {device.status !== "revoked" &&
              <form action={unpair.bind(null, device.id)}><Button variant="outline" size="sm">Unpair</Button></form>}
          </div>
        ))}
      </section>
    </>
  )
}
