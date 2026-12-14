# Business Automation Lab #1

This learning project accepts orders over HTTP, stores them in PostgreSQL and sends them to a simulated partner. Express handles HTTP, Zod validates input and Prisma manages database access. The order API uses a shared API key. Run the lab locally with fictional data.

## Interactive client demo

The Polish-language demo walks through a successful order, a duplicate, a temporary failure with automatic retry, and a permanent failure. It uses the Lab API and a separate demonstration database. [Run and stop the demo](demo/README.md)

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

For the demo, use a dedicated Compose project such as `lab-demo` and make sure port 55432 is free before starting its PostgreSQL service. In the **same terminal** that will run Prisma and the API, set `DATABASE_URL` explicitly. The shell value takes precedence over `.env`, so your existing file can stay as it is.

Linux or macOS:

```sh
export COMPOSE_PROJECT_NAME=lab-demo
export DATABASE_URL='postgresql://lab:lab@127.0.0.1:55432/business_lab'
npm run db:up
npm run db:status
```

Windows PowerShell:

```powershell
$env:COMPOSE_PROJECT_NAME = 'lab-demo'
$env:DATABASE_URL = 'postgresql://lab:lab@127.0.0.1:55432/business_lab'
npm.cmd run db:up
npm.cmd run db:status
```

Before migrating, check the `Datasource` line from `db:status`. It must show database `business_lab`, schema `public`, at `127.0.0.1:55432`. On a fresh database, Prisma can exit with code 1 and report unapplied migrations. Proceed only after confirming the target and that any reported migrations are simply pending. Stop if the target differs, the connection fails, or the migration histories disagree.

Before starting the API, use the private `ORDER_API_KEY` already in your local `.env` or set one in the same shell. Continue in that terminal:

```sh
npm run prisma:generate
npm run db:migrate
npm run db:status
npm start
```

```powershell
npm.cmd run prisma:generate
npm.cmd run db:migrate
npm.cmd run db:status
npm.cmd start
```

Compose waits for PostgreSQL to become healthy. Prisma deploys the [committed migrations](prisma/migrations). The API runs in the foreground. Ctrl+C stops it. Use `npm run db:down` to stop PostgreSQL and retain the data volume. For schema development, `npm run db:dev -- --name change_name` creates a migration. If you set SHADOW_DATABASE_URL for that command, use a separate disposable database because Prisma may reset it.

## Try an order

Restart the API after changing `ORDER_API_KEY`. Every request under `/api/orders` must send the same value in the `X-API-Key` header. Missing and incorrect keys return HTTP 401. An unset or blank `ORDER_API_KEY` locks order routes. `GET /health` is public.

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

## Demo a temporary failure and automatic retry

Run this demo on the dedicated local database from the setup above, using fictional data. Use the same Compose project name when you stop PostgreSQL with `npm run db:down`.

Keep the API running in one terminal and load the same `ORDER_API_KEY` into a second shell. Generate a unique external ID ending in `-RETRY` and submit the same body twice:

```sh
demo_ref="DEMO-$(node -p 'require("node:crypto").randomUUID()')-RETRY"
demo_body=$(printf '{"externalId":"%s","customerName":"Example Company","customerEmail":"demo@example.test","amount":12.34,"currency":"PLN"}' "$demo_ref")

for submission in 1 2; do
  curl -sS -i http://localhost:3000/api/orders \
    -H "X-API-Key: ${ORDER_API_KEY}" -H 'Content-Type: application/json' \
    --data "$demo_body"
  printf '\n'
done
```

The first POST returns **201** with `order.status: "RECEIVED"` and `order.amountCents: 1234`. The second returns **200** with the same `order.id`.

Replace `PASTE_ORDER_ID_HERE` with that numeric ID, then start processing once:

```sh
demo_order_id='PASTE_ORDER_ID_HERE'
curl -sS -i -X POST "http://localhost:3000/api/orders/${demo_order_id}/process" \
  -H "X-API-Key: ${ORDER_API_KEY}"
```

