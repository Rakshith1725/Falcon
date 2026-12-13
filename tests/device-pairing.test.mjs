import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { connect, createServer } from "node:net"
import { WebSocketServer, createWebSocketStream } from "ws"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { deviceStore } from "../features/devices/store.ts"
import { acceptResult, executionStore, freezeRun } from "../features/devices/execution.ts"
import { serveDevice } from "../companion/session.mjs"
import { EventEmitter } from "node:events"
import { randomUUID } from "node:crypto"

const exec = promisify(execFile)
const migration = fileURLToPath(new URL("../lib/db/migrations/0001_device_pairing.sql", import.meta.url))
const executionMigration = fileURLToPath(new URL("../lib/db/migrations/standalone/device_execution.sql", import.meta.url))

test("the submitted graph and target survive subsequent editor changes", () => {
  const types = ["start", "open-url", "extract"]
  const graph = { nodes: types.map(type => ({ id: type, data: { type, values: { url: "https://test.invalid" } } })),
    edges: [{ source: "start", target: "open-url" }, { source: "open-url", target: "extract" }] }
  const originalDevice = randomUUID()
  const target = { deviceId: originalDevice }
  const snapshot = freezeRun(graph, target)
  graph.nodes[1].data.values.url = "https://changed.invalid"
  target.deviceId = randomUUID()
  assert.equal(snapshot.graph.nodes[1].data.values.url, "https://test.invalid")
  assert.equal(snapshot.target.deviceId, originalDevice)
  graph.edges.reverse()
  graph.edges[0].target = "start"
  assert.throws(() => freezeRun(graph, target), /support/)
})

