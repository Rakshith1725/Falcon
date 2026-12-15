import type { DeviceOutcome } from "./execution"

export function outcomeLabel(outcome?: DeviceOutcome) {
  if (!outcome) return
  if (outcome.state === "cancelling") return "Cancellation requested"
  const review = outcome.review === "required" ? ". Outcome uncertain. Review required" : ""
  if (outcome.state === "cancelled") return "Cancellation confirmed" + review
  if (outcome.state === "lost") return "Connection lost" + review
  if (outcome.state === "failed") return "Device step failed"
}
