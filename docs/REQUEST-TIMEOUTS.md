# MAIN request timeout standard (v1)

The same `timeout-policy.mjs` is used in License Manager, Dev Panel and Billing Store. It defines transport deadlines only; it does not change permissions, licence TTLs, session lifetime, rate limits, operation leases, source mode, or deployment approval.

| Request type | Default |
| --- | ---: |
| Source discovery attempt | 12 s |
| Source discovery total including one retry | 30 s |
| Mini Core recovery discovery | 8 s |
| Ordinary authority/database HTTP read or write | 30 s |
| Provider (GitHub/Vercel/Supabase management) read | 20 s |
| Provider write | 30 s |
| Browser sign-in/profile | 65 s |
| Explicit credential verification / source routing readiness | 45 s |
| File transfer | 60 s |
| Explicit Mini Core synchronization | 65 s |
| Long release validation, database migration query or package transfer | 120 s |

The License Manager PostgreSQL connection, statement and lock limits remain 10, 15 and 5 seconds, respectively. These are deliberately separate from HTTP transport deadlines. Long-running actions remain bounded by the hosting runtime; a transport deadline never grants extra hosting execution time.

The active family and API version are always checked against the live, version-neutral `/api/source-state` endpoint. Normal reads do not depend on Mini Core. On transient connection failure or HTTP 408/502/503/504, one read-only retry can use the approved MAIN alternate URL if the independently verified Mini Core selects it; otherwise retry the canonical endpoint. A verified standby result, invalid state, redirect, rate limit, or authorization rejection cannot be treated as MAIN. No technical operation is allowed with unverified source mode. Source-discovery errors are logged as safe codes, with no credentials or raw upstream messages. Explicit caller cancellation propagates. Mutations are not automatically replayed when their outcome is uncertain.

The existing authoritative V2 system registry timeout remains the write deadline for a verified system; normal reads have a 30-second floor and 60-second ceiling. Older undersized ordinary read environment settings cannot cause early transport failures. Explicit long operations retain distinct ceilings. Provider writes time out without retrying; verify the provider outcome before repeating an operation.

Use the policy constants whenever adding a request or changing a timeout. Keep this policy identical across the three MAIN repos. Do not change standalone integration module budgets, manual workflow deadlines, emergency policy deadlines, or database/data integrity limits merely to make them match HTTP. No environment changes, source switch, release, or deployment is performed by this standard.