Expect **502** with `order.status: "FAILED"` and a populated `order.nextRetryAt`. The simulator's temporary failure schedules a retry after 30 seconds. The worker polls every 10 seconds. Around 40 seconds after the failure, check the order:

```sh
curl -sS -i "http://localhost:3000/api/orders/${demo_order_id}" \
  -H "X-API-Key: ${ORDER_API_KEY}"
```

Expect **200** with `order.status: "COMPLETED"` and `order.nextRetryAt: null`. If it is still pending, repeat the GET. Keep the same server process running throughout the demo so the simulator remembers the first failure. To run the demo again, regenerate `demo_ref` by starting from the first block. Existing demo orders can stay in the local database.

### Windows PowerShell 5.1

In a second PowerShell window, set `$env:ORDER_API_KEY` to the same value as the running API. Paste the following block. The two creation requests print their HTTP status and order ID. The processing request uses .NET's HTTP client so the expected 502 response and its JSON remain available in PowerShell 5.1.

```powershell
$ordersUrl = 'http://localhost:3000/api/orders'
$headers = @{ 'X-API-Key' = $env:ORDER_API_KEY }
$body = @{
    externalId = 'DEMO-' + [guid]::NewGuid().ToString() + '-RETRY'
    customerName = 'Example Company'
    customerEmail = 'demo@example.test'
    amount = 12.34
    currency = 'PLN'
} | ConvertTo-Json

$first = Invoke-WebRequest -UseBasicParsing -Uri $ordersUrl -Method Post -Headers $headers -ContentType 'application/json' -Body $body -ErrorAction Stop
$second = Invoke-WebRequest -UseBasicParsing -Uri $ordersUrl -Method Post -Headers $headers -ContentType 'application/json' -Body $body -ErrorAction Stop
$firstOrder = ($first.Content | ConvertFrom-Json).order
$secondOrder = ($second.Content | ConvertFrom-Json).order
"HTTP $([int]$first.StatusCode), order $($firstOrder.id), $($firstOrder.status)"
"HTTP $([int]$second.StatusCode), order $($secondOrder.id), $($secondOrder.status)"

$orderUrl = "$ordersUrl/$($firstOrder.id)"
Add-Type -AssemblyName System.Net.Http
$client = [System.Net.Http.HttpClient]::new()
try {
    $client.DefaultRequestHeaders.Add('X-API-Key', $env:ORDER_API_KEY)
    $response = $client.PostAsync("$orderUrl/process", $null).GetAwaiter().GetResult()
    $responseBody = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    "HTTP $([int]$response.StatusCode)"
    $responseBody
    if ([int]$response.StatusCode -ne 502) {
        throw 'Expected the simulator to return HTTP 502 on its first attempt.'
    }
} finally {
    $client.Dispose()
}
```

Expect 201 and 200 with the same ID, then 502 with `FAILED` and `nextRetryAt`. Keep the API running. After about 40 seconds, check for `COMPLETED` with `nextRetryAt: null`. Repeat the GET if the retry is still pending.

```powershell
Invoke-RestMethod -UseBasicParsing -Uri $orderUrl -Headers $headers
```

Run the first block again to generate a new external ID for another demo.

