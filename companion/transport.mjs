// Exit status understood by the Windows Credential Locker owner (falcon.ps1).
export const executionExitCode = error => error?.status === 401 ? 41 : 1

export function executionPost(endpoint, credential, session) {
  return async (action, data = {}, signal) => {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(4500),
      headers: {
        authorization: "Bearer " + credential,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action, session, ...data }),
    })
    if (!response.ok) throw Object.assign(new Error("Session unavailable"), { status: response.status })
    if (["poll", "stop", "status"].includes(action)) return response.json()
  }
}
