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
import { outcomeLabel } from "../features/devices/outcome.ts"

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
  const workflow = randomUUID()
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
      assert.equal((await query("SELECT count(*) AS n FROM drizzle.__drizzle_migrations"))[0].n, "3")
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
    await assert.rejects(api.reserve(alice, device.id, run, workflow), /offline/)
    assert.ok(await api.connect(token, session))
    assert.equal(await api.connect(token, randomUUID()), false)
    for (const owner of [bob, other]) await assert.rejects(api.reserve(owner, device.id, run, workflow))
    await api.reserve(alice, device.id, run, workflow)
    await assert.rejects(api.reserve(alice, device.id, randomUUID(), workflow), /busy/)
    const command = { type: "open-url", value: "https://test.invalid/account" }
    await api.dispatch(run, "open", command, "wait-open")
    for (const wrong of otherTokens) assert.equal(await api.poll(wrong, session), null)
    const claim = (await api.poll(token, session)).command
    assert.deepEqual(claim.command, command)
    assert.equal((await api.poll(token, session)).command, undefined)
    const operation = claim.operation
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
    await query("UPDATE device_runs SET deadline=now() WHERE id=$1", [run])
    assert.equal(await result(token, session, run, "extract", second.claim), undefined)
    await api.disconnect(token, session)
    await api.review(alice, run)
    assert.equal(await api.poll(token, session), null)
    const next = randomUUID()
    assert.ok(await api.connect(token, next))
    assert.equal((await api.poll(token, next)).command, undefined)
    await assert.rejects(api.dispatch(run, "later", command, "wait-later"))
    await api.reserve(alice, device.id, randomUUID(), workflow)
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
          await api.reserve(alice, device.id, run, workflow)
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
    const shortRun = randomUUID()
    await api.reserve(alice, device.id, shortRun, workflow)
    await api.dispatch(shortRun, "short", { type: "open-url", value: "https://test.invalid" }, "short-token")
    await query("UPDATE device_runs SET deadline=now()+interval '2 seconds' WHERE id=$1", [shortRun])
    const { command } = await api.poll(token, session)
    const short = { ...submission, run: shortRun, step: "short", operation: command.operation, claim: command.claim }
    const originalDeadline = command.deadline
    const finish = async () => ({ success: true })
    const shortPost = () => acceptResult(token, short, api, finish, async () => ({ status: "WAITING" }))
    assert.equal((await shortPost()).status, 204)
    assert.equal((await shortPost()).status, 204)
    assert.equal((await query("SELECT deadline FROM device_runs WHERE id=$1", [shortRun]))[0].deadline, originalDeadline)
    await query("SELECT pg_sleep_until($1::timestamptz)", [originalDeadline])
    assert.ok(await api.poll(token, session), "session remains authenticated and live")
    assert.equal((await shortPost()).status, 409)
    await api.disconnect(token, session)
  })
  const api = executionStore(query)
  const open = { type: "open-url", value: "https://test.invalid/counter" }
  const read = { type: "extract", value: "h1" }
  const outcome = async run => (await api.outcomes(alice, workflow)).find(row => row.id === run)
  const reserve = run => api.reserve(alice, device.id, run, workflow)
  async function start() {
    const session = randomUUID(), run = randomUUID()
    assert.ok(await api.connect(token, session))
    await reserve(run)
    await api.dispatch(run, "open", open, "initial")
    const { command } = await api.poll(token, session)
    const reply = () => api.answer(token, session, run, "open", command.claim, command.operation, "Count 1")
    return { run, session, reply, command }
  }

  await t.test("concurrent reservations, duplicate delivery and worker replay increment a fixture counter once", async () => {
    const session = randomUUID(), ids = [randomUUID(), randomUUID()]
    const stop = new AbortController()
    const child = new EventEmitter()
    let counter = 0, posts = 0, run, delivery, operation
    child.kill = () => child.emit("exit")
    child.send = () => child.emit("message", { text: "Count " + ++counter })
    await serveDevice({ origin: "https://test.invalid", signal: stop.signal, launch: () => child,
      post: async (action, body) => {
        if (action === "connect") {
          assert.ok(await api.connect(token, session))
          const reservations = await Promise.allSettled(ids.map(reserve))
          assert.equal(reservations.filter(r => r.status === "fulfilled").length, 1)
          run = ids[reservations.findIndex(r => r.status === "fulfilled")]
          operation = await api.dispatch(run, "open", open, "original")
          delivery = await api.poll(token, session)
          assert.deepEqual(await api.dispatch(run, "open", open, "retry"), operation)
          assert.equal((await api.poll(token, session)).command, undefined)
        }
        if (action === "poll") return delivery
        if (action === "result") {
          posts++
          assert.equal(body.operation, operation.operation)
          if (posts === 1) throw new TypeError("lost before persistence")
          const response = await acceptResult(token, { ...body, session }, api,
            async id => ({ success: id === "original" }), async () => ({ status: "WAITING" }))
          assert.equal(response.status, 204)
          if (posts === 2) throw new TypeError("lost after persistence")
          if (posts === 4) stop.abort()
        }
        if (action === "stop") await api.disconnect(token, session, body.stopped)
      } })
    assert.equal(counter, 1)
    assert.equal(posts, 4)
    assert.equal(outcomeLabel(await outcome(run)), "Cancellation confirmed")
    await assert.rejects(api.dispatch(run, "extract", read, "late"))
  })

  await t.test("a retried worker reads durable completions after Chrome disconnects", async () => {
    const { session, run, reply, command } = await start()
    assert.equal(await reply(), "initial")
    await api.dispatch(run, "extract", read, "second")
    const extract = (await api.poll(token, session)).command
    assert.equal(await api.answer(token, session, run, "extract", extract.claim, extract.operation, "Fixture heading"), "second")
    await api.disconnect(token, session)
    const retry = executionStore(query)
    assert.deepEqual(await retry.dispatch(run, "open", open, "new"), { operation: command.operation, text: "Count 1" })
    assert.equal((await retry.dispatch(run, "extract", read, "other")).text, "Fixture heading")
    await assert.rejects(retry.dispatch(run, "open", { ...open, value: "changed" }, "wrong"))
    assert.equal((await outcome(run)).state, "completed")
  })

  await t.test("a missing result blocks another attempt until the owner reviews it", async () => {
    const { run, session, reply } = await start()
    await api.disconnect(token, session, false)
    assert.match(outcomeLabel(await outcome(run)), /Connection lost.*Outcome uncertain/)
    const next = randomUUID()
    assert.ok(await api.connect(token, next))
    assert.equal(await reply(), undefined)
    await assert.rejects(api.dispatch(run, "open", open, "retry"))
    await assert.rejects(reserve(randomUUID()), /review/)
    for (const owner of [bob, other]) {
      await assert.rejects(api.review(owner, run))
      assert.deepEqual(await api.outcomes(owner, workflow), [])
    }
    await api.review(alice, run)
    assert.equal((await api.poll(token, next)).command, undefined)
    await api.disconnect(token, next)
  })

  await t.test("dashboard Stop fences work before acknowledgement, including after reconnect", async () => {
    const { session, run, reply } = await start()
    for (const owner of [bob, other]) assert.equal(await api.cancel(owner, run), false)
    assert.equal(await api.cancel(alice, run), true)
    assert.equal(outcomeLabel(await outcome(run)), "Cancellation requested")
    assert.equal(await reply(), undefined)
    assert.equal((await api.poll(token, session)).cancel, true)
    await assert.rejects(api.dispatch(run, "extract", read, "next"))
    assert.equal(await api.disconnect(token, randomUUID(), true), undefined)
    await api.disconnect(token, session, true)
    assert.match(outcomeLabel(await outcome(run)), /Cancellation confirmed.*uncertain/)
    await api.review(alice, run)
    const next = randomUUID()
    assert.ok(await api.connect(token, next))
    await assert.rejects(api.dispatch(run, "open", open, "retry"))
    assert.equal((await api.poll(token, next)).command, undefined)
    await api.disconnect(token, next)
  })

  await t.test("a late acknowledgement cannot confirm a timed-out cancellation", async () => {
    const { run, session } = await start()
    await api.cancel(alice, run)
    await query("UPDATE device_runs SET deadline=now() WHERE id=$1", [run])
    await api.disconnect(token, session, true)
    assert.match(outcomeLabel(await outcome(run)), /Connection lost.*uncertain/)
    await api.review(alice, run)
  })

  await t.test("a silent connection loss with no Stop POST is reconciled before reconnect", async () => {
    const { run, session, reply } = await start()
    await query("UPDATE device_execution SET seen_at=now()-interval '11 seconds' WHERE device_id=$1", [device.id])
    assert.equal(await api.canRetry(run), false)
    assert.equal(await api.poll(token, session), null)
    assert.equal(await reply(), undefined)
    const next = randomUUID()
    assert.ok(await api.connect(token, next))
    assert.equal((await api.poll(token, next)).command, undefined)
    await assert.rejects(reserve(randomUUID()), /review/)
    assert.match(outcomeLabel(await outcome(run)), /Connection lost.*uncertain/)
    await api.review(alice, run)
    await api.disconnect(token, next)
  })

  await t.test("unacknowledged cancellation expires without a reconnect or deadline extension", async () => {
    const { session, run, reply } = await start()
    await api.cancel(alice, run)
    assert.equal(await api.canRetry(run), false)
    const [limit] = await query("SELECT deadline <= now()+interval '10 seconds' AS bounded FROM device_runs WHERE id=$1", [run])
    assert.equal(limit.bounded, "t")
    await query("UPDATE device_runs SET deadline=now() WHERE id=$1", [run])
    assert.equal(await api.cancel(alice, run), false)
    assert.match(outcomeLabel(await outcome(run)), /Connection lost.*uncertain/)
    assert.equal(await reply(), undefined)
    await api.review(alice, run)
    await api.disconnect(token, session)
  })

  for (const reason of ["expiry", "revocation"]) {
    await t.test("mid-run credential " + reason + " blocks commands and late results", async () => {
      const { run, session, reply } = await start()
      if (reason === "expiry") await query("UPDATE devices SET credential_expires_at=now() WHERE id=$1", [device.id])
      else await store.revoke(alice, device.id)
      assert.equal(await api.authenticated(token), false)
      assert.equal(await api.poll(token, session), null)
      assert.equal(await reply(), undefined)
      await assert.rejects(api.dispatch(run, "extract", read, "next"))
      assert.match(outcomeLabel(await outcome(run)), /Connection lost.*uncertain/)
      await api.review(alice, run)
      if (reason === "expiry") {
        await query("UPDATE devices SET credential_expires_at=NULL WHERE id=$1", [device.id])
        await api.disconnect(token, session)
      }
    })
  }
  assert.equal(await executionStore(query).authenticated(token), false)
  assert.equal(await store.heartbeat(token), false)
  assert.equal((await store.list(alice))[0].status, "revoked")
})
