// Executor diagnostics can contain page snapshots and provider credentials.
// Keep successful outputs on the scoped inspector channel only.
export function checkedOutput(output: unknown) {
  if (output && typeof output === "object" &&
      (("success" in output && output.success === false) ||
       ("ok" in output && output.ok === false))) {
    throw new Error("The executor reported failure.")
  }
  return output
}
