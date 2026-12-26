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
| `AI_READONLY_DATABASE_URL` | `ai_login` (→ `ai_readonly`, 5s statement timeout) | AI Copilot read-only pool (`lib/ai/readonly-db.ts`) |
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
ALTER ROLE sync_worker WITH PASSWORD '<different-strong-random-secret>';
```

Connection strings:

- Local app pool: `postgresql://app_login:<secret>@127.0.0.1:54322/postgres`
- Local audit writer: `postgresql://audit_writer:<secret>@127.0.0.1:54322/postgres`
  - Pool uses `prepare: false` (transaction pooler). `writeNonSessionAudit()` refuses to write if the connected role is not `audit_writer` or has SUPERUSER/BYPASSRLS. Migration 014 also fails if an existing `audit_writer` role has those attributes.
  - Failed login for an unknown email: there is no user or membership, so the row is written with `tenant_id = NULL`. `app.tenant_matches(NULL)` is false, so no tenant session can read it; only platform tooling outside tenant RLS can. Never put the typed email or password in `metadata`; send a hash if correlation is needed.
- Hosted (Supavisor transaction pooler, `ap-south-1`): `postgresql://app_login.<project-ref>:<secret>@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`

## Phase 2: verified sessions, provisioning RPCs, local workflow

**Server environment variables** (server-only, never `NEXT_PUBLIC_`):

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | `app_login` via Supavisor `:6543` (`prepare: false`). No table rights; NOBYPASSRLS. |
| `MIGRATION_DATABASE_URL` | Migrations / Drizzle Kit only (`:5432`). |
| `AUDIT_WRITER_DATABASE_URL` | `audit_writer` — non-session audit rows (failed logins, unauthenticated denials). |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | Supabase Auth (cookie session, `getClaims()` / JWKS). `SUPABASE_URL` must also be set while building: the CSP header keeps the value of the build for product images. |
| `SUPABASE_SECRET_KEY` | Storage only: private `tenant-branding` bucket + short-lived signed URLs. |
| `BILLING_MODE` | `sandbox` (default) or `live`. Live Razorpay/Stripe is not wired yet and fails closed. |

**Request context.** Every tenant transaction starts with
`app.set_request_context_jwt(access_token, tenant_id)`: Postgres checks the token structure,
`exp`/`iat`/`aud`/`role`/`iss`, binds `sub` + `session_id` to a live `auth.sessions` row
(revocation-aware), maps the user, checks membership, and derives the role. HS256 tokens are
also signature-checked when `app.auth_jwt_config.hs256_secret` is set. ES256/RS256 signatures
are verified in Node by `getClaims()` (JWKS); plpgsql cannot verify ECDSA — the live-session
binding is the database-side backstop.

**`tenant_provisioner`** (NOLOGIN, NOBYPASSRLS) owns the Phase 2 `SECURITY DEFINER` RPCs
(`rpc_onboard_tenant`, `rpc_accept_invitation`, `rpc_member_*`, `rpc_change_plan`), each with
`SET search_path = ''` and `REVOKE ALL ... FROM PUBLIC`. Tenant sessions cannot write
`tenant_memberships`, `tenant_invitations`, or `subscriptions` directly. Plan quotas
(warehouses, channels, seats) are enforced by `app.tg_enforce_plan_quota`, which first rejects
rows for any tenant other than the active one (42501).

**Phase 4 marketplace sync** (migration 017): `sync_runner` (NOLOGIN) owns the queue
`SECURITY DEFINER` functions; `sync_worker` (LOGIN, NOBYPASSRLS, no table grants) may only
execute `app.sync_claim_jobs`, `app.sync_job_context`, `app.sync_job_credentials` and
`app.sync_job_finish`. Tenant sessions can never SELECT `channel_connections.credentials_ciphertext`;
only a leased job reads it, through `app.sync_job_credentials`. Server env:

| Variable | Purpose |
| --- | --- |
| `SYNC_WORKER_DATABASE_URL` | `postgresql://sync_worker:<secret>@.../postgres` (role asserted at connect) |
| `SYNC_WORKER_SECRET` | ≥32 chars; cron calls `POST /api/sync/worker` with `Authorization: Bearer <secret>` |
| `CREDENTIALS_ENCRYPTION_KEY` | 32-byte key (base64 or hex) for AES-256-GCM; missing → credential writes fail closed |
| `CREDENTIALS_ENCRYPTION_KEY_VERSION` | integer key id stored per row (default `1`) |
| `CREDENTIALS_ENCRYPTION_PREVIOUS_KEYS` | `"<version>:<key>,..."` retired keys kept for decrypt during rotation |
| `MARKETPLACE_LIVE_ENABLED` | must be `true` for non-sandbox jobs; otherwise they fail with `live_not_enabled` |

