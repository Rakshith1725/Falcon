# Falcon

Falcon's workflow editor runs in Next.js. The Run action saves the graph and queues a Trigger.dev task. On the first browser step, the worker creates one Stagehand instance and reuses it for Open URL, Act, Observe, Extract, and Agent. Send Email uses Resend independently.

## Browser providers

| Worker setting | Browser and lifecycle | Model and recording |
| --- | --- | --- |
| `BROWSER_MODE=LOCAL` | A Trigger.dev development worker on your Windows PC attaches to the dedicated Chrome profile over loopback CDP. Cleanup detaches the worker and leaves Chrome open. | Stagehand uses `google/gemini-3.5-flash-lite` with `GOOGLE_API_KEY`. Watch the Chrome window live. |
| `BROWSER_MODE=BROWSERBASE` (default) | The worker creates and releases a Browserbase cloud session. This works with deployed Trigger.dev workers. | Existing model configuration and Browserbase session replay. Set `BROWSERBASE_API_KEY`. |

## Use your existing Windows checkout

From PowerShell, open `C:\Study\project\Falcon`. Keep your existing app credentials in the gitignored `.env.local`. Add or update these worker settings:

```dotenv
BROWSER_MODE=LOCAL
CHROME_CDP_URL=http://127.0.0.1:9222
GOOGLE_API_KEY=your-Gemini-API-key
FALCON_LOCAL_ORG_ID=org_your_personal_development_organization
```

Use the Clerk organization ID for your own development workspace. Anyone allowed to edit and run workflows in that organization can direct this profile. Use an organization you control and a dedicated Trigger.dev dev environment. The app's `TRIGGER_SECRET_KEY` must be the development key for the project selected by `trigger.config.ts`. Existing Clerk, database and Liveblocks configuration still applies. Browserbase credentials are optional in local mode. Set `RESEND_API_KEY` if you use Send Email.

### Start Chrome

Run these commands in PowerShell:

```powershell
$chrome = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe"
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (!$chrome) { throw "Set the path to your installed chrome.exe." }
& $chrome '--remote-debugging-address=127.0.0.1' '--remote-debugging-port=9222' "--user-data-dir=$env:LOCALAPPDATA\FalconChrome"
```

Leave that Chrome window open. In it, sign in once to your test website. The Falcon profile has its own logins, separate from your everyday Chrome profile. Keep a single tab open for predictable navigation. Existing nodes that use the first page operate on that tab. If the profile was already running without debugging, close its windows and relaunch it with the flags above.

Check the browser version from a second PowerShell window. This prints only the version:

```powershell
(Invoke-RestMethod 'http://127.0.0.1:9222/json/version').Browser
```

Keep the debugger on loopback and avoid port forwarding, tunnels, or reverse proxies. The worker resolves Chrome's current WebSocket address privately at the start of each browser run. Leave Stagehand flow/file tracing disabled for this profile.

### Run the app and worker

Open two PowerShell terminals in the existing checkout:

```powershell
# Terminal 1
Set-Location C:\Study\project\Falcon
npm run dev
```

```powershell
# Terminal 2, on the same Windows machine as Chrome
Set-Location C:\Study\project\Falcon
npx trigger.dev dev --env-file .env.local
```

Sign in to Trigger.dev when prompted and wait for the worker to report ready. Use a single dev worker for this profile. Local workflow runs are queued one at a time. Restart the worker after changing provider settings. A deployed worker's loopback address belongs to its own host.

### Verify a signed-in workflow

1. In the dedicated Chrome window, open a test account's dashboard and confirm a harmless signed-in marker, such as a welcome heading.
2. In Falcon's configured organization create **Start → Open URL → Observe → Act → Extract**. Set Open URL to the dashboard. Ask Observe to find a harmless control, Act to open it, and Extract to read a heading. Avoid destructive actions or private account data in this check.
3. Click **Run**. Watch Chrome and compare the extracted heading with the page. The workflow console receives step outputs. Model-assisted nodes send relevant page content to Gemini.
4. After completion, confirm the Chrome window stays open. Run the workflow again and verify the dashboard opens without a new login. Sites control the lifetime of their login sessions.
5. For cloud verification, set `BROWSER_MODE=BROWSERBASE` and the cloud key in the worker environment. Restart or redeploy that worker and run **Start → Open URL** with a public test page. A completed browser run should have a Browserbase session replay.

### Automated checks

