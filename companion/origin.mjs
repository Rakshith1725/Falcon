import { pathToFileURL } from "node:url"

export function approvedOrigin(input) {
  // Reject path traversal and URL parser repairs before normalization.
  if (typeof input !== "string" || !/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(input))
    throw new Error("Enter a valid test origin.")
  let url
  try { url = new URL(input) } catch { throw new Error("Enter a valid test origin.") }
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.username || url.password || url.href !== url.origin + "/")
    throw new Error("Approve an HTTPS origin or a loopback HTTP test origin.")
  return url.origin
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(approvedOrigin(process.argv[2])) }
  catch { process.exitCode = 1 }
}