**Phase 8 control plane and support access** (migration 025): `/admin` runs as `app_login` through
`withPlatformTransaction()`. `app.set_platform_context_jwt()` verifies the token and `platform_admins`; the
`app.rpc_admin_*` functions are the only cross-tenant access, each checks `app.require_super_admin()` first and
writes its own audit row. Support sessions live in `impersonation_sessions` (token hash only, max 60 minutes);
`app.set_impersonation_context_jwt()` re-checks expiry, revocation, login and target in every transaction, and
`audit_logs` stamps `actor_type = 'impersonated_admin'`. The support cookie is signed with a key derived from
`CREDENTIALS_ENCRYPTION_KEY`; without that key support access cannot be started. Grant platform access with
`INSERT INTO public.platform_admins (user_id)` as the owner; no application path can.

**Phase 9 AI analytics** (migration 026): Copilot SQL runs as `ai_readonly`, which can SELECT from the six analytics
views and nothing else. The views are owned by `ai_view_owner` and filter on the verified tenant and on the role
matrix (`app.ai_role_views`); a role without access to a view sees no rows even if the application check is bypassed.
`lib/ai/sql-guard.ts` parses model SQL and prints its own version, and only that text is executed. Credits are
reserved, settled and refunded by `app.rpc_ai_credit_*` under a per-tenant advisory lock. `sync_worker` may
execute `app.ai_digest_due`, which the notification worker cron calls: one computed digest a day per workspace, no
model call, no credits. Server env:

| Variable | Purpose |
| --- | --- |
| `AI_READONLY_DATABASE_URL` | `postgresql://ai_login:<secret>@.../postgres`. Production refuses Copilot queries without it. |
| `AI_LIVE_ENABLED` | must be `true` for real model calls; otherwise they fail with `ai_live_not_enabled` |
| `AI_PROVIDER` | `anthropic` (default), `gemini`, `openai` or `sandbox`; workspaces in sandbox mode always use `sandbox` |
| `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY` | key of the provider in use |
| `AI_HEAVY_PROVIDER`, `AI_LIGHT_PROVIDER` | optional: a different provider for Copilot / forecasts (heavy) or digests, listings and bills (light) |
| `AI_HEAVY_MODEL`, `AI_LIGHT_MODEL` | optional model ids; defaults are in `lib/ai/provider.ts` |

`claude-opus-5-6` (default heavy model) needs 30-day data retention on the Anthropic organisation. Local dev only:
`AI_SINGLE_POOL=true npm run dev:local` leaves `AI_READONLY_DATABASE_URL` out and grants `ai_readonly` to `app_login`;
the next start without it revokes the grant.

**Stage 1 sign-in and jobs** (migrations 030, 031): `service_role` (the secret key) has no rights on
business data; it keeps Storage, and Supabase itself lets it administer Auth and read Vault (not exposed over the API).
`app.rpc_onboard_tenant` needs a confirmed email. Sessions end after two hours without activity: the browser reports
real activity to `POST /api/session/activity` (`app.session_touch`), `app.verify_access_token` refuses an idle session
in every request and transaction, and `app.session_end_idle` deletes it and writes `auth.logout` once. The job
`oms-idle-sessions` does the same every 15 minutes for browsers that never come back. Background checks never count. To change the limit, run as the owner (15 minutes to 8 hours):

```sql
UPDATE app.session_policy SET idle_timeout = interval '3 hours';
```

pg_cron calls `/api/sync/worker` and `/api/notifications/worker` every five minutes through `jobs.invoke_worker`, an
owner-only schema. The `http` extension behind it sits in `extensions`, where hosted Supabase always puts it, and may be
executed by PUBLIC, which only Supabase could change. So 031 takes `USAGE` on `extensions` from `anon`, `authenticated`
and `service_role`: never grant it back. The worker schedule does nothing until both values are stored, once, in the SQL editor of the live project:

