import { createHash, randomUUID } from "node:crypto"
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

export function executionStore(query: Query) {
  // One row per device serializes reservations and pins every run to the
  // currently armed companion process. A restarted process gets a new session.
  const device = `SELECT id FROM devices WHERE token_hash = $1`
  const live = "seen_at > now() - interval '10 seconds'"
  const hash = (token: string) =>
    createHash("sha256").update(token).digest("hex")
  const authorized = `device_id = (${device}) AND session_id = $2`
  const active = `${live} AND deadline > now()`
  // Keep only receipts when advancing the slot. Page text is needed only
  // by the task for the current step. Older scalar results predate receipts.
  const receiptsOnly = "CASE WHEN jsonb_typeof(result)='object' THEN result - 'text' END"
  async function authenticated(token: string) {
    return (await query(device, [hash(token)])).length > 0
  }

  async function connect(token: string, session: string) {
    const rows = await query(
      `INSERT INTO device_execution (device_id, session_id, seen_at)
      SELECT id, $2, now() FROM devices WHERE token_hash = $1
      ON CONFLICT (device_id) DO UPDATE SET session_id = excluded.session_id, seen_at = now(),
      run_id = NULL, command = NULL, result = NULL, state = 'idle'
      WHERE device_execution.seen_at <= now() - interval '10 seconds' RETURNING device_id`,
      [hash(token), session]
    )
    return !!rows.length
  }
  async function targets(owner: DeviceOwner) {
    const rows = await query(
      `SELECT d.id, d.name, CASE WHEN e.seen_at > now() - interval '10 seconds'
      THEN 'online' ELSE 'offline' END AS status FROM devices d LEFT JOIN device_execution e ON e.device_id=d.id
      WHERE d.user_id=$1 AND d.org_id=$2 AND d.token_hash IS NOT NULL ORDER BY d.name`,
      [owner.userId, owner.orgId]
    )
    return rows as { id: string; name: string; status: "online" | "offline" }[]
  }
  async function reserve(owner: DeviceOwner, deviceId: string, run: string) {
    const rows = await query(
      `UPDATE device_execution e SET run_id=$4, state='reserved', step_id=NULL,
      deadline=now()+interval '45 seconds', command=NULL, result=${receiptsOnly}, wait_id=NULL, claim_id=NULL
      FROM devices d WHERE d.id=e.device_id AND d.id=$3 AND d.user_id=$1 AND d.org_id=$2
      AND d.token_hash IS NOT NULL AND ${live} AND (run_id IS NULL OR deadline <= now()) RETURNING e.device_id`,
      [owner.userId, owner.orgId, deviceId, run]
    )
    if (!rows.length)
      throw new Error(
        "Device offline, busy, or unavailable. Arm the companion and run again."
      )
  }
  async function dispatch(
    run: string,
    step: string,
    command: BrowserCommand,
    waitId: string
  ) {
    const rows = await query(
      `UPDATE device_execution SET step_id=$2, command=$3::jsonb, wait_id=$4,
      claim_id=$5, state='queued', result=${receiptsOnly}, deadline=now()+interval '90 seconds'
      WHERE run_id=$1 AND state IN ('reserved','answered') AND ${active} RETURNING device_id`,
      [run, step, JSON.stringify(command), waitId, randomUUID()]
    )
    if (!rows.length) throw new Error("Device run stopped or expired.")
  }
  async function poll(token: string, session: string) {
    const params = [hash(token), session]
    const [lease] = await query(
      `WITH live_device AS (
      UPDATE devices SET last_seen_at=now() WHERE token_hash=$1 RETURNING id
    ) UPDATE device_execution SET seen_at=now() WHERE device_id=(SELECT id FROM live_device)
      AND session_id=$2 AND ${live} RETURNING CASE WHEN deadline > now() THEN run_id END AS run`,
      params
    )
    if (!lease) return null
    const [command] = await query(
      `UPDATE device_execution SET state='claimed'
      WHERE ${authorized} AND state='queued' AND ${active}
      RETURNING run_id AS run, step_id AS step, claim_id AS claim, command, deadline`,
      params
    )
    return { run: command?.run ?? lease.run, command }
  }
  async function answer(
    token: string,
    session: string,
    run: string,
    step: string,
    claim: string,
    operation: string,
    result: string | null
  ) {
    const signature = hash(JSON.stringify([run, step, claim, operation, result]))
    const [row] = await query(
      `UPDATE device_execution SET result=jsonb_build_object('text', $6::jsonb, 'receipts',
        COALESCE((SELECT jsonb_object_agg(key,value) FROM jsonb_each(result->'receipts')
          WHERE (value->>'deadline')::timestamptz > now()), '{}'::jsonb)
        || jsonb_build_object($5::text, jsonb_build_object('signature',$7::text,'wait',wait_id,'deadline',deadline))),
        state='answered'
      WHERE ${authorized} AND run_id=$3 AND step_id=$4 AND claim_id=$5::uuid AND ${active}
      AND state='claimed'
      RETURNING wait_id`,
      [hash(token), session, run, step, claim, JSON.stringify(result), signature]
    )
    if (row) return row.wait_id as string
    // A task may already have consumed the answer and advanced or released
    // the slot before the companion receives its HTTP acknowledgement.
    const [receipt] = await query(
      `SELECT entry->>'wait' AS wait_id FROM device_execution
       CROSS JOIN LATERAL (SELECT result->'receipts'->$3::text AS entry) receipt
       WHERE ${authorized} AND ${live} AND entry->>'signature'=$4
         AND (entry->>'deadline')::timestamptz > now()`,
      [hash(token), session, claim, signature]
    )
    return receipt?.wait_id as string | undefined
  }
  async function result(run: string, step: string) {
    const [row] = await query(
      `SELECT CASE WHEN jsonb_typeof(result)='object' THEN result->'text' ELSE result END AS result
      FROM device_execution WHERE run_id=$1 AND step_id=$2
      AND state='answered' AND ${active}`,
      [run, step]
    )
    if (typeof row?.result !== "string")
      throw new Error(
        "Device stopped, expired, or could not execute this step."
      )
    return row.result
  }
  async function disconnect(token: string, session: string) {
    const [row] = await query(
      `DELETE FROM device_execution WHERE ${authorized} RETURNING wait_id`,
      [hash(token), session]
    )
    return row?.wait_id as string | undefined
  }
  async function release(run: string) {
    await query(
      `UPDATE device_execution SET run_id=NULL, state='idle', command=NULL, result=${receiptsOnly}, wait_id=NULL
      WHERE run_id=$1`,
      [run]
    )
  }
  return {
    authenticated,
    connect,
    targets,
    reserve,
    dispatch,
    poll,
    answer,
    result,
    disconnect,
    release,
  }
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
