# Falcon

Falcon's workflow editor runs in Next.js. The Run action saves the graph and queues a Trigger.dev task. On the first browser step, the worker creates one Stagehand instance and reuses it for Open URL, Act, Observe, Extract, and Agent. Send Email uses Resend independently.

## Browser providers

| Worker setting | Browser and lifecycle | Model and recording |
| --- | --- | --- |
| `BROWSER_MODE=LOCAL` | A Trigger.dev development worker on your Windows PC attaches to the dedicated Chrome profile over loopback CDP. Cleanup detaches the worker and leaves Chrome open. | Stagehand uses `google/gemini-2.5-flash` with `GOOGLE_API_KEY`. Watch the Chrome window live. |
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
npx trigger.dev@4.5.11 dev --env-file .env.local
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