```sql
select vault.create_secret('https://<your domain>', 'worker_base_url');  -- no trailing slash
select vault.create_secret('<SYNC_WORKER_SECRET of the app>', 'worker_bearer');
select jobname, status, return_message, start_time from cron.job_run_details d join cron.job j using (jobid) order by start_time desc limit 10;
```

Use the final public domain (no redirect, no Vercel login in front). To change a value later, never call `create_secret`
again: it fails, and Postgres logs the failed statement with the secret in it. Use
`select vault.update_secret((select id from vault.secrets where name = 'worker_bearer'), '<new secret>');`.

**Backups** (`scripts/backup/`): `run.mjs` streams the live database and every uploaded file into one encrypted file,
reads it back, and copies it to a second place. `restore-local.mjs` checks a backup, or restores it into the local
stack and counts every table. Settings live outside the repository in `~/.oms-backup/backup.env` (see
`backup.env.example`). Role passwords, Vault secrets and `CREDENTIALS_ENCRYPTION_KEY` are not in a backup: keep them in a
password manager, or stored marketplace credentials cannot be opened after a restore.

**Going live with 030 and 031: migrations first, then the app at once.** The old app does not report activity, so under 030
its users are signed out two hours after signing in; the new app without 030 cannot report any (503). 030 briefly locks
`auth.sessions` (waits 10 seconds at most, then fails without changing anything): apply it at a quiet time.

**Email confirmation: local and live differ.** `config.jsonc` has `auth.email.enable_confirmations: false`, so Auth
confirms every local sign-up at once and no mail server is needed. That file only configures the local stack. In the
hosted project turn on **Authentication → Sign In / Providers → Email → Confirm email** and set the Site URL to the live
domain: otherwise Auth marks every new address as confirmed without checking it, and the rule below has nothing to
refuse. The rule itself is the same in both places: `app.rpc_onboard_tenant` (OM095) and `app.rpc_accept_invitation`
read `auth.users.email_confirmed_at` in Postgres, never the token's own `email_verified` claim.

**Passwords and two-step login** (migration 032): owners (`tenant_admin`) and platform admins must use an authenticator
app; anyone else may turn it on and then needs it as well. Postgres decides (`app.session_mfa_state`: `ok`, `challenge`,
`setup`) and refuses every workspace, `/admin` and support transaction until the live session **and** its token are at
`aal2` (OM096), so a direct Server Action call gets no further than a page does. A membership created in the running
transaction is let through once, so onboarding can finish; the new owner then goes to `/mfa-setup`.

Ten recovery codes are shown once and stored as SHA-256 hashes. A code works once and does not open the workspace: it
removes the lost authenticator, and the owner must connect a new one. Connecting an app
always takes the current password, and a code from the old app when there is one. Codes, recovery codes and password checks each
allow 10 tries per person in 15 minutes (`app.auth_attempts`). Nobody but `mfa_guard` (NOLOGIN) reads these tables.

App settings; the last three are server only (never `NEXT_PUBLIC_`):

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_APP_URL`, else `APP_PUBLIC_URL` | origin of the link in the reset email (existing settings); without one no reset email is sent |
| `RESEND_API_KEY`, `EMAIL_FROM` | security notices (password changed, two-step login on/off, recovery code used) |
| `EMAIL_LIVE_ENABLED` | `true` sends; anything else only logs the attempt, without address or content |

**Email on the live project.** The app sends the notices itself; Supabase Auth sends the confirmation and reset emails and
needs its own mail server. In the Supabase dashboard:

1. In Resend, verify the sending domain, leave click and open tracking off, and make a separate sending-only key for Supabase.
2. **Authentication → Emails → SMTP Settings**: host `smtp.resend.com`, port `465`, username `resend`, password = that key,
   sender = an address on the verified domain. Custom SMTP starts at 30 emails an hour: raise it under **Rate Limits**.
3. **Emails → Templates → Reset password**: paste `supabase/templates/recovery.html`. `config.jsonc` only sets the local one.
4. **URL Configuration**: Site URL = the live domain; add `https://<your domain>/auth/callback` to the redirect URLs.
5. **Sign In / Providers → Email**: minimum password length 12. Leave "Secure password change" and "Require current
   password" off: the app checks the current password itself, and those settings make its request fail.
