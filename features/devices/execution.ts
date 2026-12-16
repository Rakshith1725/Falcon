import { createHash } from "node:crypto"
import type { WorkflowGraph } from "../../lib/db/schema"
import type { DeviceOwner } from "./store"

type Query = (
  statement: string,
  params: string[]
) => Promise<Record<string, unknown>[]>
export type ExecutionTarget = "cloud" | "worker" | { deviceId: string }
export type BrowserCommand = { type: "open-url" | "extract"; value: string }

export function freezeRun(graph: WorkflowGraph, target: ExecutionTarget) {
  if (target !== "cloud" && target !== "worker") {
    if (!target || !isId(target.deviceId))
      throw new Error("Select a paired device.")
    const types = ["start", "open-url", "extract"]
    const ids = types.map(
      (type) => graph.nodes.find((n) => n.data.type === type)?.id
    )
    if (
      graph.nodes.length !== 3 ||
      ids.some((id) => !id) ||
      new Set(ids).size !== 3 ||
      graph.edges.length !== 2 ||
      !ids
        .slice(1)
        .every((id, i) =>
          graph.edges.some(
            (edge) => edge.source === ids[i] && edge.target === id
          )
        )
    ) {
      throw new Error("Device runs support Start → Open URL → Extract.")
    }
  }
  return structuredClone({ graph, target })
}

export function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
  )
}

type Scope = { run: string; operation: string | null; claim: string | null }

export function validScope(scope: Scope) {
  return isId(scope.run) && (scope.operation === null || isId(scope.operation)) &&
    (scope.claim === null || isId(scope.claim))
}

export type DeviceOutcome = {
  id: string
  state: string
  review: "required" | "clear"
  device: string
  workflow: string
  name: string
  extraction?: string | null
  step: string | null
}