// This suite always creates its own PostgreSQL cluster. Never use the app's database URL.
test("pairing, ownership, presence and revocation in disposable Postgres", async t => {
  const dir = await mkdtemp(join(tmpdir(), "falcon-pg-"))
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const port = String(probe.address().port)
  await new Promise(resolve => probe.close(resolve))
  const data = join(dir, "data")
  const options = { windowsHide: true, env: Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("PG"))
  ) }
  let started = false
  t.after(async () => {
    if (started) await exec("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], options)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  await exec("initdb", ["-D", data, "-A", "trust", "-U", "fixture", "--no-sync", "--no-locale", "-E", "UTF8"], { ...options, timeout: 90000 })
  // Windows PostgreSQL children can inherit the launcher's pipes. The daemon
  // writes to its private log and the test waits only for pg_ctl's exit.
  const launcher = spawn("pg_ctl", ["-D", data, "-l", join(dir, "postgres.log"),
    "-o", `-h 127.0.0.1 -p ${port}`, "-w", "start"], { ...options, stdio: "ignore" })
  assert.equal((await once(launcher, "exit"))[0], 0, "fixture Postgres did not start")
  started = true
  const args = ["-X", "-h", "127.0.0.1", "-p", port, "-U", "fixture", "-d", "postgres", "-v", "ON_ERROR_STOP=1"]

  // psql supplies quoted SQL literals for the fixture parameters. Output contains only
  // generated fixture data and is parsed privately, including during concurrent claims.
  async function query(statement, params = []) {
    const variables = params.flatMap((value, i) => ["-v", `v${i + 1}=${value}`])
    const child = spawn("psql", [...args, ...variables, "-qA", "-F", "\t", "-P", "footer=off", "-P", "null=(null)"], options)
    const closed = once(child, "close")
    child.stderr.resume()
    const values = params.map((_, i) => `:'v${i + 1}'`).join(",")
    child.stdin.end(params.length ? `PREPARE fixture AS ${statement};\nEXECUTE fixture(${values});\n` : statement + ";\n")
    let output = ""
    for await (const chunk of child.stdout) output += chunk
    assert.equal((await closed)[0], 0, "fixture SQL failed")
    const [header, ...lines] = output.trimEnd().split(/\r?\n/)
    const names = header.split("\t")
    return lines.map(line => Object.fromEntries(line.split("\t").map((val, i) =>
      [names[i], val === "(null)" ? null : ["command", "result"].includes(names[i]) ? JSON.parse(val) : val])))
  }
  const store = deviceStore(query)
  const alice = { userId: "alice", orgId: "shared" }
  const bob = { userId: "bob", orgId: "shared" }
  const other = { userId: "alice", orgId: "other" }
  assert.equal(await store.list(alice), null)
  await exec("psql", [...args, "-f", migration], options)
  assert.deepEqual(await store.list(alice), [])
  await t.test("journaled and standalone migration paths", async () => {
    const [baseline] = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../lib/db/migrations", import.meta.url)) })
    await query(baseline.sql.find(statement => statement.includes('CREATE TABLE "workflows"')))
    const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 })
    await once(proxy, "listening")
    proxy.on("connection", ws => {
      const wire = createWebSocketStream(ws)
      const pg = connect(Number(port), "127.0.0.1")
      wire.pipe(pg).pipe(wire)
      wire.on("error", () => pg.destroy())
      wire.on("close", () => pg.destroy())
      pg.on("error", () => wire.destroy())
    })
    const url = `postgres://fixture@127.0.0.1:${port}/postgres?sslmode=disable`
    async function migrate() {
      const opts = { ...options, timeout: 20000, env: { ...options.env,
        DATABASE_URL: url, DATABASE_URL_UNPOOLED: url, FIXTURE_PROXY_PORT: String(proxy.address().port) } }
      try {
        await exec(process.execPath, ["--import", "./tests/fixtures/local-neon.mjs",
          "./node_modules/drizzle-kit/bin.cjs", "migrate"], opts)
        return 0
      } catch (error) {
        return error.code
      }
    }
    try {
      await migrate()
      assert.ok(/relation "device_pairings" already exists/i.test(await readFile(join(dir, "postgres.log"), "utf8")),
        "disposable PostgreSQL should reject the unrecorded baseline")
      assert.deepEqual(await query("SELECT to_regclass('public.device_execution') AS name"), [{name:null}])
      for (let i = 0; i < 2; i++) await exec("psql", [...args, "-f", executionMigration], options)
      const columns = () => query("SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='device_execution' ORDER BY ordinal_position")
      const standaloneColumns = await columns()
      assert.equal(standaloneColumns.length, 11)
      await query("DROP TABLE device_execution")
      await query("INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES ($1,$2)", [baseline.hash, String(baseline.folderMillis)])
      assert.equal(await migrate(), 0)
      assert.equal((await query("SELECT to_regclass('public.device_execution') AS name"))[0].name, "device_execution")
      assert.equal((await query("SELECT count(*) AS n FROM drizzle.__drizzle_migrations"))[0].n, "2")
      assert.deepEqual(await columns(), standaloneColumns)
      // A journal ahead of the schema is also possible. The normal CLI does
      // not reconcile the missing physical table in that case.
      await query("DROP TABLE device_execution")
      assert.equal(await migrate(), 0)
      assert.deepEqual(await columns(), [])
      await exec("psql", [...args, "-f", executionMigration], options)
      assert.deepEqual(await columns(), standaloneColumns)
    } finally {
      for (const ws of proxy.clients) ws.terminate()
      await new Promise(resolve => proxy.close(resolve))
    }
  })
  const issue = () => store.issue(alice, "Shared Org", "Fixture PC")
  const expired = await issue()
  await query("UPDATE device_pairings SET expires_at = now()")
  assert.equal(await store.pair(expired, true), null)

  const limited = await issue()
  const [selector, secret] = limited.split("-")
  const wrong = selector + "-" + (secret.startsWith("a") ? "b" : "a") + secret.slice(1)
  for (let i = 0; i < 6; i++) assert.equal(await store.pair(wrong, false), null)
  assert.equal(await store.pair(limited, true), null)
  const code = await issue()
  await query("INSERT INTO device_pairing_limits VALUES ($1, now() + interval '1 minute', 30) ON CONFLICT (bucket) DO UPDATE SET attempts = 30", [code[0]])
  assert.equal(await store.pair(code, true), "rate-limited")
  await query("UPDATE device_pairing_limits SET resets_at = now()")
  const otherTokens = []
  for (const owner of [bob, other]) {
    const distinct = await store.issue(owner, owner.orgId, "Another PC")
    const paired = await store.pair(distinct, true)
    otherTokens.push(paired.token)
    assert.equal(await store.heartbeat(paired.token), true)
  }
  assert.deepEqual(await store.pair(code, false), { organization: "Shared Org", name: "Fixture PC" })
  const claims = await Promise.all([store.pair(code, true), store.pair(code, true)])
  assert.equal(claims.filter(Boolean).length, 1)
  assert.equal(await store.pair(code, true), null)
  const { token } = claims.find(Boolean)
  const [device] = await store.list(alice)
  assert.equal(device.status, "offline")
  for (const owner of [bob, other]) {
    const visible = await store.list(owner)
    assert.equal(visible.length, 1)
    assert.notEqual(visible[0].id, device.id)
    await store.revoke(owner, device.id)
  }
  assert.equal(await store.heartbeat(token), true)
  assert.equal((await store.list(alice))[0].status, "online")
  await query("UPDATE devices SET last_seen_at = now() - interval '46 seconds'")
  assert.equal((await store.list(alice))[0].status, "offline")
  await t.test("only the reserved owner, device, session, run and step can exchange commands", async () => {
    const api = executionStore(query)
    const session = randomUUID()
    const run = randomUUID()
    await assert.rejects(api.reserve(alice, device.id, run), /offline/)
    assert.ok(await api.connect(token, session))
    assert.equal(await api.connect(token, randomUUID()), false)
    for (const owner of [bob, other]) await assert.rejects(api.reserve(owner, device.id, run))
    await api.reserve(alice, device.id, run)
    await assert.rejects(api.reserve(alice, device.id, randomUUID()), /busy/)
    const command = { type: "open-url", value: "https://test.invalid/account" }
    await api.dispatch(run, "open", command, "wait-open")
    for (const wrong of otherTokens) assert.equal(await api.poll(wrong, session), null)
    const claim = (await api.poll(token, session)).command
    assert.deepEqual(claim.command, command)
    assert.equal((await api.poll(token, session)).command, undefined)
    const operation = randomUUID()
    const result = (credential, s, r, step, lease) => api.answer(credential, s, r, step, lease, operation, "Account")
    for (const wrong of otherTokens) assert.equal(await result(wrong, session, run, "open", claim.claim), undefined)
    assert.equal(await result(token, randomUUID(), run, "open", claim.claim), undefined)
    assert.equal(await result(token, session, randomUUID(), "open", claim.claim), undefined)
    assert.equal(await result(token, session, run, "extract", claim.claim), undefined)
    assert.equal(await result(token, session, run, "open", randomUUID()), undefined)
    assert.equal(await result(token, session, run, "open", claim.claim), "wait-open")
    assert.equal(await api.result(run, "open"), "Account")
    await api.dispatch(run, "extract", { type: "extract", value: "Read heading" }, "wait-extract")
    const second = (await api.poll(token, session)).command
    await query("UPDATE device_execution SET deadline=now()")
    assert.equal(await result(token, session, run, "extract", second.claim), undefined)
    await api.disconnect(token, session)
    assert.equal(await api.poll(token, session), null)
    const next = randomUUID()
    assert.ok(await api.connect(token, next))
    assert.equal((await api.poll(token, next)).command, undefined)
    await assert.rejects(api.dispatch(run, "later", command, "wait-later"))
    await api.reserve(alice, device.id, randomUUID())
    await query("UPDATE device_execution SET seen_at=now()-interval '11 seconds'")
    assert.equal(await api.poll(token, next), null)
    assert.equal((await api.targets(alice))[0].status, "offline")
  })
  await t.test("recover the accepted result after both token failure and a lost HTTP acknowledgement", async () => {
    const api = executionStore(query)
    const session = randomUUID(), run = randomUUID()
    const sibling = await store.pair(await store.issue(alice, "Shared Org", "Sibling PC"), true)
    const stop = new AbortController()
    const worker = new EventEmitter()
    let extracts = 0, completions = 0, taskOutput, submission
    const sent = []
    const completed = new Set()
    worker.kill = () => {}
    worker.send = ({ command }) => {
      if (command.type === "extract") extracts++
      worker.emit("message", { text: command.type === "extract" ? "Portal heading" : "Title" })
    }
    async function complete(id) {
      if (id === "extract-token") {
        completions++
        if (completions === 1) throw new Error("token service unavailable")
      }
      if (completed.has(id)) throw new Error("already completed")
      completed.add(id)
      // Simulate the waiting task waking and consuming the real stored result.
      if (id === "open-token") {
        await api.result(run, "open")
        await api.dispatch(run, "extract", { type: "extract", value: "Read heading" }, "extract-token")
      } else {
        taskOutput = await api.result(run, "extract")
        await api.release(run)
      }
      return { success: true }
    }
    const receive = (credential, data) => acceptResult(credential, data, api, complete, async id =>
      completed.has(id) ? { status: "COMPLETED", output: { received: true } } : { status: "WAITING" })
    await serveDevice({ origin: "https://test.invalid", signal: stop.signal, launch: () => worker,
      post: async (action, body) => {
        if (action === "connect") {
          assert.ok(await api.connect(token, session))
          await api.reserve(alice, device.id, run)
          await api.dispatch(run, "open", { type: "open-url", value: "https://test.invalid" }, "open-token")
        }
        if (action === "poll") return api.poll(token, session)
        if (action !== "result") return
        const data = { ...body, session }
        const response = await receive(token, data)
        if (data.step !== "extract") { assert.equal(response.status, 204); return }
        submission = data
        sent.push({ operation: data.operation, status: response.status })
        if (sent.length === 1) {
          assert.equal(await api.result(run, "extract"), "Portal heading")
          throw Object.assign(new Error("temporarily unavailable"), { status: response.status })
        }
        if (sent.length === 2) throw new TypeError("lost response")
        stop.abort()
      } })
    assert.equal(extracts, 1)
    assert.equal(taskOutput, "Portal heading")
    assert.deepEqual(sent.map(s => s.status), [503, 204, 204])
    assert.equal(new Set(sent.map(s => s.operation)).size, 1)
    for (const wrong of [...otherTokens, sibling.token])
      assert.equal((await receive(wrong, submission)).status, 409)
    for (const patch of [{text:"Different"}, {operation:randomUUID()}, {run:randomUUID()},
      {step:"open"}, {claim:randomUUID()}, {session:randomUUID()}])
      assert.equal((await receive(token, { ...submission, ...patch })).status, 409)
    assert.equal(completions, 3, "rejected retries must never wake the task")
    assert.equal((await receive(token, submission)).status, 204, "valid receipt still works after rejected retries")
    await api.reserve(alice, device.id, run)
    await api.dispatch(run, "short", { type: "extract", value: "h1" }, "short-token")
    await query("UPDATE device_execution SET deadline=now()+interval '2 seconds' WHERE run_id=$1", [run])
    const { command } = await api.poll(token, session)
    const short = { ...submission, step: "short", operation: randomUUID(), claim: command.claim }
    const originalDeadline = command.deadline
    const finish = async () => ({ success: true })
    const shortPost = () => acceptResult(token, short, api, finish, async () => ({ status: "WAITING" }))
    assert.equal((await shortPost()).status, 204)
    assert.equal((await shortPost()).status, 204)
    assert.equal((await query("SELECT deadline FROM device_execution WHERE run_id=$1", [run]))[0].deadline, originalDeadline)
    await query("SELECT pg_sleep_until($1::timestamptz)", [originalDeadline])
    assert.ok(await api.poll(token, session), "session remains authenticated and live")
    assert.equal((await shortPost()).status, 409)
    await api.disconnect(token, session)
  })
  await store.revoke(alice, device.id)
  assert.equal(await executionStore(query).authenticated(token), false)
  assert.equal(await store.heartbeat(token), false)
  assert.equal((await store.list(alice))[0].status, "revoked")
})