6. **Multi-Factor**: turn on the authenticator app (TOTP), enrolling and verifying.

**Going live with 032:** do the steps above, then apply 032, then deploy the app at once. From 032 on, every owner and
platform admin without an authenticator is stopped until they connect one, and the old app has no page for that.

**Sign-in limits, security alerts and clean-up** (migration 033). Postgres counts attempts for all app instances together
(`app.auth_rate_limit_take`, sliding 15 minutes, SHA-256 keys only): 10 sign-ins per account and 30 per client, 3 reset links
per address and 10 per client, the same again for confirmation emails, 10 presses of "Continue" per client. A correct sign-in clears the account's count. The
limits are fixed in SQL; nobody but `security_guard` (NOLOGIN) reads the table. If Postgres does not answer, sign-in is refused.
Someone who knows an email address can lock that account out of *signing in* for 15 minutes; open sessions are not affected.
To let a person in at once, run as the owner: `delete from app.auth_rate_limits;` (clears everyone's counts).

The client address comes from `x-vercel-forwarded-for` on Vercel, otherwise from the first `x-forwarded-for` value. On any
other host the proxy in front must overwrite that header, or the limits per client can be avoided.

A reached limit, a role change or removal, and changed keys raise a `security.alert` for the owners: in the app, written
by a trigger on `audit_logs` in the same transaction, and by email after the commit (`app.security_alert_claim`; one email per kind of
change in 30 minutes, per attacked account in 6 hours). Only an owner can change the alert's rule.

| Variable | Purpose |
| --- | --- |
| `ALERT_OPS_EMAIL` | server only; receives app errors and jobs that failed for good, one email per problem in 30 minutes, at most 10 a day per problem and 30 in all. Empty = none |

`GET /api/health` answers 200, or 503 when Postgres does not answer: point an uptime monitor at it, because an email about a
broken database may not get out. `oms-retention-cleanup` runs every night; what it removes is in `docs/data-retention.md`.

Owners see all of this at `/settings/security-events`, platform staff at `/admin/security-events`. The reasons operators write
(support visits, two-step resets) are not shown to owners; they stay in `audit_logs`.

**Going live with 033 and 034:** apply both first, then deploy the app at once: the new app refuses every sign-in without 033, and
its Security Events page needs 034. Then set
`ALERT_OPS_EMAIL` in Vercel.

**Going live with 035:** apply it first, then deploy the app: every page reads the new series columns. It classifies the
existing GST lines and stamps existing document numbers once, so run it outside business hours on a large database.

**Reset links and mail scanners.** `GET /auth/callback` only moves the token into an HttpOnly cookie; the token is spent by
the "Continue" button on `/reset-password/confirm`. A scanner that opens the link therefore cannot use it up.

**Break-glass: phone and recovery codes both lost.** There is no way to do this from the app.

1. Confirm who is asking over a second channel you already know (a call to the number on file, not a reply to the request).
2. In the SQL editor of the live project, as the database owner:

   ```sql
   select app.mfa_operator_reset('owner@example.com', 'Phone lost; identity confirmed by call to number on file, ticket 123');
   ```

   It removes the authenticator and the recovery codes, ends every session of that person and writes
   `auth.mfa_reset_by_operator` with the reason to `audit_logs`. The reason is required; put no secrets in it.
3. Until they set up a new authenticator the password alone opens the setup, so stay on the call: they use "Forgot
   password" first if the password may be known to someone else, then sign in and connect the new app.
4. Check the result:

   ```sql
   select created_at, status, metadata from public.audit_logs where action = 'auth.mfa_reset_by_operator' order by created_at desc limit 5;
   ```

**Local workflow** (loopback stack only — the scripts refuse any other host):

```bash
npx supabase start
npm run test:db            # db reset + pgTAP (wipes login passwords; scripts re-set them)
npm run dev:users          # dev users per role for Tenant #1 (+ a user with no workspace)
npm run dev:code           # current two-step code of admin@founder.test (add a key for another dev user)
npm run dev:local          # next dev wired to app_login / audit_writer on the local stack
npm run test:integration   # real withTenant() against real Supabase sessions
npm run test:e2e           # Playwright, 1440px + 390px
```

**Deployment requirement:** hosted Supabase Auth must have email confirmations enabled.
Invitation acceptance trusts the confirmed email; `supabase/config.jsonc` disables it for local dev only.