The restart integration test covers recovery separately. It stages an interrupted attempt with a stored partner acceptance, starts a new server process, and verifies that the same attempt completes with zero sends. [Restart test](tests/integration/orders.test.js#L745)

## List orders by page

`GET /api/orders` returns up to 20 orders by default. Use `limit` to request an integer from 1 to 100. Orders are sorted by creation time, newest first. Orders with the same creation time are sorted by descending ID.

```sh
curl --fail 'http://localhost:3000/api/orders?limit=2' \
  -H "X-API-Key: ${ORDER_API_KEY}"
```

The response contains `orders` and `nextCursor`. If `nextCursor` is a string, pass it unchanged as `cursor` on the next request, for example `GET /api/orders?limit=2&cursor=<nextCursor>`. A null cursor means the list has ended, including when there are no orders. The cursor identifies a position in the sort order. Invalid, repeated or unsupported query parameters return JSON with HTTP 400. [REST Client examples](requests/orders.http)

## Order validation and API errors

Order IDs in the URL must use decimal digits and represent a value from 1 through 2147483647. Leading zeros are accepted. Invalid IDs return HTTP 400 before looking up an order. A valid ID with no matching order returns HTTP 404.

| Field | Maximum length |
| --- | ---: |
| `externalId` | 100 characters after trimming |
| `customerName` | 200 characters after trimming |
| `customerEmail` | 254 characters, with email format validation |

External IDs and customer names support Unicode text and reject the NUL character.

Order routes accept JSON request bodies up to 100 KiB. API errors are JSON objects with a `message`. Order validation errors include an `errors` map for field errors and a `formErrors` list when the entire body is invalid, such as a JSON array sent where an object is required. Malformed JSON returns 400, an oversized body returns 413, and an unknown route returns 404. Unexpected errors return 500 with a generic message. Responses omit stack traces and internal database details.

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

### Recovering an interrupted attempt

Use one running instance of the lab. Startup recovery runs once, before the HTTP listener and the retry worker start. Stop the old instance before starting another. The lab has no coordination between running instances.

The claim transaction saves PROCESSING with a STARTED attempt in PREPARED. The sender must commit an atomic change from PREPARED to DISPATCHING before calling the simulator. The same transition is used during normal processing and startup recovery.

| Persisted stage on startup | Recovery action |
| --- | --- |
| PREPARED | Resume the same attempt. Only the caller that changes its stage to DISPATCHING sends the order. |
| DISPATCHING or a legacy attempt with no stage | Look up the key in the partner register and verify the payload hash. A match completes the same attempt and the order in one transaction without sending again. |
| Missing, mismatched, or unreadable confirmation | Leave the attempt open in STARTED and the order in PROCESSING. Log the order ID, attempt ID, and reason for investigation. |

Attempt age never authorizes a send. Recovery uses the existing attempt and preserves the three-attempt budget and retry delays. A known retryable integration error during a resumed send follows the existing retry policy. An unexpected database error leaves the attempt open. The migration leaves the stage of older attempts empty, and older orders without a register entry can require manual investigation.

## Tests and CI

Start the local database with `npm run db:up`, then run:

```sh
npm test
# Or run either suite separately
npm run test:unit
npm run test:integration
```

The [unit tests](tests/unit/domain.test.js) check order validation and retry delays. The [integration tests](tests/integration/orders.test.js) exercise HTTP and read persisted orders and attempts from PostgreSQL. They cover exact cents, rejected writes, concurrent duplicates and claims, rollback on a failed attempt insert, manual and scheduled retries, and an unfinished claim. They also verify partner acceptance across processes, concurrent submissions, conflicting payloads, and rollback of local completion. Startup tests cover prepared, confirmed, legacy, and uncertain attempts. A concurrency test checks that parallel recovery sends a prepared attempt once.

The [runner](scripts/test-integration.js) uses a fresh `lab_test_<uuid>` database, generates the client, deploys migrations and removes the database in a finally block. It ignores the application's DATABASE_URL when choosing its target. The test account needs CREATEDB. To use another local PostgreSQL instance, set TEST_DATABASE_URL in the shell. The runner accepts loopback addresses without URL parameters. A forced process kill can leave its test database behind.

[GitHub Actions](.github/workflows/ci.yml) runs npm ci and npm test on pushes and pull requests with the Node version from .nvmrc and PostgreSQL 17. Test failures fail the job. The dependency audit is advisory. To inspect both dependency scopes locally, run `npm audit --omit=dev` and `npm audit`. The lockfile keeps the tested versions. A scoped override selects a patched Effect 3.x for @prisma/config because Prisma 7.10.1 pins an affected version. Recheck the override when upgrading Prisma.
