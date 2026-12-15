import { createHash, randomBytes } from "node:crypto"

type Query = (statement: string, params: string[]) => Promise<Record<string, unknown>[]>
export type DeviceOwner = { userId: string; orgId: string }
export type Device = { id: string; name: string; status: "online" | "offline" | "revoked" }

const hash = (value: string) => createHash("sha256").update(value).digest("hex")

export function deviceStore(query: Query) {
  async function issue(owner: DeviceOwner, orgLabel: string, name: string) {
    if (!name.trim() || name.trim().length > 64) throw new Error("Use a name of 1–64 characters.")
    const selector = randomBytes(5).toString("hex")
    const secret = randomBytes(5).toString("hex")
    await query(`INSERT INTO device_pairings
      (user_id, org_id, org_label, name, selector, code_hash, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, now() + interval '5 minutes')
      ON CONFLICT (user_id, org_id) DO UPDATE SET
        org_label = excluded.org_label, name = excluded.name, selector = excluded.selector,
        code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
      [owner.userId, owner.orgId, orgLabel, name.trim(), selector, hash(secret)])
    return `${selector}-${secret}`
  }

  async function pair(code: string, confirm: boolean) {
    if (!/^[0-9a-f]{10}-[0-9a-f]{10}$/.test(code)) return null
    const [selector, secret] = code.split("-")
    // Bound even unknown-code traffic across server instances, using at most
    // sixteen rows. No client-supplied forwarding headers are trusted.
    const budget = await query(`INSERT INTO device_pairing_limits AS l (bucket, resets_at, attempts)
      VALUES ($1, now() + interval '1 minute', 1)
      ON CONFLICT (bucket) DO UPDATE SET
        attempts = CASE WHEN l.resets_at <= now() THEN 1 ELSE l.attempts + 1 END,
        resets_at = CASE WHEN l.resets_at <= now() THEN excluded.resets_at ELSE l.resets_at END
      WHERE l.resets_at <= now() OR l.attempts < 30 RETURNING bucket`, [selector[0]])
    if (!budget.length) return "rate-limited"
    // Every probe of a live selector uses one of six attempts, including preview.
    // Row locking serializes concurrent attempts. Only confirmation consumes the code.
    const [attempt] = await query(`UPDATE device_pairings SET attempts = attempts + 1
      WHERE selector = $1 AND expires_at > now() AND attempts < 6
      RETURNING CASE WHEN code_hash = $2 THEN org_label END AS organization,
                CASE WHEN code_hash = $2 THEN name END AS name`, [selector, hash(secret)])
    if (typeof attempt?.organization !== "string" || typeof attempt.name !== "string") return null
    if (!confirm) return { organization: attempt.organization, name: attempt.name }

    const token = randomBytes(32).toString("hex")
    const created = await query(`WITH claimed AS (
        DELETE FROM device_pairings WHERE selector = $1 AND code_hash = $2 AND expires_at > now()
        RETURNING user_id, org_id, name
      ) INSERT INTO devices (user_id, org_id, name, token_hash, credential_expires_at)
      SELECT user_id, org_id, name, $3, now() + interval '90 days' FROM claimed RETURNING id`, [selector, hash(secret), hash(token)])
    return created.length ? { organization: attempt.organization, name: attempt.name, token } : null
  }

  async function heartbeat(token: string) {
    if (!/^[0-9a-f]{64}$/.test(token)) return false
    const rows = await query(`UPDATE devices SET last_seen_at = now()
      WHERE token_hash = $1 AND (credential_expires_at IS NULL OR credential_expires_at > now())
      RETURNING id`, [hash(token)])
    return rows.length === 1
  }

  async function list(owner: DeviceOwner): Promise<Device[] | null> {
    const ready = await query(`SELECT 1 AS ready
      WHERE to_regclass('devices') IS NOT NULL
        AND to_regclass('device_pairings') IS NOT NULL
        AND to_regclass('device_pairing_limits') IS NOT NULL`, [])
    if (!ready.length) return null
    const rows = await query(`SELECT id, name, CASE WHEN token_hash IS NULL OR credential_expires_at <= now() THEN 'revoked'
      WHEN last_seen_at > now() - interval '45 seconds' THEN 'online' ELSE 'offline' END AS status
      FROM devices WHERE user_id = $1 AND org_id = $2 ORDER BY name, id`, [owner.userId, owner.orgId])
    return rows as Device[]
  }

  async function revoke(owner: DeviceOwner, id: string) {
    await query(`UPDATE devices SET token_hash = NULL
      WHERE user_id = $1 AND org_id = $2 AND id = $3`, [owner.userId, owner.orgId, id])
  }
  return { issue, pair, heartbeat, list, revoke }
}