Run `npm run typecheck`. On Node 22.13+ or Node 24, run the tests from PowerShell:

```powershell
$env:FALCON_TEST_CHROME = $chrome
node --experimental-strip-types --test tests/workflow-browser.test.mjs
```

The Chrome test launches a disposable profile on a random loopback port, signs in to a local fixture, navigates and clicks, and reconnects to confirm the browser and login survive cleanup. Only the test's own Chrome is terminated afterward.

For live Gemini Observe, Act and Extract, set `FALCON_TEST_LIVE_MODEL=1` and run the test with your real key loaded. For a billable cloud smoke test also set `FALCON_TEST_LIVE_CLOUD=1` and supply your Browserbase credentials:

```powershell
node --env-file=.env.local --experimental-strip-types --test tests/workflow-browser.test.mjs
```

## Windows companion pairing

In Falcon, select your organization, open **Devices**, name the device, and create a pairing code. Run this from the checkout in Windows PowerShell, supplying the HTTPS origin where you signed in:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\companion\falcon.ps1 -Origin https://YOUR-FALCON-HOST
```

Enter the code at the hidden prompt and confirm the displayed organization and device. Restart the same command to reconnect using Windows Credential Locker. Each code expires after five minutes or one redemption. Creating a new code replaces your previous code for that organization. Six attempts exhaust a code, including the preview and confirmation.

The companion sends a heartbeat every 15 seconds. After 45 seconds without one, the device appears offline on the next dashboard refresh. **Unpair** revokes access immediately. The companion removes its saved credential when Falcon rejects its next heartbeat. Pairing requires no model key or Chrome process.

### Set up the device tables

For an existing Falcon development database with `workflows` and no device tables, use the standalone migration below. Open `psql` from the repository root, connected to the same dedicated development database and schema the app uses. Check the target and existing tables first:

```sql
SELECT current_database(), current_schema(), to_regclass('workflows'),
       to_regclass('devices'), to_regclass('device_pairings'), to_regclass('device_pairing_limits');
```

If only `workflows` exists, run this in that session and refresh **Devices** after the transaction commits:

```text
\i lib/db/migrations/0001_device_pairing.sql
```

A fresh database initialized from a full schema migration may already contain all three device tables. Skip the standalone migration in that case. If only some device tables exist, inspect the schema before applying any migration.

To verify the store locally, use Node 24 with PostgreSQL tools (`initdb`, `pg_ctl`, `psql`) on PATH and run `node --test tests/device-pairing.test.mjs`. The suite creates and removes a disposable loopback cluster.

## Run an editor workflow on a paired device

The dashboard and Trigger worker must run the same revision and use the same Falcon database and Trigger environment. Device selection requires a worker with outbound database access.

Finish existing runs and stop old companions before updating the dashboard, worker and companion together. Run `npm run db:migrate` for a fresh database or a database managed by Drizzle with its baseline recorded. For a dedicated development database created outside the journal, review the following commands. Use your usual libpq settings. The first script skips an existing execution table. Run the second command once when `device_runs` and `devices.credential_expires_at` are absent. These commands leave Drizzle's journal untouched.

```bash
psql -X -v ON_ERROR_STOP=1 -f lib/db/migrations/standalone/device_execution.sql
psql -X -v ON_ERROR_STOP=1 -1 -f lib/db/migrations/0002_device_runs.sql
```

1. On the Windows machine, close any existing **FalconChrome** window, then launch the dedicated profile from Git Bash using the following commands. Adjust the executable path for your Chrome installation. Sign in to a harmless test portal with a visible heading. The companion requires Node 24 and reads the first `h1` directly from the approved document. A missing or empty heading fails the step. Model keys are unnecessary.

   ```bash
   unset CHROME_CDP_URL
   chrome='/c/Program Files/Google/Chrome/Application/chrome.exe'
   profile="$(cygpath -aw "$LOCALAPPDATA/FalconChrome")"
   "$chrome" --enable-automation --remote-debugging-address=127.0.0.1 \
     --remote-debugging-port=0 "--user-data-dir=$profile" &
   ```

   Chrome writes its chosen port and browser WebSocket path to the profile's `DevToolsActivePort` file. The companion matches both against loopback discovery, asks that browser for its command line, checks its profile directory and debugging address, and hands the same browser WebSocket URL to Stagehand. A failed check stops the step before a tab opens.
2. Open an interactive Windows terminal and run the following, substituting the dashboard and the exact test portal origin. Type **ALLOW** locally. The terminal displays **S** and **Ctrl+C** as Stop controls before it starts polling. Run the companion without `-TestOrigin` for presence-only mode.

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\companion\falcon.ps1 -Origin https://YOUR-FALCON-HOST -TestOrigin https://YOUR-TEST-PORTAL
   ```

