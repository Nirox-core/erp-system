# Data retention

How long the platform keeps data, what deletes it, and how to remove one person's data on request. The schedule was
confirmed by the platform owner. It follows Indian GST and Companies Act record keeping; have an accountant or lawyer check
it before you sell in other countries.

## Schedule

| Kept for | What | How it ends today |
| --- | --- | --- |
| **8 years** | Invoices, credit notes, payments, orders, `stock_ledger`, tax records, and the `audit_logs` rows about them | Never deleted by the system. No clean-up exists yet, because no record is 8 years old. |
| **365 days** | Sign-in and security events that are not about a business record: failed sign-ins, reached limits, second-step events, session ends | **Not deleted yet.** They are rows of `audit_logs`, which nobody can delete from. See "Known gap". |
| **90 days** | `sync_logs`, `notification_delivery_logs`, `catalog_import_batches`, `order_import_batches` | Nightly clean-up |
| **24 hours**, then until the next night | `app.context_claims`, `app.ops_alert_dedupe` | Nightly clean-up |
| **1 hour**, then until the next night | `app.auth_rate_limits` (hashes of addresses, no addresses) | Nightly clean-up |

The nightly job runs `jobs.run_retention_cleanup()` at 20:20 UTC (01:50 in India) through `pg_cron`. It removes at most
20,000 rows per table and night, so a large backlog takes several nights. After 90 days a catalog import can no longer be
recognised as a repeat of an earlier one. The orders of an uploaded file stay; only the upload's own record goes, and the
duplicate check on order numbers still stops the same file.

## Why the clean-up cannot reach statutory records

- The function runs as the role `retention_worker`, which cannot sign in and has no right to change any table outside this
  list. Migration `033` stops if it ever has one.
- Row policies show that role only rows that are already old enough.
- `sync_logs` and `notification_delivery_logs` stay append-only for everyone else, including the database owner.
- Only `postgres` (and `pg_cron` as `postgres`) can start it. The app, the API roles and `service_role` cannot.
- `supabase/tests/stage1_security.test.sql` checks all of this.

Check the last runs:

```sql
select start_time, status, return_message
from cron.job_run_details d join cron.job j using (jobid)
where j.jobname = 'oms-retention-cleanup' order by start_time desc limit 7;
```

## Known gap: 365 days for security events

`audit_logs` is one append-only table for business and security events. Deleting some of its rows would mean weakening the
rule that protects the others, so nothing deletes them today: **security events are kept longer than the 365 days above.**
Until that is solved, do not promise customers deletion after 365 days. A safe way is to split the table into monthly
partitions with security events in their own set, and drop whole partitions. The task is in `docs/carry-forward.md`.

## Removing one person's data

A person can ask for their data to be removed. What the law makes us keep stays: their name and address on an invoice,
credit note, payment or order, and the audit rows about it. Everything else is overwritten, not deleted, so that numbers and
links between records stay correct.

| Overwrite | Keep |
| --- | --- |
| CRM contacts: name, email, phone, job title | Invoices, credit notes, payments, orders |
| CRM leads without an order: title, company, notes | Quotations that became an order or invoice |
| CRM activities and deals: subject, notes | `stock_ledger`, `audit_logs` |

1. Confirm who is asking, and write down the request (date, person, workspace) outside the database.
2. Take a backup (`supabase/README.md`), and try the statement on a restored copy first.
3. Find the lead and contact ids in the workspace. Check that they belong to the right person: this cannot be undone.
4. As the database owner, in one transaction. Compare each row count with what you expect before `commit`, otherwise
   `rollback`:

   ```sql
   begin;
   -- Replace the two ids. Every statement names the workspace, so a wrong id cannot reach another one.
   create temp table erase on commit drop as
     select '<tenant id>'::uuid as tenant_id, '<lead id>'::uuid as lead_id;

   update public.crm_contacts c
      set full_name = 'Removed person', email = null, phone = null, job_title = null
     from erase e where c.tenant_id = e.tenant_id and c.lead_id = e.lead_id;

   update public.crm_activities a
      set subject = 'Removed', notes = null
     from erase e where a.tenant_id = e.tenant_id
      and (a.lead_id = e.lead_id or a.deal_id in (select d.id from public.crm_deals d where d.tenant_id = e.tenant_id and d.lead_id = e.lead_id));

   update public.crm_deals d
      set name = 'Removed', notes = null
     from erase e where d.tenant_id = e.tenant_id and d.lead_id = e.lead_id;

   update public.crm_leads l
      set title = 'Removed', company_name = null, notes = null
     from erase e where l.tenant_id = e.tenant_id and l.id = e.lead_id;
   commit;
   ```

5. Quotations that never became an order also hold the buyer's name and address (`buyer`, `billing_address`,
   `shipping_address`, `buyer_message`). They are locked once sent, so handle them one by one with a developer.
6. Someone who has a login: remove them from the team in the app, then ban the account in Supabase under
   **Authentication → Users**. An account that ever did something cannot be deleted, because `audit_logs` refers to it.
   Overwriting its name and email address has no tested procedure yet (see `docs/carry-forward.md`).
7. Backups still hold the old data until they expire. Tell the person that, and repeat step 4 if a backup is restored.

Old values of changed CRM records can also be in `audit_logs`. Those rows cannot be changed; only owners and managers of
that workspace can read them. Say so in the answer to the person.
