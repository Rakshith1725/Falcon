const categories = {
  task: "Workflow task failed",
  request: "Server request failed",
  render: "Dashboard render failed",
  runtime: "Application error",
} as const

// Build a fresh event. Never copy exception text, scopes, breadcrumbs,
// request data, local variables, traces or context from the original.
export function diagnostic(category: keyof typeof categories) {
  return { level: "error" as const, message: categories[category] }
}

export const diagnosticOptions = {
  defaultIntegrations: false as const,
  sendDefaultPii: false,
  enableLogs: false,
  tracesSampleRate: 0,
  maxBreadcrumbs: 0,
  beforeSend(event: { message?: string }) {
    const category = (Object.keys(categories) as (keyof typeof categories)[])
      .find(key => categories[key] === event.message)
    return { type: undefined, ...diagnostic(category ?? "runtime") }
  },
  beforeSendTransaction: () => null,
  beforeSendLog: () => null,
}
