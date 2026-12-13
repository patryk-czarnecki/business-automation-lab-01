# Business Automation Lab #1

This learning project accepts orders over HTTP, stores them in PostgreSQL and sends them to a simulated partner. Express handles HTTP, Zod validates input and Prisma manages database access. The order API uses a shared API key. Run the lab locally with fictional data.

## Start the lab

Use Node.js 24.22.1 (see [.nvmrc](.nvmrc)) or a later 24.x patch, npm 11 and Docker with Compose v2. Installation needs access to npm, the Prisma engine download and the Docker registry. The API uses port 3000 and the database uses 127.0.0.1:55432.

```sh
git clone https://github.com/patryk-czarnecki/business-automation-lab-01.git
cd business-automation-lab-01
```

On Linux or macOS with nvm, run `nvm install` and `nvm use`. On Windows, install the version in .nvmrc, open a new PowerShell window and start Docker Desktop with Linux containers. Check `node --version` and `npm --version`. In PowerShell, use `npm.cmd` if script policy blocks npm.ps1.

Install dependencies with `npm ci`. Copy the local settings if .env does not already exist:

```sh
# Linux or macOS
test -e .env || cp .env.example .env
```

```powershell
# PowerShell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Check .env and any DATABASE_URL already set in your shell. Shell variables take precedence. The [example](.env.example) targets the disposable business_lab database on 127.0.0.1:55432. Confirm this target before applying migrations.

```sh
npm run db:up
npm run prisma:generate
npm run db:migrate
npm run db:status
npm start
```

Compose waits for PostgreSQL to become healthy. Prisma deploys the [committed migrations](prisma/migrations). The API runs in the foreground. Ctrl+C stops it. Use `npm run db:down` to stop PostgreSQL and retain the data volume. For schema development, `npm run db:dev -- --name change_name` creates a migration. If you set SHADOW_DATABASE_URL for that command, use a separate disposable database because Prisma may reset it.

## Try an order

Set `ORDER_API_KEY` to a private random value in the local `.env` file or in the shell that starts the API. Restart the API after changing the value. Every request under `/api/orders` must send the same value in the `X-API-Key` header. Missing and incorrect keys return HTTP 401. An unset or blank `ORDER_API_KEY` locks order routes. `GET /health` is public.

In a second shell, load the same key into the `ORDER_API_KEY` environment variable. The [REST Client examples](requests/orders.http) read that variable from the editor process. From the shell, run the following:

```sh
curl --fail http://localhost:3000/health
curl --fail -X POST http://localhost:3000/api/orders \
  -H "X-API-Key: ${ORDER_API_KEY}" \
  -H 'Content-Type: application/json' \
  -d '{"externalId":"DEMO-001","customerName":"Example Company","customerEmail":"demo@example.test","amount":12.34,"currency":"PLN"}'
