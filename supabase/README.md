# Supabase

`supabase/migrations/` is the single source of truth for the schema (Drizzle mirrors it; never `drizzle-kit push`).

```bash
npx supabase start          # local stack
npm run test:db             # db reset + pgTAP RLS/privilege suite (supabase/tests)
```

## Database roles & connection strings

| Env var | Connects as | Used by |
|---|---|---|
| `DATABASE_URL` | `app_login` (no table rights, NOBYPASSRLS) | Next.js server pool (`lib/db`) |
| `AUDIT_WRITER_DATABASE_URL` | `audit_writer` (INSERT on `audit_logs` only, NOBYPASSRLS) | Non-session audit rows (failed login, webhook, public link) |
| `AI_DATABASE_URL` (Phase 9) | `ai_login` (→ `ai_readonly`, 5s statement timeout) | AI Copilot read-only pool |
| `MIGRATION_DATABASE_URL` | `postgres` / owner | Supabase CLI, Drizzle Kit introspection |

`lib/db` refuses to run tenant queries unless the pool's session user is `app_login` and is neither
SUPERUSER nor BYPASSRLS (`UnsafePoolRoleError`). `withTenant()` sets a membership-verified,
transaction-bound signed context, then `SET LOCAL ROLE app_runtime`, so RLS always applies.

### One-time password setup (out-of-band, never in migrations)

Run as the owner role (Supabase SQL editor or `MIGRATION_DATABASE_URL`):

```sql
ALTER ROLE app_login WITH PASSWORD '<strong-random-secret>';
ALTER ROLE audit_writer WITH PASSWORD '<different-strong-random-secret>';
ALTER ROLE ai_login  WITH PASSWORD '<different-strong-random-secret>';
```

Connection strings:

- Local app pool: `postgresql://app_login:<secret>@127.0.0.1:54322/postgres`
- Local audit writer: `postgresql://audit_writer:<secret>@127.0.0.1:54322/postgres`
  - Pool uses `prepare: false` (transaction pooler). `writeNonSessionAudit()` refuses to write if the connected role is not `audit_writer` or has SUPERUSER/BYPASSRLS. Migration 014 also fails if an existing `audit_writer` role has those attributes.
  - Failed login for an unknown email: there is no user or membership, so the row is written with `tenant_id = NULL`. `app.tenant_matches(NULL)` is false, so no tenant session can read it; only platform tooling outside tenant RLS can. Never put the typed email or password in `metadata`; send a hash if correlation is needed.
- Hosted (Supavisor transaction pooler, `ap-south-1`): `postgresql://app_login.<project-ref>:<secret>@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`
