import { auth } from "@clerk/nextjs/server"
import { devices } from "@/features/devices/server"
import { DevicePanel } from "@/features/devices/device-panel"

export default async function DevicesPage() {
  const { userId, orgId } = await auth()
  const pairedDevices = userId && orgId ? await devices.list({ userId, orgId }) : null
  return (
    <main className="mx-auto w-full max-w-2xl space-y-6 overflow-auto p-8">
      <h1 className="text-2xl font-semibold">Devices</h1>
      {!userId || !orgId ? (
        <p>Select an organization to pair a device.</p>
      ) : pairedDevices === null ? (
        <p>Device pairing needs database setup. Apply the device pairing migration described in the project README, then refresh this page.</p>
      ) : (
        <DevicePanel key={JSON.stringify([userId, orgId])} devices={pairedDevices} />
      )}
    </main>
  )
}
