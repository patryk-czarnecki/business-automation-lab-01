import app from "./app.js";
import { recoverOpenAttempts } from "./services/orderRecovery.js";
import { startRetryWorker } from "./workers/retryWorker.js";

const PORT = Number(process.env.PORT || 3000);

try {
  await recoverOpenAttempts();
  const server = app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${server.address().port}`);

    startRetryWorker();
    console.log("[RetryWorker] Started (interval: 10 seconds)");
  });
} catch {
  console.error("[OrderRecovery] Startup scan failed");
  process.exitCode = 1;
}
