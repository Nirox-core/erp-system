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
| `AI_DATABASE_URL` (Phase 9) | `ai_login` (→ `ai_readonly`, 5s statement timeout) | AI Copilot read-only pool |
| `MIGRATION_DATABASE_URL` | `postgres` / owner | Supabase CLI, Drizzle Kit introspection |

`lib/db` refuses to run tenant queries unless the pool's session user is `app_login` and is neither
SUPERUSER nor BYPASSRLS (`UnsafePoolRoleError`). `withTenant()` sets a membership-verified,
transaction-bound signed context, then `SET LOCAL ROLE app_runtime`, so RLS always applies.

### One-time password setup (out-of-band, never in migrations)

Run as the owner role (Supabase SQL editor or `MIGRATION_DATABASE_URL`):

```sql
ALTER ROLE app_login WITH PASSWORD '<strong-random-secret>';
ALTER ROLE ai_login  WITH PASSWORD '<different-strong-random-secret>';
```

Connection strings:

- Local: `postgresql://app_login:<secret>@127.0.0.1:54322/postgres`
- Hosted (Supavisor transaction pooler, `ap-south-1`): `postgresql://app_login.<project-ref>:<secret>@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`
