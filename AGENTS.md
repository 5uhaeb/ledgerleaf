# LedgerLeaf engineering

- Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm cdk:synth` before handing over changes.
- Use real local PostgreSQL and Actual Budget for acceptance tests. Keep fixtures synthetic.
- Keep private financial data in the browser or local connector unless the user explicitly chooses shared mode.
- Preserve integer minor units, source identifiers, reconciliation, and tenant checks at API and worker boundaries.
- Production adapters must fail closed when their configuration is absent. Do not deploy or run live payments without authorization.