3. In the hosted editor, connect **Start → Open URL → Extract**. Set Open URL to the signed-in page on the approved origin and Extract to **Return the signed-in h1 heading verbatim**. Select the named online device and click **Run**. For cloud execution, select **Browserbase cloud**. The **Local development worker** option requires the existing development-only LOCAL configuration.
4. Watch a separate workflow tab open on the Windows machine. Under the run console select the Extract step. The inspector's `extraction` value should match the visible signed-in heading. The workflow tab closes on normal completion and the Falcon profile stays open.
5. Start another run and press **S** in the Windows terminal during Open URL. Confirm Extract produces no result, Chrome stays open, and the device becomes unavailable for execution. Restart and approve the companion again. Only a newly submitted run should execute.

### Disconnects and cancellation

The companion arms for up to 30 minutes and polls about every 750 ms with a ten-second lease. Initial reservations expire after 45 seconds. A command has a 90-second deadline. Trigger can make two worker attempts. Both use the original operation, wait token and persisted result. The companion keeps recent replies in memory and retries a result POST up to three attempts total within 6.5 seconds. Duplicate replies must match the authenticated session, claim, operation and result before the original deadline. The database retains the step outputs in `device_runs.receipts` for worker recovery. New device credentials expire after 90 days. Quarterly re-pairing limits the lifetime of a forgotten credential without requiring a long-lived refresh secret. Heartbeats never renew it. A 401 removes it from Credential Locker. Pair again with a new single-use code. Existing null-expiry credentials remain valid until revoked. The presence-only service continues heartbeats until stopped or unauthorized and cannot poll for commands.

Dashboard **Stop** blocks new commands immediately in the run record. The companion stops its automation subprocess, leaves Chrome open and acknowledges the stop. Local **S** does the same from the terminal. The dashboard shows **Cancellation requested**, then **Local stop confirmed** only after the backend accepts the matching run, operation, claim and session. Trigger.dev cancellation has a separate status. A cancellation request cannot undo an action already in progress. If the device misses the ten-second acknowledgement window or loses its lease, the owner sees **Connection lost**. Polling, reconnecting, opening the dashboard or attempting another device run reconciles expired records. There is no background sweeper.

Use matching versions of the companion and backend. The backend requires protocol 2 before delivering commands. A one-time database grant immediately precedes each browser command. The automation child holds a Windows named pipe scoped to the dedicated profile until it detaches. Repeated deliveries share the original three POST attempts and deadline. A saved receipt may precede Trigger.dev completion. The owner can still see the saved extraction if the workflow later fails. Review ambiguous navigation before another run. These protections cannot guarantee exactly-once browser actions.

Cloud and legacy worker runs have no durable action receipts. They get one attempt to avoid automatically repeating a click, email or Agent action. Check the last action before a manual rerun. Open URL rejects HTTP errors when Stagehand supplies a response. Same-document navigation can return no HTTP status. A page with a successful HTTP status can still contain application-level errors.

Dashboard execution reads abort after four seconds, the normal refresh interval. The last valid snapshot remains available while the client retries. Cancellation refreshes use a one-second interval. Failure telemetry uses fixed error categories only. Tracing, session replay, local variables and general Sentry logs are disabled.

Chrome and PostgreSQL cannot commit an action together. When a claim has no reliable result, **Outcome uncertain** blocks another attempt. Check the site for the effect of the last action before selecting **Review outcome**. Review only unlocks a new run. Reconnecting never resumes an interrupted action.

### Local checks

Run `node --test tests/device-pairing.test.mjs tests/workflow-task.test.mjs tests/workflow-browser.test.mjs tests/diagnostics.test.mjs` on Node 24 for the disposable PostgreSQL, worker and companion tests. Run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests/execution-credential.test.ps1` for the mocked vault and HTTP checks. With `FALCON_TEST_CHROME` set to the Chrome executable, the browser suite also exercises a disposable Chrome profile and signed-in heading using a simulated coordinator. The two-machine acceptance check is steps 1–5 above, with the dashboard and worker hosted and Chrome on a separate Windows machine.