```

In PowerShell the same request can be sent with:

```powershell
$headers = @{ 'X-API-Key' = $env:ORDER_API_KEY }
$body = @{ externalId = 'DEMO-001'; customerName = 'Example Company'; customerEmail = 'demo@example.test'; amount = 12.34; currency = 'PLN' } | ConvertTo-Json
$order = (Invoke-RestMethod -Method Post -Uri 'http://localhost:3000/api/orders' -Headers $headers -ContentType 'application/json' -Body $body).order
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/api/orders/$($order.id)/process" -Headers $headers
```

Creation returns 201 and a RECEIVED order. Submit the same externalId and data again for 200 and the original order. A different payload with that ID returns 409. To start processing from any client, POST to `/api/orders/<id>/process` using the returned numeric ID. Use `GET /api/orders/<id>` to read the result. The health endpoint checks HTTP availability only.

## Amounts

Send a JSON number from 0.01 through 21474836.47, in whole cents. For example, 0.29 is stored as 29 and the maximum is stored as 2147483647, the largest signed PostgreSQL INTEGER. Trailing zeros and equivalent exponent notation are accepted. The API checks the original numeric token because JavaScript can discard fractional digits while reading JSON. Once validated, the amount is converted to integer cents for storage and duplicate comparison.

Amounts such as 0.001, 1.005 and 21474836.48 return HTTP 400 with `message: "Invalid order data"` and an `errors.amount` list. Validation runs before any insert. This rule applies to incoming orders. Existing rows contain cents only, so the original precision of older requests cannot be reconstructed.

## Processing and retries

| Caller | When an order can be processed |
| --- | --- |
| Manual processing endpoint | A RECEIVED order can start immediately. A FAILED order must satisfy the retry policy below. |
| Retry worker | Checks FAILED orders with a due retry time every 10 seconds, up to 10 orders per cycle. The same retry policy applies. |

A FAILED order can be retried only when nextRetryAt is set and due and fewer than three attempts have been recorded. The three attempts include the initial attempt and any manual or worker retries. A retryable failure schedules a retry after 30 seconds for the first attempt and 120 seconds for the second. A permanent failure or a failed third attempt leaves nextRetryAt empty. A successful attempt clears it.

The claim transaction locks the order row, checks eligibility, and records the new attempt together with PROCESSING. If the worker and a manual request compete for the same retry, only one can claim it. If an existing order is ineligible, the manual endpoint returns HTTP 409 without changing the order or creating an attempt.

[Processing service](src/services/orderService.js) · [Retry policy](src/services/retryPolicy.js) · [Worker](src/workers/retryWorker.js)

### Partner acceptance

The simulated partner records accepted submissions in PostgreSQL under `order:<id>`. Every attempt for the same order uses that key. The record contains the partner reference and a hash of the external ID, customer name and email, amount in cents, and currency. Local status and timestamps are excluded.

The simulator commits acceptance before returning success. A unique constraint allows only one record per key. A repeat with the same data returns the stored reference, including after a restart. A repeat with different data raises a non-retryable conflict. The internal `getPartnerConfirmation(key)` lookup returns the stored confirmation or `null`. It does not expose a new HTTP endpoint.

On a new submission, IDs ending in `-FAIL` still produce a permanent failure. IDs ending in `-RETRY` still simulate a temporary failure on the first attempt in a given process. That failure marker lives in memory. An acceptance already stored in PostgreSQL takes precedence after restart. [Partner simulator](src/services/integrationService.js)

### If the process stops mid-attempt

The first transaction records PROCESSING and a STARTED attempt together. The simulator call happens after that commit. A second transaction records the outcome. A stop between commits can therefore leave the order in PROCESSING, whether the partner received the request or not. The worker skips it and the manual endpoint returns 409. Restarting the process does not resolve it.

Only a known integration error records a failed attempt. An unexpected database error during submission leaves the order in PROCESSING and its attempt in STARTED, with no scheduled retry. An unfinished local attempt can have a committed entry in the simulator's acceptance register. The lookup can verify that entry. Recovery of PROCESSING orders is a separate step. Existing completed orders from before the migration have no backfilled partner confirmation.

## Tests and CI

Start the local database with `npm run db:up`, then run:

```sh
npm test
# Or run either suite separately
npm run test:unit
npm run test:integration
```

The [unit tests](tests/unit/domain.test.js) check order validation and retry delays. The [integration tests](tests/integration/orders.test.js) exercise HTTP and read persisted orders and attempts from PostgreSQL. They cover exact cents, rejected writes, concurrent duplicates and claims, rollback on a failed attempt insert, manual and scheduled retries, and an unfinished claim. They also verify partner acceptance across processes, concurrent submissions, conflicting payloads, and rollback of local completion.

The [runner](scripts/test-integration.js) uses a fresh `lab_test_<uuid>` database, generates the client, deploys migrations and removes the database in a finally block. It ignores the application's DATABASE_URL when choosing its target. The test account needs CREATEDB. To use another local PostgreSQL instance, set TEST_DATABASE_URL in the shell. The runner accepts loopback addresses without URL parameters. A forced process kill can leave its test database behind.

[GitHub Actions](.github/workflows/ci.yml) runs npm ci and npm test on pushes and pull requests with the Node version from .nvmrc and PostgreSQL 17. Test failures fail the job. The dependency audit is advisory. To inspect both dependency scopes locally, run `npm audit --omit=dev` and `npm audit`. The lockfile keeps the tested versions. A scoped override selects a patched Effect 3.x for @prisma/config because Prisma 7.10.1 pins an affected version. Recheck the override when upgrading Prisma.
