# LedgerLeaf

LedgerLeaf turns bank statements into transactions you can review and import into Actual Budget. Private drafts are parsed and reviewed in the browser. Standard and Premium workspaces can also upload statements to the local LedgerLeaf server for shared review and import.

## Start locally

With a running Docker Desktop or Docker Engine, start the complete stack from this directory.

```sh
docker compose up --build --wait
docker compose ps
```

- LedgerLeaf runs at [http://localhost:4173](http://localhost:4173).
- Actual Budget runs at [http://localhost:5006](http://localhost:5006).
- Readiness is available at [http://localhost:4173/readyz](http://localhost:4173/readyz).
- PostgreSQL, the Actual budget, and uploaded documents use persistent volumes. `docker compose down` stops services and preserves data. **`docker compose down --volumes` deletes all Compose development data.**

### Native development on Windows

If native development already uses the default ports, set `LEDGER_WEB_PORT=4183` and `LEDGER_ACTUAL_PORT=5007` in an ignored `.env` file alongside `compose.yml`, or export them before running Compose. With those values, open http://localhost:4183 for LedgerLeaf and http://localhost:5007 for Actual Budget. The connector's `ACTUAL_URL` and the browser tests' `LEDGER_TEST_URL` and `LEDGER_TEST_ACTUAL` must use these host ports. The containers still use `http://actual:5006` internally. Both stacks keep their own databases and budgets.

Use Node.js 22 and pnpm 10.32.1. Set `LEDGER_PG_BIN` to a PostgreSQL installation’s bin directory, or install the pinned Windows PostgreSQL package in the ignored workspace cache. This starts real PostgreSQL and the same version of Actual Budget as Compose.

```powershell
npm.cmd install --prefix .cache/postgres --no-package-lock '@embedded-postgres/windows-x64@18.3.0-beta.17'
pnpm install
pnpm dev
```

Native PostgreSQL listens on loopback port 55432. The launcher builds the web app, runs the backend from source, and stores its generated secrets and service data in `.runtime/`. It reports occupied ports before launching. To use an existing Actual Budget server, set `LOCAL_ACTUAL_URL` explicitly. Set `APP_ORIGIN` to change the native app port. The launcher reads process environment variables. See [.env.example](.env.example).

## Development accounts

Register a new account or sign in to any of these seeded accounts with `LedgerLeaf-demo-2026`. Use the sidebar selector to switch from the personal workspace to the team listed below.

| Email | Team access |
|---|---|
| free@ledgerleaf.test | Personal Free workspace |
| standard@ledgerleaf.test | Studio North owner, Standard |
| premium@ledgerleaf.test | Fern & Co. owner, Premium |
| admin@ledgerleaf.test | Fern & Co. administrator |
| reviewer@ledgerleaf.test | Fern & Co. reviewer |
| member@ledgerleaf.test | Fern & Co. member |
| viewer@ledgerleaf.test | Fern & Co. viewer |
| isolated@ledgerleaf.test | Juniper Studio owner, independent Standard workspace |

The synthetic **LedgerLeaf Demo** Actual budget has Checking, Savings, and Credit Card accounts. Its development server password is `LedgerLeaf-actual-demo`. Use it on the Actual Connections screen to discover and save the budget. The budget is a shared local sandbox for the seeded users. Use it only with synthetic data.

### Development mailbox

**Forgot password?** on the sign-in page and **Send verification link** in Settings write expiring, single-use links to the development mailbox. Workspace invitations also write a local message. Open the link while running the stack that created it. Sign in with the invited address before opening a workspace invitation. A password reset revokes existing server sessions.

On native Windows the mailbox is `.runtime/mail` by default. For Docker, use `docker compose exec app ls /var/lib/ledgerleaf/statements/.mail` to list messages and `docker compose exec app cat /var/lib/ledgerleaf/statements/.mail/<filename>` to read one. The development mailbox contains credential-reset links and should stay on the machine running the stack.

## Import a statement

Use the synthetic files in [tests/fixtures](tests/fixtures). The CSV, OFX, QFX, and text-PDF examples have USD amounts. Use Day / month / year with `alternative.csv` and map Booked, Details, Outgoing, and Incoming. Use `malformed.csv` to see source errors. To check a mismatch with `balance-mismatch.csv`, enter opening balance `100.00` and closing balance `83.00`.

### Shared workspace

If a CSV has unfamiliar headings, the review screen lets you map them against the retained file without a second upload. **Import options** supports UTF-16, Windows-1252, and decimal commas. **Enter transactions as CSV** is available for manual transcription when a PDF has no usable text layer.

In review, search by description, category, or source account, or filter for duplicates, transfers, and invalid amounts. In Transactions, select private or shared history. Both search all matching records before pagination. Private searches stay in the browser, and switching history sources clears the search field.

1. Switch to Studio North or Fern & Co., or upgrade a workspace using **Simulated checkout**.
2. Add the development Actual connection and choose **Shared workspace** when uploading.
3. Review the detected rows, balances, and account mapping. An owner, admin, or reviewer can approve the statement.
4. Choose the budget and select **Dry run and import to Actual**. The worker records a receipt after Actual confirms the entries.

### Private on this device

1. Choose **Private on this device**, upload a statement, and approve the draft after review.
2. Download the approved package. Keep it on your device since it contains financial data.
3. Set the Actual server URL and password in your shell, then use the connector. For encrypted budgets, set `ACTUAL_BUDGET_PASSWORD` as well.

```powershell
$env:ACTUAL_URL = 'http://127.0.0.1:5006'
$env:ACTUAL_PASSWORD = 'LedgerLeaf-actual-demo'
pnpm connector inspect
$env:ACTUAL_BUDGET_ID = '<Sync ID from inspect>'
pnpm connector preview '.\approved-package.json'
pnpm connector commit '.\approved-package.json' - '.\receipt.json'
```

The connector matches source account names to Actual accounts. Supply a JSON map from source names to Actual account IDs as the second path if they differ. Set `ACTUAL_CURRENCY` if the budget uses a currency other than USD. Import the commit receipt on the review page to update local history. Actual Budget is the source of truth. The browser treats an uploaded private receipt as a user-supplied record.

After the production web build has loaded and its service worker is ready, private pages can reload offline while the cached browser session is valid. Private drafts are separated by user and workspace in IndexedDB. They are readable by software with access to the browser profile. Signing out clears your private drafts on that browser. Shared uploads require choosing shared mode explicitly.

## Verify

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm cdk:synth
docker compose config --quiet
pnpm exec playwright install chromium
pnpm test:e2e
```

Start the stack before running Playwright. To use an installed Chromium browser, set `LEDGER_TEST_CHROME` to its executable path. The browser tests create synthetic accounts and add synthetic transactions to the demo budget. The tests use the real local API, PostgreSQL, and Actual Budget. By default Playwright targets port 4173 and Actual port 5006.

For native billing tests, set `LEDGER_TEST_BILLING_SECRET` to the server’s `SIMULATED_WEBHOOK_KEY` if configured. The native launcher otherwise uses the `session` value in `.runtime/local-secrets.json`. The Compose test defaults match the development Compose configuration.

For Compose browser tests, set `LEDGER_TEST_DOCKER_PROJECT=ledgerleaf` so the test runner can read its synthetic mailbox messages. Set `LEDGER_TEST_URL` and `LEDGER_TEST_ACTUAL` if you changed the published ports.

Use a separate Compose project with fresh volumes for the recovery drill. In PowerShell:

```powershell
$env:LEDGER_WEB_PORT = '4273'
$env:LEDGER_ACTUAL_PORT = '5096'
$env:LEDGER_TEST_DOCKER_PROJECT = 'ledgerleaf-verify'
$env:LEDGER_TEST_URL = 'http://localhost:4273'
$env:LEDGER_TEST_ACTUAL = 'http://localhost:5096'
docker compose -p ledgerleaf-verify up --build --wait
pnpm test:e2e
pnpm test:recovery
docker compose -p ledgerleaf-verify stop
```

The drill terminates workers and interrupts PostgreSQL and Actual Budget. It restores the services and the default worker count afterward.

## Architecture and deployment status

The React UI and a browser worker share TypeScript parsing and reconciliation code with the Fastify API, PostgreSQL-backed worker, and Actual connector. The API derives tenant context from a verified session and membership. PostgreSQL enforces row-level security for financial tables. The worker leases its PostgreSQL queue entries and uses a budget-level advisory lock plus isolated Actual subprocesses. When a commit is uncertain, it verifies stable import IDs against Actual before retrying.

Local identity issues signed, expiring sessions. The local payment simulator applies signed checkout, renewal, failure, cancellation, and expiry events through the same state machine. Leaf Assistant can summarize recent completed shared imports for the selected workspace. It does not receive private drafts. Shared uploads use quota-limited local storage. Local PDF processing requires a text layer and an explicit transaction direction. OFX/QFX ingest signed amounts as reported by the institution. Amounts that Actual cannot represent exactly in two decimal places are rejected during import.

The CDK foundation synthesizes encrypted private storage, a private PostgreSQL instance, Cognito, CloudFront, SQS, ECR, and IAM roles. Staging and production startup fail closed until live adapters are configured and integrated. Before deployment, implement the Cognito login and federation flows, real Razorpay and Bedrock providers, S3 quarantine scanning and Textract OCR, SQS dispatch, public Actual egress controls and Secrets Manager handling, ECS services and HTTPS routing, and the deployment workflow. A deployment also needs an AWS account and region, IAM deployment permissions, a domain and certificate, merchant configuration, an approved Bedrock model, and provider-level acceptance tests.

Other remaining product work includes external email delivery, verified company domains, organization SSO enforcement, local MFA, custom category rules, configurable reviewer assignments, retention and account export/deletion, and platform administration. Premium workspace owners and admins can download the latest 10,000 audit events. Hosted Razorpay checkout and customer-managed subscriptions are production work.

The automated suite covers real OFX/QFX imports into an encrypted Actual budget. The Compose drill covers an expired worker lease, database and Actual outages, concurrent imports to one budget, and worker termination after Actual has written but before LedgerLeaf records a receipt. Scanned documents still require a real OCR provider or manual transcription, and bank-specific PDF layouts need broader validation.

For separate credential encryption on local installs, set `CONNECTION_KEY` for native mode or `LEDGER_CONNECTION_KEY` for Compose. Use 32 independent random bytes as unpadded base64url and store the key outside Git. New connections then use that key. Existing connections continue to use the original session-derived key, so retain the original session key until those credentials are migrated or replaced. Keep the credential key stable for the lifetime of the credentials stored with it.

See [Release readiness](RELEASE.md) for the implementation inventory, coverage limits, and deployment prerequisites.
# ledgerleaf