export function executionStore(query: Query) {
  const hash = (value: string) => createHash("sha256").update(value).digest("hex")
  const valid = "token_hash IS NOT NULL AND (credential_expires_at IS NULL OR credential_expires_at > now())"
  const device = `SELECT id FROM devices WHERE token_hash=$1 AND ${valid}`
  const live = "seen_at > now() - interval '10 seconds'"
  const connected = `EXISTS (SELECT 1 FROM device_execution e JOIN devices d ON d.id=e.device_id
    WHERE e.device_id=r.device_id AND e.session_id=r.session_id AND ${live} AND ${valid})`
  const busy = "state IN ('reserved','queued','claimed','answered','cancelling')"
  const authorized = `r.device_id = (${device}) AND r.session_id=$2`
  const owned = "SELECT id FROM devices WHERE user_id=$1 AND org_id=$2"

  async function authenticated(token: string) {
    return (await query(device, [hash(token)])).length > 0
  }

  // Reconcile on reads as well as on reservation. A dead worker or a replaced
  // session cannot make a previously claimed operation eligible for delivery.
  async function expire(owner: DeviceOwner) {
    await query(`UPDATE device_runs r SET state='lost', command=NULL,
      review_required=review_required OR state='claimed'
      WHERE device_id IN (${owned}) AND ${busy}
      AND (deadline <= now() OR NOT ${connected})`, [owner.userId, owner.orgId])
  }

  async function connect(token: string, session: string) {
    const rows = await query(
      `WITH linked AS (INSERT INTO device_execution (device_id, session_id, seen_at)
      SELECT id, $2, now() FROM devices WHERE token_hash=$1 AND ${valid}
      ON CONFLICT (device_id) DO UPDATE SET session_id=excluded.session_id, seen_at=now(),
        run_id=NULL, command=NULL, result=NULL, state='idle'
      WHERE device_execution.seen_at <= now() - interval '10 seconds'
      AND device_execution.session_id <> excluded.session_id RETURNING device_id),
      interrupted AS (
        UPDATE device_runs r SET state='lost', command=NULL, review_required=review_required OR state='claimed'
        WHERE device_id IN (SELECT device_id FROM linked) AND ${busy}
      ) SELECT device_id FROM linked`,
      [hash(token), session]
    )
    return !!rows.length
  }

  async function targets(owner: DeviceOwner) {
    const rows = await query(
      `SELECT d.id, d.name, CASE WHEN ${live} THEN 'online' ELSE 'offline' END AS status
       FROM devices d LEFT JOIN device_execution e ON e.device_id=d.id
       WHERE d.user_id=$1 AND d.org_id=$2 AND ${valid} ORDER BY d.name`,
      [owner.userId, owner.orgId]
    )
    return rows as { id: string; name: string; status: "online" | "offline" }[]
  }

  async function outcomes(owner: DeviceOwner, workflow: string) {
    await expire(owner)
    const rows = await query(`SELECT r.id, r.state, r.step_id AS step, d.name, d.id AS device, workflow_id AS workflow,
      CASE WHEN workflow_id=$3 AND state='completed' THEN receipts->step_id->>'text' END AS extraction,
      CASE WHEN review_required THEN 'required' ELSE 'clear' END AS review
      FROM device_runs r JOIN devices d ON d.id=r.device_id
      WHERE d.user_id=$1 AND d.org_id=$2 AND (workflow_id=$3 OR review_required)
      ORDER BY review_required DESC, created_at DESC LIMIT 50`, [owner.userId, owner.orgId, workflow])
    return rows as DeviceOutcome[]
  }

  async function review(owner: DeviceOwner, run: string) {
    const rows = await query(`UPDATE device_runs SET review_required=false
      WHERE device_id IN (${owned}) AND id=$3 AND review_required AND state IN ('lost','cancelled')
      RETURNING id`, [owner.userId, owner.orgId, run])
    if (!rows.length) throw new Error("Review unavailable.")
  }

  async function reserve(owner: DeviceOwner, deviceId: string, run: string, workflow: string) {
    await expire(owner)
    const rows = await query(
      `WITH reserved AS (INSERT INTO device_runs (id,device_id,workflow_id,session_id,state,deadline)
      SELECT $4, d.id, $5, e.session_id, 'reserved', now()+interval '45 seconds'
      FROM device_execution e JOIN devices d ON d.id=e.device_id
      WHERE d.id=$3 AND d.user_id=$1 AND d.org_id=$2 AND ${valid} AND ${live}
      AND NOT EXISTS (SELECT 1 FROM device_runs WHERE workflow_id=$5 AND device_id IN (${owned})
        AND review_required)
      FOR UPDATE OF e ON CONFLICT DO NOTHING RETURNING id,device_id)
      UPDATE device_execution e SET run_id=reserved.id FROM reserved
      WHERE e.device_id=reserved.device_id RETURNING reserved.id`,
      [owner.userId, owner.orgId, deviceId, run, workflow]
    )
    if (!rows.length) throw new Error("Device offline, busy, or awaiting review.")
  }

  // The worker may re-enter the graph from the start. Only the first dispatch
  // creates an operation. Later attempts reuse the first wait or its receipt.
  async function dispatch(run: string, step: string, command: BrowserCommand, waitId: string) {
    const params = [run, step, JSON.stringify(command), waitId]
    const [created] = await query(
      `UPDATE device_runs r SET step_id=$2, command=$3::jsonb, wait_id=$4,
       operation_id=gen_random_uuid(), claim_id=NULL, state='queued', deadline=now()+interval '90 seconds'
       WHERE id=$1 AND ((state='reserved' AND $3::jsonb->>'type'='open-url')
        OR (state='answered' AND $3::jsonb->>'type'='extract'))
       AND NOT (receipts ? $2) AND deadline>now() AND ${connected}
       RETURNING wait_id, operation_id`, params)
    if (created) return { wait: created.wait_id as string, operation: created.operation_id as string }

    const [prior] = await query(
      `SELECT state, wait_id, operation_id, receipts->$2::text AS result
       FROM device_runs r WHERE id=$1 AND (
         (state IN ('answered','completed','queued','claimed') AND receipts->$2::text->>'digest'=encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex'))
         OR (state IN ('queued','claimed') AND step_id=$2 AND (command-'authorized')=$3::jsonb
           AND deadline>now() AND ${connected}))`, params.slice(0, 3))
    if (!prior) throw new Error("Device step unavailable.")
    if (prior.result) {
      const receipt = prior.result as { text: string; operation: string }
      return { text: receipt.text, operation: receipt.operation }
    }
    return { wait: prior.wait_id as string, operation: prior.operation_id as string }
  }

  async function poll(token: string, session: string) {
    const params = [hash(token), session]
    const [lease] = await query(
      `WITH live_device AS (
        UPDATE devices SET last_seen_at=now() WHERE token_hash=$1 AND ${valid} RETURNING id
      ) UPDATE device_execution SET seen_at=now() WHERE device_id=(SELECT id FROM live_device)
       AND session_id=$2 AND ${live} RETURNING device_id`, params)
    if (!lease) return null
    const [row] = await query(
      `WITH expired AS (
        UPDATE device_runs r SET state='lost', command=NULL, review_required=review_required OR state='claimed'
        WHERE ${authorized} AND ${busy} AND deadline<=now()
       ), current_run AS (
        SELECT id, state, operation_id AS op, claim_id AS lease FROM device_runs r
        WHERE ${authorized} AND ${busy} AND deadline>now() AND ${connected} FOR UPDATE
       ), claimed AS (
        UPDATE device_runs SET state='claimed', claim_id=gen_random_uuid()
        WHERE id IN (SELECT id FROM current_run WHERE state='queued')
        RETURNING step_id, operation_id, claim_id, command, deadline
       ) SELECT id AS run, state, op, lease, step_id AS step, operation_id AS operation, claim_id AS claim,
         command, deadline FROM current_run LEFT JOIN claimed ON true`, params)
    if (!row) return { run: null }
    const scope = { run: row.run, operation: row.op, claim: row.lease }
    if (row.state === "cancelling") return { ...scope, cancel: true }
    return { ...scope, command: row.state === "queued" ? row : undefined }
  }

  const scoped = `${authorized} AND r.id=$3
    AND operation_id IS NOT DISTINCT FROM NULLIF($4,'')::uuid
    AND claim_id IS NOT DISTINCT FROM NULLIF($5,'')::uuid`
  const scopeParams = (token: string, session: string, scope: Scope) =>
    [hash(token), session, scope.run, scope.operation ?? "", scope.claim ?? ""]

  // One conditional write grants permission to start. Even a lost grant
  // cannot be issued twice. The internal flag is excluded from command digests.
  async function authorize(token: string, session: string, scope: Scope & { step: string; command: BrowserCommand }) {
    if (!validScope(scope) || !scope.claim || !scope.operation || typeof scope.step !== "string" ||
        !scope.command || Object.hasOwn(scope.command, "authorized")) return false
    const rows = await query(`UPDATE device_runs r SET command=command || '{"authorized":true}'::jsonb
      WHERE ${scoped} AND state='claimed' AND step_id=$6 AND command=$7::jsonb
      AND deadline>clock_timestamp() AND ${connected}
      AND device_id IN (SELECT id FROM devices WHERE token_hash=$1 AND ${valid} FOR SHARE)
      RETURNING id`, [...scopeParams(token, session, scope), scope.step, JSON.stringify(scope.command)])
    return rows.length === 1
  }

  async function status(token: string, session: string, scope: Scope) {
    if (!validScope(scope)) return
    const [row] = await query(`SELECT state FROM device_runs r
      WHERE ${scoped} AND ${connected} AND deadline>now()`, scopeParams(token, session, scope))
    return row?.state
  }

  async function answer(token: string, session: string, run: string, step: string,
    claim: string, operation: string, result: string | null) {
    const params = [hash(token), session, run, step, claim, operation, JSON.stringify(result)]
    const [row] = await query(
      `UPDATE device_runs r SET receipts=receipts || jsonb_build_object(step_id,
          jsonb_build_object('operation',operation_id,'claim',claim_id,'digest',encode(sha256(convert_to((command-'authorized')::text,'UTF8')),'hex'),
            'text',$7::jsonb,'wait',wait_id,'deadline',deadline)),
        state=CASE WHEN $7::jsonb='null'::jsonb THEN 'failed'
          WHEN command->>'type'='extract' THEN 'completed' ELSE 'answered' END, command=NULL
       WHERE ${authorized} AND id=$3 AND step_id=$4 AND claim_id=$5 AND operation_id=$6
        AND state='claimed' AND command @> '{"authorized":true}'::jsonb AND deadline>clock_timestamp() AND ${connected} RETURNING wait_id`, params)
    if (row) return row.wait_id as string
    const [receipt] = await query(
      `SELECT entry->>'wait' AS wait_id FROM device_runs r
       CROSS JOIN LATERAL (SELECT receipts->$4::text AS entry) receipt
       WHERE ${authorized} AND r.id=$3 AND ${connected}
         AND state NOT IN ('cancelling','cancelled','lost')
         AND entry->>'claim'=$5 AND entry->>'operation'=$6 AND entry->'text'=$7::jsonb
         AND (entry->>'deadline')::timestamptz > now()`, params)
    return receipt?.wait_id as string | undefined
  }

  async function result(run: string, step: string) {
    const [row] = await query(
      `SELECT receipts->$2::text->'text' AS result FROM device_runs
       WHERE id=$1 AND state IN ('answered','completed','queued','claimed')`, [run, step])
    if (typeof row?.result !== "string") throw new Error("Device step unavailable.")
    return row.result
  }

  async function cancel(owner: DeviceOwner, run: string) {
    await expire(owner)
    const [row] = await query(`UPDATE device_runs SET state='cancelling',
        review_required=state='claimed', deadline=least(deadline,now()+interval '10 seconds'), command=NULL
      WHERE device_id IN (${owned}) AND id=$3 AND state IN ('reserved','queued','claimed','answered')
      RETURNING id`, [owner.userId, owner.orgId, run])
    return !!row
  }

  async function disconnect(token: string, session: string, scope: Scope, stopped: boolean) {
    if (!validScope(scope)) return
    const params = scopeParams(token, session, scope)
    const [row] = await query(`UPDATE device_runs r SET
      state=CASE WHEN $6::boolean AND deadline>clock_timestamp() THEN 'cancelled' ELSE 'lost' END,
      review_required=review_required OR state='claimed', command=NULL
      WHERE ${scoped} AND ${connected} AND ${busy} RETURNING wait_id, state`,
      [...params, String(stopped)])
    if (row || !stopped) return row
    // An acknowledgement can lose its response. Only the same cancelled
    // operation can confirm again. Never transition a terminal run.
    const [prior] = await query(`SELECT wait_id,state FROM device_runs r
      WHERE ${scoped} AND state='cancelled' AND deadline>now()`, params)
    return prior
  }

  // A delayed disarm must not invalidate a subsequent reservation. reserve()
  // locks this row and records its generation even if the run ends quickly.
  async function disarm(token: string, session: string, lastRun: string | null) {
    const rows = await query(`UPDATE device_execution e SET seen_at='-infinity'
      WHERE device_id=(${device}) AND session_id=$2 AND run_id IS NOT DISTINCT FROM NULLIF($3,'')::uuid
      AND NOT EXISTS (SELECT 1 FROM device_runs r WHERE r.id=e.run_id AND ${busy} AND deadline>now())
      RETURNING device_id`, [hash(token), session, lastRun ?? ""])
    return !!rows.length
  }

  async function release(run: string) {
    await query(`UPDATE device_runs SET state='lost', review_required=state='claimed', command=NULL
      WHERE id=$1 AND state IN ('reserved','queued','claimed','answered')`, [run])
  }

  async function canRetry(run: string) {
    const rows = await query(`SELECT id FROM device_runs r WHERE id=$1 AND
      (state='completed' OR (state IN ('reserved','queued','claimed','answered')
       AND deadline>now() AND ${connected}))`, [run])
    return rows.length > 0
  }

  return { authenticated, connect, targets, outcomes, review, reserve, dispatch, poll,
    authorize, status, answer, result, cancel, disconnect, disarm, release, canRetry }
}

type ResultPost = {
  session: string
  run: unknown
  step: unknown
  claim: unknown
  operation: unknown
  text: unknown
}

export async function acceptResult(
  token: string,
  data: ResultPost,
  store: ReturnType<typeof executionStore>,
  complete: (id: string) => Promise<{ success: boolean }>,
  retrieve: (id: string) => Promise<{ status: string; output?: { received?: boolean } }>
) {
  if (!isId(data.session) || !isId(data.run) || !isId(data.claim) || !isId(data.operation) ||
      typeof data.step !== "string" ||
      !(data.text === null || (typeof data.text === "string" && data.text.length <= 4096))) {
    return new Response(null, { status: 400 })
  }
  const id = await store.answer(token, data.session, data.run, data.step, data.claim, data.operation, data.text)
  if (!id) return new Response(null, { status: 409 })
  try {
    if ((await complete(id)).success) return new Response(null, { status: 204 })
  } catch {
    // The completion request itself can lose its response.
  }
  const saved = await retrieve(id).catch(() => undefined)
  const received = saved?.status === "COMPLETED" && saved.output?.received === true
  return new Response(null, { status: received ? 204 : 503 })
}
