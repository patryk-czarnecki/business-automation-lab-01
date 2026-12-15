# Interactive order demo

The demo shows an online shop, an automation centre and a simulated warehouse. Each scenario sends requests to the Lab #1 API. The attempt history and warehouse confirmation come from PostgreSQL. All orders use sample data.

## Run locally with Docker Compose

You need Docker Engine with Compose v2, a free port 4173 and access to the registries used during the image build. Run the commands from the repository directory.

1. Copy `.env.demo.example` to `.env.demo` if the file does not already exist. Set `DEMO_DB_PASSWORD` and `ORDER_API_KEY` to two different random hexadecimal values. On Linux or macOS, you can generate each value with `openssl rand -hex 32`. Keep the file local.
2. Build the image and start the services.

   ```sh
   docker compose --env-file .env.demo -f compose.demo.yaml build migrate
   docker compose --env-file .env.demo -f compose.demo.yaml up -d --wait
   docker compose --env-file .env.demo -f compose.demo.yaml ps
   ```

3. Open `http://127.0.0.1:4173`.

This Docker Compose stack is the only supported way to run the demo. The `business-lab-demo` project uses a dedicated `demo_data` volume and a `business_lab_demo` database. Migrations run before the demo starts. The gateway, API and worker share one PostgreSQL connection configuration and run in the same process. The gateway calls the internal API over HTTP on a loopback port selected at startup. The interface port is the only port published on the host. The `DEMO_API_URL` and `DEMO_DATABASE_URL` settings from the previous instructions are no longer supported.

The gateway accepts requests with a `Host` header of `localhost`, `127.0.0.1` or `[::1]`, optionally followed by a port. Use one of these addresses in the browser when presenting through an SSH tunnel as well.

### Start a new presentation and stop the demo

Click **Nowa prezentacja** (New presentation) to start with a new identifier. Orders from previous presentations stay in the database. Each scenario has one order per presentation. Resubmitting uses the same identifier. The duplicate scenario submits the same purchase twice and shows the actual confirmation that it was deduplicated.

| Scenario | Expected behaviour |
| --- | --- |
| Successful order | One successful attempt and one warehouse confirmation. |
| Duplicate | Two shop requests return the same order. The warehouse accepts it once. |
| Temporary failure | The first attempt reports an error. The worker retries when the scheduled time arrives, usually after about 30–40 seconds. Keep the application running during the presentation. |
| Permanent failure | The order remains rejected and is shown as requiring attention. The next retry time is empty. |

Stop the services and keep the data in the volume.

```sh
docker compose --env-file .env.demo -f compose.demo.yaml down
```

### Private Ubuntu server

Use the same commands on a server with Docker Engine. Run a single instance of the backend and worker. The port remains accessible only on the server's `127.0.0.1` address. Open an SSH tunnel on the presenter's computer and keep it active during the demo.

```sh
ssh -N -L 4173:127.0.0.1:4173 konto@prywatny-serwer
```

Open `http://127.0.0.1:4173` locally. The tunnel controls access to the demo. The gateway is intended for presentations in a private environment.

### Tests

`npm test` runs tests for the existing API and the demo gateway against a test database. The temporary failure test sets the retry time in the past in the test database and runs the actual worker. A separate GitHub Actions job builds the Compose stack and runs the successful order scenario over HTTP.
