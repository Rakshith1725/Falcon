// Drizzle Kit in this checkout uses Neon's WebSocket driver. The fixture
// forwards its wire protocol exclusively to the test-owned loopback cluster.
import { neonConfig } from "@neondatabase/serverless"

neonConfig.wsProxy = () => "127.0.0.1:" + process.env.FIXTURE_PROXY_PORT
neonConfig.useSecureWebSocket = false
neonConfig.pipelineConnect = false
