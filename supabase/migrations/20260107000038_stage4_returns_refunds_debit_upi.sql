-- Stage 4, Step 1: returns desk, refunds, supplier returns, UPI details, payment reminders.
--   A. return_requests, return_request_items, marketplace_claims.
--   B. payment_refunds takes UPI, card and bank refunds as well as cash.
--   C. supplier_returns + supplier_return_items (debit notes); purchase_orders.amount_debited.
--   D. tenants.upi_id / upi_payee_name; notification_settings.payment_reminders_enabled; invoice_payment_reminders.
--   E. Returns desk functions. F. Refund functions. G. Supplier return functions. H. Reminder functions.
-- New SQLSTATEs: OM057 return state, OM058 claim state, OM059 supplier return state, OM066 reminder cooldown, OM067 reminder not possible.
-- Rollback: restore the functions patched here from 025-037, drop the six tables, the new columns and functions, and put back
--   payment_refunds_shape, payment_refunds_credit_note_key and the NOT NULLs (only possible while no non-cash refund exists).
SET lock_timeout = '5s';

-- Text patch of a deployed function: fails unless the text occurs exactly p_hits times. CREATE OR REPLACE keeps owner and grants.
CREATE FUNCTION app.p38_patch(p_fn regprocedure, p_find text, p_replace text, p_hits integer DEFAULT 1)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- A migration applied from a Windows checkout left CRLF in the stored body.
  v_def text := pg_catalog.replace(pg_catalog.pg_get_functiondef(p_fn), E'\r\n', E'\n');
  v_find text := pg_catalog.replace(p_find, E'\r\n', E'\n');
  v_hits integer := (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, v_find, ''))) / pg_catalog.length(v_find);
BEGIN
  IF v_hits <> p_hits THEN
    RAISE EXCEPTION 'expected % match(es) in %, found %: %', p_hits, p_fn, v_hits, p_find;
  END IF;
  EXECUTE pg_catalog.replace(v_def, v_find, p_replace);
END;
$$;

-- ===========================================================================
-- A. Returns desk tables
-- ===========================================================================
CREATE TABLE public.return_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  return_number text NOT NULL,
  order_id uuid NOT NULL,
  -- Always the location that shipped the order: the goods go back to its stock.
  warehouse_id uuid NOT NULL,
  source text NOT NULL,
  -- received = part of the goods arrived; inspected = everything that will arrive is graded; approved = waiting for a marketplace claim.
  status text NOT NULL DEFAULT 'requested',
  resolution_type text,
  reason text NOT NULL,
  notes text,
  decision_reason text,
  replacement_order_id uuid,
  credit_note_id uuid,
  created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  approved_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT return_requests_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT return_requests_number_key UNIQUE (tenant_id, return_number),
  CONSTRAINT return_requests_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT return_requests_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT return_requests_replacement_fkey FOREIGN KEY (tenant_id, replacement_order_id) REFERENCES public.orders (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT return_requests_credit_note_fkey FOREIGN KEY (tenant_id, credit_note_id) REFERENCES public.credit_notes (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT return_requests_source_check CHECK (source IN ('customer', 'marketplace', 'pos', 'b2b')),
  CONSTRAINT return_requests_status_check CHECK (status IN ('requested', 'received', 'inspected', 'approved', 'resolved', 'rejected', 'cancelled')),
  CONSTRAINT return_requests_resolution_check CHECK (resolution_type IN ('refund', 'exchange', 'marketplace_claim')
    AND (resolution_type IS NOT NULL OR status NOT IN ('approved', 'resolved'))),
  CONSTRAINT return_requests_resolved_shape CHECK ((resolved_at IS NOT NULL) = (status IN ('resolved', 'rejected', 'cancelled'))),
  CONSTRAINT return_requests_links CHECK ((replacement_order_id IS NULL OR resolution_type = 'exchange') AND (credit_note_id IS NULL OR resolution_type = 'refund')),
  CONSTRAINT return_requests_text CHECK (char_length(btrim(reason)) BETWEEN 3 AND 300 AND char_length(notes) <= 1000 AND char_length(decision_reason) <= 300)
);
CREATE INDEX return_requests_tenant_status_idx ON public.return_requests (tenant_id, status, created_at DESC);
CREATE INDEX return_requests_tenant_created_idx ON public.return_requests (tenant_id, created_at DESC);
CREATE INDEX return_requests_tenant_order_idx ON public.return_requests (tenant_id, order_id);
CREATE UNIQUE INDEX return_requests_tenant_credit_note_key ON public.return_requests (tenant_id, credit_note_id) WHERE credit_note_id IS NOT NULL;
CREATE UNIQUE INDEX return_requests_tenant_replacement_key ON public.return_requests (tenant_id, replacement_order_id) WHERE replacement_order_id IS NOT NULL;

CREATE TABLE public.return_request_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  return_request_id uuid NOT NULL,
  order_item_id uuid NOT NULL,
  product_id uuid,
  -- Set for one product of a combo line; a returned combo is always recorded product by product.
  component_product_id uuid,
  -- The batch the goods came back in, when the whole line came back in one.
  batch_id uuid,
  requested_qty numeric(14, 4) NOT NULL,
  received_good_qty numeric(14, 4) NOT NULL DEFAULT 0,
  received_damaged_qty numeric(14, 4) NOT NULL DEFAULT 0,
  -- Money: not readable by the app role directly (see app.return_request_money).
  unit_refund_amount numeric(14, 4) NOT NULL,
  -- Part of the order line's unit that one of these units stands for (1 for a plain line).
  credit_share numeric(20, 12) NOT NULL DEFAULT 1,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT return_request_items_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT return_request_items_line_key UNIQUE NULLS NOT DISTINCT (tenant_id, return_request_id, order_item_id, component_product_id),
  CONSTRAINT return_request_items_request_fkey FOREIGN KEY (tenant_id, return_request_id) REFERENCES public.return_requests (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT return_request_items_order_item_fkey FOREIGN KEY (tenant_id, order_item_id) REFERENCES public.order_items (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT return_request_items_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT return_request_items_component_fkey FOREIGN KEY (tenant_id, component_product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT return_request_items_batch_fkey FOREIGN KEY (tenant_id, batch_id) REFERENCES public.stock_batches (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT return_request_items_qty CHECK (requested_qty > 0 AND received_good_qty >= 0 AND received_damaged_qty >= 0
    AND received_good_qty + received_damaged_qty <= requested_qty),
  CONSTRAINT return_request_items_money CHECK (unit_refund_amount >= 0 AND credit_share > 0 AND credit_share <= 1),
  CONSTRAINT return_request_items_notes CHECK (char_length(notes) <= 300)
);
CREATE INDEX return_request_items_tenant_order_item_idx ON public.return_request_items (tenant_id, order_item_id);

CREATE TABLE public.marketplace_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  return_request_id uuid NOT NULL,
  order_id uuid NOT NULL,
  channel text NOT NULL,
  claim_reference text,
  claim_status text NOT NULL DEFAULT 'draft',
  currency char(3) NOT NULL,
  claimed_amount numeric(14, 4) NOT NULL,
  reimbursed_amount numeric(14, 4),
  evidence_notes text,
  submitted_at timestamptz,
  resolved_at timestamptz,
  created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketplace_claims_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT marketplace_claims_request_key UNIQUE (tenant_id, return_request_id),
  CONSTRAINT marketplace_claims_request_fkey FOREIGN KEY (tenant_id, return_request_id) REFERENCES public.return_requests (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT marketplace_claims_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketplace_claims_status_check CHECK (claim_status IN ('draft', 'submitted', 'under_review', 'approved', 'rejected', 'reimbursed')),
  CONSTRAINT marketplace_claims_shape CHECK (
    (claim_status = 'draft' OR (claim_reference IS NOT NULL AND submitted_at IS NOT NULL))
    AND (claim_status = 'reimbursed') = (reimbursed_amount IS NOT NULL)
    AND (claim_status IN ('rejected', 'reimbursed')) = (resolved_at IS NOT NULL)),
  CONSTRAINT marketplace_claims_money CHECK (claimed_amount > 0 AND reimbursed_amount > 0 AND reimbursed_amount <= claimed_amount),
  CONSTRAINT marketplace_claims_text CHECK (claim_reference ~ '^[[:print:]]{2,80}$' AND char_length(evidence_notes) <= 2000 AND channel ~ '^[a-z0-9_]{1,40}$')
);
CREATE INDEX marketplace_claims_tenant_status_idx ON public.marketplace_claims (tenant_id, claim_status, created_at DESC);
CREATE INDEX marketplace_claims_tenant_order_idx ON public.marketplace_claims (tenant_id, order_id);

-- ===========================================================================
-- B. Refunds: the cash register table takes every method, so the cash drawer sums and the invoice total keep one source.
-- ===========================================================================
ALTER TABLE public.payment_refunds
  ALTER COLUMN credit_note_id DROP NOT NULL,
  ALTER COLUMN pos_session_id DROP NOT NULL,
  ADD COLUMN order_id uuid,
  ADD COLUMN return_request_id uuid,
  ADD COLUMN base_currency char(3),
  ADD COLUMN exchange_rate numeric(20, 10),
  ADD COLUMN base_amount numeric(14, 4),
  ADD COLUMN reference_utr text,
  ADD COLUMN idempotency_key text,
  ADD CONSTRAINT payment_refunds_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id),
  ADD CONSTRAINT payment_refunds_return_fkey FOREIGN KEY (tenant_id, return_request_id) REFERENCES public.return_requests (tenant_id, id),
  DROP CONSTRAINT payment_refunds_shape,
  ADD CONSTRAINT payment_refunds_shape CHECK (
    amount > 0 AND currency ~ '^[A-Z]{3}$' AND method IN ('cash', 'upi', 'card', 'bank_transfer')
    AND CASE WHEN method = 'cash' THEN reference_utr IS NULL
             ELSE pos_session_id IS NULL AND reference_utr IS NOT NULL AND reference_utr ~ '^[A-Za-z0-9][A-Za-z0-9 ./_-]{3,63}$' END),
  ADD CONSTRAINT payment_refunds_fx CHECK ((exchange_rate IS NULL) = (base_amount IS NULL) AND exchange_rate > 0 AND base_amount >= 0);
UPDATE public.payment_refunds r SET order_id = i.order_id, base_currency = i.base_currency, exchange_rate = i.exchange_rate,
  base_amount = CASE WHEN i.exchange_rate IS NULL THEN NULL ELSE pg_catalog.round(r.amount * i.exchange_rate, app.currency_minor_units(i.base_currency)) END
FROM public.invoices i WHERE i.tenant_id = r.tenant_id AND i.id = r.invoice_id;
-- One credit note can be paid back in parts.
DROP INDEX public.payment_refunds_credit_note_key;
CREATE INDEX payment_refunds_credit_note_idx ON public.payment_refunds (tenant_id, credit_note_id) WHERE credit_note_id IS NOT NULL;
CREATE INDEX payment_refunds_return_idx ON public.payment_refunds (tenant_id, return_request_id) WHERE return_request_id IS NOT NULL;
CREATE INDEX payment_refunds_order_idx ON public.payment_refunds (tenant_id, order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX payment_refunds_idempotency_key ON public.payment_refunds (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

SELECT app.p38_patch('app.rpc_credit_note_issue(uuid, jsonb, text, text, text, uuid)'::regprocedure,
$f$    INSERT INTO public.payment_refunds (tenant_id, credit_note_id, invoice_id, pos_session_id, amount, currency, created_by)
    VALUES (v_tenant, v_note, v_i.id, v_sess.id, v_refund, v_i.currency, app.current_app_user_id());$f$,
$r$    INSERT INTO public.payment_refunds (tenant_id, credit_note_id, invoice_id, pos_session_id, amount, currency, created_by, order_id,
                                        base_currency, exchange_rate, base_amount)
    VALUES (v_tenant, v_note, v_i.id, v_sess.id, v_refund, v_i.currency, app.current_app_user_id(), v_i.order_id, v_i.base_currency, v_i.exchange_rate,
            CASE WHEN v_i.exchange_rate IS NULL THEN NULL
                 ELSE pg_catalog.round(v_refund * v_i.exchange_rate, app.currency_minor_units(v_i.base_currency)) END);$r$);

-- ===========================================================================
-- C. Supplier returns
-- ===========================================================================
ALTER TABLE public.purchase_orders
  ADD COLUMN amount_debited numeric(14, 4) NOT NULL DEFAULT 0,
  ADD CONSTRAINT purchase_orders_debited_check CHECK (amount_debited >= 0);

CREATE TABLE public.supplier_returns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  -- Given out when the debit note is issued, so a discarded draft leaves no gap.
  debit_note_number text,
  supplier_id uuid NOT NULL,
  purchase_order_id uuid,
  warehouse_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  reason text NOT NULL,
  currency char(3) NOT NULL,
  base_currency char(3) NOT NULL,
  exchange_rate numeric(20, 10) NOT NULL,
  subtotal numeric(14, 4) NOT NULL DEFAULT 0,
  tax_total numeric(14, 4) NOT NULL DEFAULT 0,
  grand_total numeric(14, 4) NOT NULL DEFAULT 0,
  base_grand_total numeric(14, 4) NOT NULL DEFAULT 0,
  -- Part of the total that lowered the linked purchase order; the rest is credit the supplier owes.
  applied_amount numeric(14, 4) NOT NULL DEFAULT 0,
  credit_amount numeric(14, 4) GENERATED ALWAYS AS (CASE WHEN status = 'issued' THEN grand_total - applied_amount ELSE 0 END) STORED,
  notes text,
  -- As printed: a later change of address must not change an issued document.
  seller jsonb NOT NULL DEFAULT '{}'::jsonb,
  supplier jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  issued_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  issued_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_returns_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT supplier_returns_number_key UNIQUE (tenant_id, debit_note_number),
  CONSTRAINT supplier_returns_supplier_fkey FOREIGN KEY (tenant_id, supplier_id) REFERENCES public.suppliers (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT supplier_returns_po_fkey FOREIGN KEY (tenant_id, purchase_order_id) REFERENCES public.purchase_orders (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT supplier_returns_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT supplier_returns_status_check CHECK (status IN ('draft', 'issued', 'cancelled')),
  CONSTRAINT supplier_returns_reason_check CHECK (reason IN ('damaged', 'expired', 'excess', 'wrong_item', 'other')),
  CONSTRAINT supplier_returns_state_shape CHECK ((status = 'issued') = (issued_at IS NOT NULL) AND (status = 'issued') = (debit_note_number IS NOT NULL)
    AND (status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT supplier_returns_money CHECK (subtotal >= 0 AND tax_total >= 0 AND grand_total = subtotal + tax_total AND base_grand_total >= 0
    AND exchange_rate > 0 AND applied_amount >= 0 AND applied_amount <= grand_total AND currency ~ '^[A-Z]{3}$' AND base_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT supplier_returns_text CHECK (char_length(notes) <= 1000 AND jsonb_typeof(seller) = 'object' AND jsonb_typeof(supplier) = 'object'
    AND pg_column_size(seller) <= 4096 AND pg_column_size(supplier) <= 8192)
);
CREATE INDEX supplier_returns_tenant_status_idx ON public.supplier_returns (tenant_id, status, created_at DESC);
CREATE INDEX supplier_returns_tenant_supplier_idx ON public.supplier_returns (tenant_id, supplier_id, created_at DESC);
CREATE INDEX supplier_returns_tenant_po_idx ON public.supplier_returns (tenant_id, purchase_order_id) WHERE purchase_order_id IS NOT NULL;
CREATE INDEX supplier_returns_tenant_credit_idx ON public.supplier_returns (tenant_id, supplier_id) WHERE status = 'issued' AND credit_amount > 0;

CREATE TABLE public.supplier_return_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  supplier_return_id uuid NOT NULL,
  line_no integer NOT NULL,
  product_id uuid NOT NULL,
  batch_id uuid,
  sku text NOT NULL,
  name text NOT NULL,
  hsn_sac text,
  uom text NOT NULL,
  batch_number text,
  expiry_date date,
  source_bucket text NOT NULL,
  quantity numeric(14, 4) NOT NULL,
  unit_cost numeric(14, 4) NOT NULL,
  tax_rate numeric(7, 4) NOT NULL DEFAULT 0,
  line_subtotal numeric(14, 4) NOT NULL,
  tax_amount numeric(14, 4) NOT NULL,
  line_total numeric(14, 4) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_return_items_line_key UNIQUE (tenant_id, supplier_return_id, line_no),
  CONSTRAINT supplier_return_items_stock_key UNIQUE NULLS NOT DISTINCT (tenant_id, supplier_return_id, product_id, batch_id, source_bucket),
  CONSTRAINT supplier_return_items_return_fkey FOREIGN KEY (tenant_id, supplier_return_id) REFERENCES public.supplier_returns (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT supplier_return_items_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT supplier_return_items_batch_fkey FOREIGN KEY (tenant_id, batch_id) REFERENCES public.stock_batches (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT supplier_return_items_bucket_check CHECK (source_bucket IN ('available', 'damaged')),
  CONSTRAINT supplier_return_items_money CHECK (quantity > 0 AND unit_cost >= 0 AND tax_rate BETWEEN 0 AND 100 AND line_subtotal >= 0 AND tax_amount >= 0
    AND line_total = line_subtotal + tax_amount)
);
CREATE INDEX supplier_return_items_tenant_product_idx ON public.supplier_return_items (tenant_id, product_id);

-- Issued and cancelled debit notes never change again, whoever writes.
CREATE FUNCTION app.tg_supplier_return_final()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'an issued debit note cannot change' USING ERRCODE = 'OM059', DETAIL = 'not_draft';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER supplier_returns_10_final BEFORE UPDATE ON public.supplier_returns FOR EACH ROW EXECUTE FUNCTION app.tg_supplier_return_final();

ALTER TABLE public.stock_ledger DROP CONSTRAINT stock_ledger_movement_type_check;
ALTER TABLE public.stock_ledger ADD CONSTRAINT stock_ledger_movement_type_check CHECK (movement_type IN (
  'opening', 'receipt', 'adjustment', 'bucket_move', 'transfer_out', 'transfer_in', 'transfer_receive', 'transfer_cancel',
  'return', 'reservation', 'sale', 'release', 'sale_reversal', 'purchase_receipt', 'stock_count', 'supplier_return'));
ALTER TABLE public.stock_operations DROP CONSTRAINT stock_operations_type_check;
ALTER TABLE public.stock_operations ADD CONSTRAINT stock_operations_type_check CHECK (op_type IN (
  'adjustment', 'bucket_move', 'transfer_dispatch', 'transfer_receive', 'transfer_cancel', 'return', 'order_reserve',
  'order_release', 'order_fulfil', 'order_return', 'order_unfulfil', 'pos_sale', 'credit_note_return', 'quote_reserve',
  'quote_release', 'po_receive', 'stock_count', 'supplier_return'));
SELECT app.p38_patch('app.stock_assert_plan_used(uuid, uuid)'::regprocedure,
  '''transfer_dispatch'', ''bucket_move'')', '''transfer_dispatch'', ''bucket_move'', ''supplier_return'')');
-- Goods graded at the returns desk are in hand, like a parcel on the RTO desk: staff read the batch off the pack.
SELECT app.p38_patch(p.oid::regprocedure, 'v_op.request ? ''shipment_id''', 'v_op.request ?| ARRAY[''shipment_id'', ''return_request_id'']')
FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname = 'stock_split_batches';

-- What a purchase order still owes is lowered by the debit notes applied to it.
SELECT app.p38_patch('app.rpc_supplier_payment(jsonb, text)'::regprocedure,
  'v_po.received_total) - v_po.amount_paid;', 'v_po.received_total) - v_po.amount_paid - v_po.amount_debited;');
SELECT app.p38_patch('app.rpc_po_transition(uuid, text, text, timestamptz)'::regprocedure,
  'v_po.amount_paid > v_po.received_total', 'v_po.amount_paid + v_po.amount_debited > v_po.received_total');

-- ===========================================================================
-- D. UPI details, reminders
-- ===========================================================================
ALTER TABLE public.tenants
  ADD COLUMN upi_id text,
  ADD COLUMN upi_payee_name text,
  ADD CONSTRAINT tenants_upi_id_format CHECK (upi_id IS NULL OR upi_id ~ '^[a-zA-Z0-9._-]{2,255}@[a-zA-Z]{2,64}$'),
  ADD CONSTRAINT tenants_upi_payee_name_format CHECK (upi_payee_name IS NULL OR (upi_payee_name = btrim(upi_payee_name) AND upi_payee_name ~ '^[[:print:]]{1,99}$'));
GRANT UPDATE (upi_id, upi_payee_name) ON public.tenants TO app_runtime;
GRANT SELECT (upi_id, upi_payee_name) ON public.tenants TO ledger_writer;
-- Buyers pay to this ID, so support staff inside a workspace can't change it, as for credentials and alert targets.
CREATE TRIGGER tenants_01_impersonation BEFORE UPDATE ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION app.tg_block_impersonation('upi_id', 'upi_payee_name');

-- Off until the workspace turns it on: these e-mails go to its customers.
ALTER TABLE public.notification_settings ADD COLUMN payment_reminders_enabled boolean NOT NULL DEFAULT false;
GRANT INSERT (payment_reminders_enabled), UPDATE (payment_reminders_enabled) ON public.notification_settings TO app_runtime;

CREATE TABLE public.invoice_payment_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL,
  channel text NOT NULL,
  trigger_source text NOT NULL,
  -- reserved = written before the send, so a crash can never lead to a second e-mail inside the cooldown.
  status text NOT NULL DEFAULT 'reserved',
  recipient_masked text,
  days_overdue integer NOT NULL,
  balance_due numeric(14, 4) NOT NULL,
  currency char(3) NOT NULL,
  provider_message_id text,
  error_code text,
  sent_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT invoice_payment_reminders_invoice_fkey FOREIGN KEY (tenant_id, invoice_id) REFERENCES public.invoices (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT invoice_payment_reminders_channel_check CHECK (channel IN ('email', 'whatsapp_link')),
  CONSTRAINT invoice_payment_reminders_trigger_check CHECK (trigger_source IN ('manual', 'scheduled')),
  CONSTRAINT invoice_payment_reminders_status_check CHECK (status IN ('reserved', 'sent', 'stubbed', 'failed')),
  CONSTRAINT invoice_payment_reminders_shape CHECK (days_overdue > 0 AND balance_due > 0 AND char_length(recipient_masked) <= 120
    AND char_length(provider_message_id) <= 120 AND error_code ~ '^[a-zA-Z0-9_.:-]{1,60}$')
);
CREATE INDEX invoice_payment_reminders_invoice_idx ON public.invoice_payment_reminders (tenant_id, invoice_id, sent_at DESC);
CREATE INDEX invoice_payment_reminders_sent_idx ON public.invoice_payment_reminders (sent_at) WHERE channel = 'email';

-- ===========================================================================
-- Guards, row security, number series, history
-- ===========================================================================
CREATE TRIGGER return_requests_05_guard BEFORE INSERT OR UPDATE ON public.return_requests
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('order_id=orders', 'warehouse_id=warehouses', 'replacement_order_id=orders', 'credit_note_id=credit_notes');
CREATE TRIGGER return_request_items_05_guard BEFORE INSERT OR UPDATE ON public.return_request_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('return_request_id=return_requests', 'order_item_id=order_items', 'product_id=products',
    'component_product_id=products', 'batch_id=stock_batches');
CREATE TRIGGER marketplace_claims_05_guard BEFORE INSERT OR UPDATE ON public.marketplace_claims
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('return_request_id=return_requests', 'order_id=orders');
CREATE TRIGGER supplier_returns_05_guard BEFORE INSERT OR UPDATE ON public.supplier_returns
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('supplier_id=suppliers', 'purchase_order_id=purchase_orders', 'warehouse_id=warehouses');
CREATE TRIGGER supplier_return_items_05_guard BEFORE INSERT OR UPDATE ON public.supplier_return_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('supplier_return_id=supplier_returns', 'product_id=products', 'batch_id=stock_batches');
CREATE TRIGGER invoice_payment_reminders_05_guard BEFORE INSERT OR UPDATE ON public.invoice_payment_reminders
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('invoice_id=invoices');
CREATE TRIGGER return_requests_updated_at BEFORE UPDATE ON public.return_requests FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER return_request_items_updated_at BEFORE UPDATE ON public.return_request_items FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER marketplace_claims_updated_at BEFORE UPDATE ON public.marketplace_claims FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER supplier_returns_updated_at BEFORE UPDATE ON public.supplier_returns FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DO $$
DECLARE
  t text;
  v_scope text;
BEGIN
  FOREACH t IN ARRAY ARRAY['return_requests', 'return_request_items', 'marketplace_claims', 'supplier_returns', 'supplier_return_items', 'invoice_payment_reminders'] LOOP
    -- A sales rep sees the returns of the orders they can see (orders_read_scope applies inside the subquery).
    v_scope := CASE t
      WHEN 'return_requests' THEN '(SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'', ''warehouse_staff'', ''viewer'')
        OR EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = return_requests.tenant_id AND o.id = return_requests.order_id)'
      WHEN 'return_request_items' THEN '(SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'', ''warehouse_staff'', ''viewer'')
        OR EXISTS (SELECT 1 FROM public.return_requests r WHERE r.tenant_id = return_request_items.tenant_id AND r.id = return_request_items.return_request_id)'
      WHEN 'marketplace_claims' THEN '(SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'', ''viewer'')'
      ELSE '(SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'')' END;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker', t);
    EXECUTE format('CREATE POLICY %I ON public.%I USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime USING (%s)', t || '_read_scope', t, v_scope);
    EXECUTE format('GRANT SELECT, INSERT ON public.%I TO ledger_writer', t);
    IF t <> 'return_request_items' THEN
      EXECUTE format('GRANT SELECT ON public.%I TO app_runtime', t);
    END IF;
  END LOOP;
END $$;
-- Every role shares app_runtime, so refund amounts are not granted at all: app.return_request_money checks the role.
GRANT SELECT (id, tenant_id, return_request_id, order_item_id, product_id, component_product_id, batch_id, requested_qty, received_good_qty,
  received_damaged_qty, notes, created_at, updated_at) ON public.return_request_items TO app_runtime;
GRANT UPDATE (status, resolution_type, decision_reason, replacement_order_id, credit_note_id, approved_by, resolved_at, updated_at) ON public.return_requests TO ledger_writer;
GRANT UPDATE (batch_id, received_good_qty, received_damaged_qty, updated_at) ON public.return_request_items TO ledger_writer;
GRANT UPDATE (claim_reference, claim_status, claimed_amount, reimbursed_amount, evidence_notes, submitted_at, resolved_at, updated_at) ON public.marketplace_claims TO ledger_writer;
GRANT UPDATE (debit_note_number, status, subtotal, tax_total, grand_total, base_grand_total, applied_amount, seller, supplier, issued_by, issued_at, cancelled_at, updated_at)
  ON public.supplier_returns TO ledger_writer;
GRANT UPDATE (status, provider_message_id, error_code, finished_at) ON public.invoice_payment_reminders TO ledger_writer;
-- The queue worker has no session: it reaches reminders through the functions in section H only.
CREATE POLICY invoice_payment_reminders_ledger_worker ON public.invoice_payment_reminders TO ledger_writer
  USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)));

SELECT app.p38_patch('app.document_series_default_prefix(text)'::regprocedure,
  'WHEN ''pick_list'' THEN ''PL-''', E'WHEN ''pick_list'' THEN ''PL-''\n    WHEN ''return_request'' THEN ''RET-''\n    WHEN ''debit_note'' THEN ''DN-''');
SELECT app.p38_patch('app.document_series_prefix_taken(uuid, text, text)'::regprocedure,
  '''stock_count'', ''pick_list''])', '''stock_count'', ''pick_list'', ''return_request'', ''debit_note''])');
-- Refund and claim entries carry money, so warehouse staff get no history of the returns desk.
SELECT app.p38_patch('app.can_read_entity_history(text, text)'::regprocedure,
  '''stock_count'', ''pick_list'', ''order_import''', '''stock_count'', ''pick_list'', ''order_import'', ''return_request'', ''marketplace_claim'', ''payment_refund'', ''supplier_return''');

-- ===========================================================================
-- E. Returns desk
-- ===========================================================================
-- Units of an order line (or of one product in a combo line) that can still be asked back:
-- shipped, minus returned at any desk, minus what open requests still wait for.
CREATE FUNCTION app.return_open_qty(p_tenant uuid, p_item uuid, p_component uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN p_component IS NULL THEN i.fulfilled_qty - i.returned_qty
              ELSE (SELECT pg_catalog.round(i.fulfilled_qty * c.qty_per_bundle, 4) - c.returned_qty FROM public.order_item_components c
                    WHERE c.tenant_id = p_tenant AND c.order_item_id = p_item AND c.component_product_id = p_component) END
       - coalesce((SELECT sum(x.requested_qty - x.received_good_qty - x.received_damaged_qty)
                   FROM public.return_request_items x JOIN public.return_requests r ON r.tenant_id = x.tenant_id AND r.id = x.return_request_id
                   WHERE x.tenant_id = p_tenant AND x.order_item_id = p_item AND x.component_product_id IS NOT DISTINCT FROM p_component
                     AND r.status IN ('requested', 'received')), 0)
  FROM public.order_items i WHERE i.tenant_id = p_tenant AND i.id = p_item;
$$;

-- A parcel on its way back belongs to the RTO desk; receiving it here as well would count it twice.
CREATE FUNCTION app.return_assert_order(p_tenant uuid, p_order uuid, p_status text)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
  IF p_status NOT IN ('shipped', 'delivered', 'return_rto') THEN
    RAISE EXCEPTION 'order has not shipped' USING ERRCODE = 'OM049', DETAIL = 'order_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.shipments s WHERE s.tenant_id = p_tenant AND s.order_id = p_order AND s.status IN ('rto_in_transit', 'rto_delivered')) THEN
    RAISE EXCEPTION 'receive this parcel on the RTO desk' USING ERRCODE = 'OM057', DETAIL = 'rto_in_progress';
  END IF;
END;
$$;

CREATE FUNCTION app.rpc_return_create(p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_prior jsonb;
  v_o record;
  v_e jsonb;
  v_item record;
  v_comp record;
  v_qty numeric;
  v_component uuid;
  v_rows jsonb := '{}'::jsonb;
  v_k text;
  v_r record;
  v_value numeric;
  v_count integer;
  v_share numeric;
  v_id uuid;
  v_number text;
  v_units numeric := 0;
  v_result jsonb;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'sales_rep']);
  v_prior := app.doc_begin(v_tenant, 'return_create', p_key, p);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT o.id, o.status, o.source, o.channel, o.warehouse_id, o.b2b_account_id, o.manual_store_id, o.currency, o.created_by INTO v_o
  FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = (p->>'order_id')::uuid AND o.deleted_at IS NULL FOR UPDATE;
  -- A sales rep gets the same answer for someone else's order as for one that does not exist.
  IF NOT FOUND OR (v_role = 'sales_rep' AND v_o.created_by IS DISTINCT FROM app.current_app_user_id()) THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  PERFORM app.return_assert_order(v_tenant, v_o.id, v_o.status);
  IF v_o.warehouse_id IS NULL THEN
    RAISE EXCEPTION 'order has no fulfilment location' USING ERRCODE = 'OM043', DETAIL = 'warehouse_id';
  END IF;
  IF pg_catalog.char_length(pg_catalog.btrim(coalesce(p->>'reason', ''))) NOT BETWEEN 3 AND 300 THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  IF jsonb_typeof(p->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'items') NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'items required' USING ERRCODE = '22023', DETAIL = 'items';
  END IF;

  FOR v_e IN SELECT e FROM jsonb_array_elements(p->'items') e LOOP
    SELECT i.id, i.product_id INTO v_item FROM public.order_items i
    WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.id = nullif(v_e->>'order_item_id', '')::uuid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'order item not found' USING ERRCODE = 'OM002', DETAIL = 'order_item_id';
    END IF;
    v_qty := app.stock_check_qty(app.json_decimal(v_e->'quantity', 'quantity'), false);
    v_component := nullif(v_e->>'component_product_id', '')::uuid;
    SELECT count(*) INTO v_count FROM public.order_item_components c WHERE c.tenant_id = v_tenant AND c.order_item_id = v_item.id
      AND (v_component IS NULL OR c.component_product_id = v_component);
    IF v_component IS NOT NULL AND v_count = 0 THEN
      RAISE EXCEPTION 'component not found' USING ERRCODE = 'OM002', DETAIL = 'component_product_id';
    END IF;
    IF v_component IS NULL AND v_count > 0 THEN
      IF v_qty <> pg_catalog.trunc(v_qty) THEN
        RAISE EXCEPTION 'bundles return in whole sets' USING ERRCODE = '22023', DETAIL = 'quantity';
      END IF;
      FOR v_comp IN SELECT c.component_product_id, c.qty_per_bundle FROM public.order_item_components c
                    WHERE c.tenant_id = v_tenant AND c.order_item_id = v_item.id LOOP
        v_k := v_item.id::text || '|' || v_comp.component_product_id::text;
        v_rows := v_rows || jsonb_build_object(v_k, coalesce((v_rows->>v_k)::numeric, 0) + pg_catalog.round(v_qty * v_comp.qty_per_bundle, 4));
      END LOOP;
    ELSE
      v_k := v_item.id::text || '|' || coalesce(v_component::text, '');
      v_rows := v_rows || jsonb_build_object(v_k, coalesce((v_rows->>v_k)::numeric, 0) + v_qty);
    END IF;
  END LOOP;

  v_number := app.doc_next_number(v_tenant, 'return_request');
  INSERT INTO public.return_requests (tenant_id, return_number, order_id, warehouse_id, source, reason, notes, created_by)
  VALUES (v_tenant, v_number, v_o.id, v_o.warehouse_id,
          CASE WHEN v_o.source = 'pos' THEN 'pos'
               WHEN v_o.source = 'marketplace' OR v_o.manual_store_id IS NOT NULL OR v_o.channel NOT IN ('manual', 'crm_direct', 'b2b_wholesale', 'offline_pos') THEN 'marketplace'
               WHEN v_o.b2b_account_id IS NOT NULL THEN 'b2b' ELSE 'customer' END,
          pg_catalog.btrim(p->>'reason'), nullif(pg_catalog.btrim(p->>'notes'), ''), app.current_app_user_id())
  RETURNING id INTO v_id;

  FOR v_r IN
    SELECT pg_catalog.split_part(e.key, '|', 1)::uuid AS item_id, nullif(pg_catalog.split_part(e.key, '|', 2), '')::uuid AS component, e.value::numeric AS qty,
           i.product_id, i.quantity, i.line_total
    FROM jsonb_each_text(v_rows) e JOIN public.order_items i ON i.tenant_id = v_tenant AND i.id = pg_catalog.split_part(e.key, '|', 1)::uuid
    ORDER BY i.line_no, 2
  LOOP
    -- The new request has no rows for this line yet, so it does not count against itself.
    IF v_r.qty > app.return_open_qty(v_tenant, v_r.item_id, v_r.component) THEN
      RAISE EXCEPTION 'return exceeds shipped quantity' USING ERRCODE = 'OM049', DETAIL = 'quantity';
    END IF;
    v_share := 1;
    IF v_r.component IS NOT NULL THEN
      -- The set price is shared out by list price, or by units when a product has none.
      SELECT CASE WHEN bool_and(coalesce(pr.selling_price, 0) > 0)
                  THEN max(pr.selling_price) FILTER (WHERE c.component_product_id = v_r.component) / sum(pr.selling_price * c.qty_per_bundle)
                  ELSE 1 / sum(c.qty_per_bundle) END INTO v_share
      FROM public.order_item_components c JOIN public.products pr ON pr.tenant_id = c.tenant_id AND pr.id = c.component_product_id
      WHERE c.tenant_id = v_tenant AND c.order_item_id = v_r.item_id;
      v_share := least(greatest(pg_catalog.round(v_share, 12), 0.000000000001), 1);
    END IF;
    v_value := pg_catalog.round(v_r.line_total * v_share / v_r.quantity, app.currency_minor_units(v_o.currency));
    INSERT INTO public.return_request_items (tenant_id, return_request_id, order_item_id, product_id, component_product_id, requested_qty, unit_refund_amount, credit_share)
    VALUES (v_tenant, v_id, v_r.item_id, v_r.product_id, v_r.component, v_r.qty, v_value, v_share);
    v_units := v_units + v_r.qty;
  END LOOP;

  v_result := jsonb_build_object('return_request_id', v_id, 'return_number', v_number, 'order_id', v_o.id, 'status', 'requested', 'units', v_units::text);
  PERFORM app.doc_commit(v_tenant, 'return_create', p_key, p, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- p: items [{item_id, good_qty, damaged_qty}], batches [{product_id, bucket, batch_id | batch_number + expiry_date, quantity}], complete, reason.
CREATE FUNCTION app.rpc_return_receive(p_request_id uuid, p jsonb, p_expected_updated_at timestamptz, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('return_request_id', p_request_id, 'payload', p);
  v_prior jsonb;
  v_today date := app.tenant_today(app.require_tenant());
  v_order uuid;
  v_o record;
  v_rr public.return_requests;
  v_e jsonb;
  v_it record;
  v_good numeric;
  v_bad numeric;
  v_ids uuid[] := '{}';
  v_products uuid[] := '{}';
  v_keys text[] := '{}';
  v_goods numeric[] := '{}';
  v_bads numeric[] := '{}';
  v_batches jsonb;
  v_left numeric;
  v_take numeric;
  v_moved numeric := 0;
  v_avail jsonb := '{}'::jsonb;
  v_damaged jsonb := '{}'::jsonb;
  v_op record;
  v_stk text := p_key || ':ret';
  v_leg integer := 0;
  v_reason text := nullif(pg_catalog.btrim(p->>'reason'), '');
  v_remaining numeric;
  v_complete boolean;
  v_out numeric;
  v_updated timestamptz;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_prior := app.doc_begin(v_tenant, 'return_receive', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  -- The order first, as everywhere else that returns goods.
  SELECT r.order_id INTO v_order FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.id = p_request_id;
  SELECT o.id, o.status, o.source, o.channel_connection_id INTO v_o FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = v_order AND o.deleted_at IS NULL FOR UPDATE;
  SELECT r.* INTO v_rr FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.id = p_request_id FOR UPDATE;
  IF v_rr.id IS NULL OR v_o.id IS NULL THEN
    RAISE EXCEPTION 'return not found' USING ERRCODE = 'OM002', DETAIL = 'return_request_id';
  END IF;
  PERFORM app.assert_fresh(v_rr.updated_at, p_expected_updated_at);
  IF v_rr.status NOT IN ('requested', 'received') THEN
    RAISE EXCEPTION 'return cannot be received' USING ERRCODE = 'OM057', DETAIL = 'return_status';
  END IF;
  PERFORM app.return_assert_order(v_tenant, v_o.id, v_o.status);
  IF jsonb_typeof(p->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'items') > 500 THEN
    RAISE EXCEPTION 'items required' USING ERRCODE = '22023', DETAIL = 'items';
  END IF;

  FOR v_e IN SELECT e FROM jsonb_array_elements(p->'items') e LOOP
    v_good := coalesce(app.json_decimal_opt(v_e->'good_qty', 'items'), 0);
    v_bad := coalesce(app.json_decimal_opt(v_e->'damaged_qty', 'items'), 0);
    CONTINUE WHEN v_good + v_bad = 0;
    SELECT x.id, x.requested_qty - x.received_good_qty - x.received_damaged_qty AS open_qty, coalesce(x.component_product_id, x.product_id) AS product_id,
           CASE WHEN x.component_product_id IS NULL THEN x.order_item_id::text
                ELSE 'c:' || (SELECT c.id::text FROM public.order_item_components c WHERE c.tenant_id = v_tenant AND c.order_item_id = x.order_item_id
                              AND c.component_product_id = x.component_product_id) END AS stock_key
      INTO v_it
    FROM public.return_request_items x WHERE x.tenant_id = v_tenant AND x.return_request_id = v_rr.id AND x.id = nullif(v_e->>'item_id', '')::uuid
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'return line not found' USING ERRCODE = 'OM002', DETAIL = 'item_id';
    END IF;
    IF v_it.id = ANY (v_ids) THEN
      RAISE EXCEPTION 'item listed twice' USING ERRCODE = '22023', DETAIL = 'items';
    END IF;
    IF v_good < 0 OR v_bad < 0 OR v_good + v_bad > v_it.open_qty THEN
      RAISE EXCEPTION 'more than was asked back' USING ERRCODE = 'OM049', DETAIL = 'quantity';
    END IF;
    v_ids := v_ids || v_it.id;
    v_products := pg_catalog.array_append(v_products, v_it.product_id);
    v_keys := v_keys || v_it.stock_key;
    v_goods := v_goods || v_good;
    v_bads := v_bads || v_bad;
  END LOOP;
  IF cardinality(v_ids) = 0 AND NOT coalesce((p->>'complete')::boolean, false) THEN
    RAISE EXCEPTION 'nothing to receive' USING ERRCODE = '22023', DETAIL = 'items';
  END IF;

  -- Units of a batch that is past its date never go back on sale, whatever they were graded.
  v_batches := app.stock_norm_batches(v_tenant, p->'batches', NULL, NULL);
  FOR v_e IN SELECT e FROM jsonb_array_elements(coalesce(v_batches, '[]'::jsonb)) e
             WHERE e->>'bucket' = 'available' AND (e->>'expiry_date')::date < v_today LOOP
    v_left := (v_e->>'quantity')::numeric;
    v_moved := v_moved + v_left;
    FOR i IN 1 .. cardinality(v_ids) LOOP
      CONTINUE WHEN v_products[i] IS DISTINCT FROM (v_e->>'product_id')::uuid;
      v_take := least(v_left, v_goods[i]);
      v_goods[i] := v_goods[i] - v_take;
      v_bads[i] := v_bads[i] + v_take;
      v_left := v_left - v_take;
    END LOOP;
    IF v_left > 0 THEN
      RAISE EXCEPTION 'batch quantities do not match' USING ERRCODE = 'OM038', DETAIL = 'batch_quantity_mismatch';
    END IF;
  END LOOP;
  IF v_moved > 0 THEN
    SELECT jsonb_agg(jsonb_build_object('product_id', z.product_id, 'bucket', z.bucket, 'batch_number', z.batch_number, 'expiry_date', z.expiry_date,
             'mfg_date', z.mfg_date, 'quantity', z.quantity::numeric(14, 4)::text) ORDER BY z.product_id, z.bucket, z.expiry_date, z.batch_number) INTO v_batches
    FROM (
      SELECT e->>'product_id' AS product_id, CASE WHEN (e->>'expiry_date')::date < v_today THEN 'damaged' ELSE e->>'bucket' END AS bucket,
             min(e->>'batch_number') AS batch_number, e->>'expiry_date' AS expiry_date, max(e->>'mfg_date') AS mfg_date, sum((e->>'quantity')::numeric) AS quantity
      FROM jsonb_array_elements(v_batches) e GROUP BY 1, 2, pg_catalog.lower(e->>'batch_number'), 4) z;
  END IF;

  FOR i IN 1 .. cardinality(v_ids) LOOP
    IF v_goods[i] > 0 THEN v_avail := v_avail || jsonb_build_object(v_keys[i], v_goods[i]); END IF;
    IF v_bads[i] > 0 THEN v_damaged := v_damaged || jsonb_build_object(v_keys[i], v_bads[i]); END IF;
  END LOOP;
  IF cardinality(v_ids) > 0 THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_return', v_stk,
      jsonb_build_object('return_request_id', v_rr.id, 'available', v_avail, 'damaged', v_damaged) || app.stock_batches_key(v_batches),
      pg_catalog.left('return ' || v_rr.return_number, 200), NULL);
    IF v_avail <> '{}'::jsonb THEN
      SELECT a.last_leg INTO v_leg FROM app.order_stock_apply(v_tenant, v_o.id, 'return', v_op.op_id, v_stk, v_leg, false, 'available', v_avail) a;
    END IF;
    IF v_damaged <> '{}'::jsonb THEN
      SELECT a.last_leg INTO v_leg FROM app.order_stock_apply(v_tenant, v_o.id, 'return', v_op.op_id, v_stk, v_leg, false, 'damaged', v_damaged) a;
    END IF;
    PERFORM app.stock_assert_plan_used(v_tenant, v_op.op_id);
    UPDATE public.return_request_items x SET
      received_good_qty = x.received_good_qty + n.good, received_damaged_qty = x.received_damaged_qty + n.bad,
      batch_id = (SELECT CASE WHEN count(DISTINCT l.batch_id) = 1 THEN min(l.batch_id::text)::uuid END FROM public.stock_ledger l
                  WHERE l.tenant_id = v_tenant AND l.movement_group_id = v_op.op_id AND l.product_id = coalesce(x.component_product_id, x.product_id))
    FROM unnest(v_ids, v_goods, v_bads) AS n(id, good, bad)
    WHERE x.tenant_id = v_tenant AND x.id = n.id;
  END IF;

  SELECT sum(x.requested_qty - x.received_good_qty - x.received_damaged_qty) INTO v_remaining
  FROM public.return_request_items x WHERE x.tenant_id = v_tenant AND x.return_request_id = v_rr.id;
  v_complete := v_remaining = 0 OR coalesce((p->>'complete')::boolean, false);
  IF v_complete AND v_remaining > 0 AND v_reason IS NULL THEN
    RAISE EXCEPTION 'reason required to close a short return' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  UPDATE public.return_requests r SET status = CASE WHEN v_complete THEN 'inspected' ELSE 'received' END,
    decision_reason = CASE WHEN v_remaining > 0 AND v_complete THEN pg_catalog.left(v_reason, 300) ELSE r.decision_reason END
  WHERE r.tenant_id = v_tenant AND r.id = v_rr.id RETURNING r.updated_at INTO v_updated;

  -- Everything that was shipped is back: the order is a returned order, as after a full RTO.
  SELECT coalesce(sum(CASE WHEN EXISTS (SELECT 1 FROM public.order_item_components c WHERE c.tenant_id = i.tenant_id AND c.order_item_id = i.id)
      THEN (SELECT sum(pg_catalog.round(i.fulfilled_qty * c.qty_per_bundle, 4) - c.returned_qty) FROM public.order_item_components c
            WHERE c.tenant_id = i.tenant_id AND c.order_item_id = i.id)
      ELSE i.fulfilled_qty - i.returned_qty END), 0) INTO v_out
  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id;
  IF v_out = 0 AND v_o.status IN ('shipped', 'delivered') THEN
    UPDATE public.orders o SET status = 'return_rto', returned_at = pg_catalog.now() WHERE o.tenant_id = v_tenant AND o.id = v_o.id;
    IF v_o.source = 'marketplace' AND v_o.channel_connection_id IS NOT NULL THEN
      PERFORM app.sync_enqueue_order_job(v_tenant, v_o.channel_connection_id, v_o.id, 'credit_note_fetch', 'cn-fetch:' || pg_catalog.replace(v_o.id::text, '-', ''));
    END IF;
  END IF;

  v_result := jsonb_build_object('return_request_id', v_rr.id, 'return_number', v_rr.return_number, 'order_id', v_o.id,
    'status', CASE WHEN v_complete THEN 'inspected' ELSE 'received' END, 'remaining', v_remaining::text, 'expired_moved', v_moved::text,
    'good', (SELECT coalesce(sum(g), 0)::text FROM pg_catalog.unnest(v_goods) g), 'damaged', (SELECT coalesce(sum(b), 0)::text FROM pg_catalog.unnest(v_bads) b),
    'updated_at', v_updated);
  PERFORM app.doc_commit(v_tenant, 'return_receive', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- What each invoice line gets credited for a return: received units, as a share of the line, never more than is left to credit.
CREATE FUNCTION app.return_credit_lines(p_tenant uuid, p_request uuid, p_invoice uuid)
RETURNS TABLE (invoice_item_id uuid, quantity numeric)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT ii.id, least(pg_catalog.round(sum((x.received_good_qty + x.received_damaged_qty) * x.credit_share), 4), ii.quantity - ii.credited_qty)
  FROM public.return_request_items x
  JOIN public.invoice_items ii ON ii.tenant_id = x.tenant_id AND ii.invoice_id = p_invoice AND ii.order_item_id = x.order_item_id
  WHERE x.tenant_id = p_tenant AND x.return_request_id = p_request AND x.received_good_qty + x.received_damaged_qty > 0
  GROUP BY ii.id, ii.quantity, ii.credited_qty
  HAVING least(pg_catalog.round(sum((x.received_good_qty + x.received_damaged_qty) * x.credit_share), 4), ii.quantity - ii.credited_qty) > 0;
$$;

CREATE FUNCTION app.return_invoice(p_tenant uuid, p_order uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT i.id FROM public.invoices i
  WHERE i.tenant_id = p_tenant AND i.order_id = p_order AND i.source = 'erp' AND i.invoice_type = 'tax_invoice' AND i.deleted_at IS NULL
    AND i.status IN ('issued', 'partially_paid', 'paid');
$$;

-- What resolving with a refund would do, before anyone pays the buyer. Same line arithmetic as app.rpc_credit_note_issue.
CREATE FUNCTION app.rpc_return_refund_quote(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_order uuid;
  v_i public.invoices;
  v_credit numeric;
BEGIN
  IF app.current_role() IS NULL OR app.current_role() NOT IN ('tenant_admin', 'operations_manager', 'viewer') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT r.order_id INTO v_order FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.id = p_request_id;
  SELECT i.* INTO v_i FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = app.return_invoice(v_tenant, v_order);
  IF v_i.id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(sum(CASE WHEN l.quantity = ii.quantity - ii.credited_qty
      THEN ii.line_total - (SELECT coalesce(sum(c.line_total), 0) FROM public.credit_note_items c JOIN public.credit_notes n ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                            WHERE c.tenant_id = v_tenant AND c.invoice_item_id = ii.id AND n.status = 'issued')
      ELSE pg_catalog.round((ii.taxable_value + ii.tax_amount) * l.quantity / ii.quantity, app.currency_minor_units(v_i.currency)) END), 0) INTO v_credit
  FROM app.return_credit_lines(v_tenant, p_request_id, v_i.id) l JOIN public.invoice_items ii ON ii.tenant_id = v_tenant AND ii.id = l.invoice_item_id;
  RETURN jsonb_build_object('invoice_id', v_i.id, 'invoice_number', v_i.invoice_number, 'currency', v_i.currency, 'credit_amount', v_credit::numeric(14, 4)::text,
    'refund_due', greatest(least(v_i.amount_paid - v_i.amount_refunded + v_i.amount_credited + v_credit - v_i.grand_total, v_credit), 0)::numeric(14, 4)::text);
END;
$$;

-- Refund amounts per return line: every role shares app_runtime, so the role is checked here and the column is not granted.
CREATE FUNCTION app.return_request_money(p_request_id uuid)
RETURNS TABLE (item_id uuid, unit_refund_amount numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text := app.current_role();
BEGIN
  IF v_role IS NULL OR v_role NOT IN ('tenant_admin', 'operations_manager', 'viewer', 'sales_rep') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT x.id, x.unit_refund_amount FROM public.return_request_items x
  JOIN public.return_requests r ON r.tenant_id = x.tenant_id AND r.id = x.return_request_id
  JOIN public.orders o ON o.tenant_id = r.tenant_id AND o.id = r.order_id
  WHERE x.tenant_id = v_tenant AND r.id = p_request_id AND (v_role <> 'sales_rep' OR o.created_by = app.current_app_user_id());
END;
$$;

-- Cancel (nothing arrived) or reject a return. Goods that arrived stay in stock.
CREATE FUNCTION app.rpc_return_close(p_request_id uuid, p_decision text, p_reason text, p_expected_updated_at timestamptz, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('return_request_id', p_request_id, 'decision', p_decision, 'reason', p_reason);
  v_prior jsonb;
  v_rr public.return_requests;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_decision IS NULL OR p_decision NOT IN ('cancelled', 'rejected') THEN
    RAISE EXCEPTION 'invalid decision' USING ERRCODE = '22023', DETAIL = 'decision';
  END IF;
  IF pg_catalog.char_length(pg_catalog.btrim(coalesce(p_reason, ''))) NOT BETWEEN 3 AND 300 THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'return_close', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT r.* INTO v_rr FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'return not found' USING ERRCODE = 'OM002', DETAIL = 'return_request_id';
  END IF;
  PERFORM app.assert_fresh(v_rr.updated_at, p_expected_updated_at);
  IF NOT (v_rr.status = 'requested' OR (p_decision = 'rejected' AND v_rr.status IN ('received', 'inspected'))) THEN
    RAISE EXCEPTION 'return cannot be closed' USING ERRCODE = 'OM057', DETAIL = 'return_status';
  END IF;
  UPDATE public.return_requests r SET status = p_decision, decision_reason = pg_catalog.btrim(p_reason), approved_by = app.current_app_user_id(), resolved_at = pg_catalog.now()
  WHERE r.tenant_id = v_tenant AND r.id = v_rr.id;
  v_result := jsonb_build_object('return_request_id', v_rr.id, 'return_number', v_rr.return_number, 'old_status', v_rr.status, 'status', p_decision);
  PERFORM app.doc_commit(v_tenant, 'return_close', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- ===========================================================================
-- F. Refunds
-- ===========================================================================
-- Pays back money the buyer is owed on an invoice. The caller holds the order row. p_amount NULL = all of it.
CREATE FUNCTION app.refund_post(p_tenant uuid, p_invoice uuid, p_note uuid, p_return uuid, p_method text, p_amount numeric, p_reference text, p_register uuid, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_i public.invoices;
  v_s record;
  v_session uuid;
  v_due numeric;
  v_amount numeric;
  v_drawer numeric;
  v_id uuid;
  v_ref text := nullif(pg_catalog.btrim(p_reference), '');
BEGIN
  IF p_method IS NULL OR p_method NOT IN ('cash', 'upi', 'card', 'bank_transfer') THEN
    RAISE EXCEPTION 'invalid refund method' USING ERRCODE = 'OM044', DETAIL = 'method';
  END IF;
  IF p_method <> 'cash' AND v_ref IS NULL THEN
    RAISE EXCEPTION 'payment reference required' USING ERRCODE = 'OM044', DETAIL = 'reference_required';
  END IF;
  IF (p_method = 'cash' AND v_ref IS NOT NULL) OR (p_method <> 'cash' AND (p_register IS NOT NULL OR v_ref !~ '^[A-Za-z0-9][A-Za-z0-9 ./_-]{3,63}$')) THEN
    RAISE EXCEPTION 'invalid refund details' USING ERRCODE = '22023', DETAIL = 'reference';
  END IF;
  -- Session before invoice, as in app.rpc_credit_note_issue.
  IF p_register IS NOT NULL THEN
    SELECT s.id, s.currency, s.opening_float INTO v_s FROM public.pos_sessions s
    WHERE s.tenant_id = p_tenant AND s.register_id = p_register AND s.status = 'open' FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'open a register session first' USING ERRCODE = 'OM048', DETAIL = 'session_closed';
    END IF;
    v_session := v_s.id;
  END IF;
  SELECT i.* INTO v_i FROM public.invoices i WHERE i.tenant_id = p_tenant AND i.id = p_invoice AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_i.source <> 'erp' OR v_i.invoice_type <> 'tax_invoice' OR v_i.status NOT IN ('issued', 'partially_paid', 'paid') THEN
    RAISE EXCEPTION 'refunds need a live tax invoice' USING ERRCODE = 'OM043', DETAIL = 'invoice_state';
  END IF;
  -- Owed to the buyer = what they paid beyond what the invoice still asks. Never more, so balance_due stays at zero.
  v_due := v_i.amount_paid - v_i.amount_refunded + v_i.amount_credited - v_i.grand_total;
  IF p_note IS NOT NULL THEN
    v_due := least(v_due, (SELECT n.amount FROM public.credit_notes n WHERE n.tenant_id = p_tenant AND n.id = p_note)
      - (SELECT coalesce(sum(x.amount), 0) FROM public.payment_refunds x WHERE x.tenant_id = p_tenant AND x.credit_note_id = p_note));
  END IF;
  IF v_due IS NULL OR v_due <= 0 THEN
    RAISE EXCEPTION 'the buyer has not overpaid' USING ERRCODE = 'OM044', DETAIL = 'nothing_to_refund';
  END IF;
  -- One bank transfer is booked once: two people noting the same UTR must not count it twice. One transfer may cover two returns, each with its own credit note.
  IF v_ref IS NOT NULL AND EXISTS (SELECT 1 FROM public.payment_refunds x WHERE x.tenant_id = p_tenant AND x.invoice_id = p_invoice AND x.method = p_method
                                   AND pg_catalog.lower(x.reference_utr) = pg_catalog.lower(v_ref)
                                   AND (p_note IS NULL OR x.credit_note_id IS NULL OR x.credit_note_id = p_note)) THEN
    RAISE EXCEPTION 'this reference is already recorded' USING ERRCODE = 'OM044', DETAIL = 'duplicate_reference';
  END IF;
  v_amount := app.assert_money(coalesce(p_amount, v_due), v_i.currency, 'amount');
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'amount must be positive' USING ERRCODE = '22023', DETAIL = 'amount';
  END IF;
  IF v_amount > v_due THEN
    RAISE EXCEPTION 'refund exceeds what the buyer is owed' USING ERRCODE = 'OM044', DETAIL = 'refund_exceeds_due';
  END IF;
  IF p_register IS NOT NULL THEN
    IF v_s.currency <> v_i.currency THEN
      RAISE EXCEPTION 'register currency differs from the invoice' USING ERRCODE = 'OM048', DETAIL = 'session_currency';
    END IF;
    SELECT v_s.opening_float
      + coalesce((SELECT sum(q.amount) FROM public.payments q WHERE q.tenant_id = p_tenant AND q.pos_session_id = v_s.id AND q.method = 'cash' AND q.status = 'completed'), 0)
      - coalesce((SELECT sum(x.amount) FROM public.payment_refunds x WHERE x.tenant_id = p_tenant AND x.pos_session_id = v_s.id), 0) INTO v_drawer;
    IF v_amount > v_drawer THEN
      RAISE EXCEPTION 'not enough cash in the register' USING ERRCODE = 'OM048', DETAIL = 'insufficient_cash';
    END IF;
  END IF;
  INSERT INTO public.payment_refunds (tenant_id, credit_note_id, invoice_id, order_id, return_request_id, pos_session_id, method, amount, currency, base_currency,
                                      exchange_rate, base_amount, reference_utr, idempotency_key, created_by)
  VALUES (p_tenant, p_note, v_i.id, v_i.order_id, p_return, v_session, p_method, v_amount, v_i.currency, v_i.base_currency,
          v_i.exchange_rate, CASE WHEN v_i.exchange_rate IS NOT NULL THEN pg_catalog.round(v_amount * v_i.exchange_rate, app.currency_minor_units(v_i.base_currency)) END,
          v_ref, p_key, app.current_app_user_id())
  RETURNING id INTO v_id;
  UPDATE public.invoices i SET amount_refunded = i.amount_refunded + v_amount WHERE i.tenant_id = p_tenant AND i.id = v_i.id;
  RETURN jsonb_build_object('refund_id', v_id, 'invoice_id', v_i.id, 'invoice_number', v_i.invoice_number, 'amount', v_amount::numeric(14, 4)::text, 'currency', v_i.currency,
    'method', p_method, 'still_owed', (v_i.amount_paid - v_i.amount_refunded + v_i.amount_credited - v_i.grand_total - v_amount)::numeric(14, 4)::text);
END;
$$;

-- p: one or more of invoice_id, credit_note_id, return_request_id, order_id (all must lead to one invoice), method, amount?, reference?, register_id?.
CREATE FUNCTION app.rpc_order_refund(p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_note uuid := nullif(p->>'credit_note_id', '')::uuid;
  v_return uuid := nullif(p->>'return_request_id', '')::uuid;
  v_order uuid := nullif(p->>'order_id', '')::uuid;
  v_invoice uuid := nullif(p->>'invoice_id', '')::uuid;
  v_rr record;
  v_cn record;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'order_refund', p_key, p);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  IF v_return IS NOT NULL THEN
    SELECT r.order_id, r.credit_note_id INTO v_rr FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.id = v_return;
    IF NOT FOUND OR (v_order IS NOT NULL AND v_order <> v_rr.order_id) THEN
      RAISE EXCEPTION 'return not found' USING ERRCODE = 'OM002', DETAIL = 'return_request_id';
    END IF;
    IF v_rr.credit_note_id IS NULL OR (v_note IS NOT NULL AND v_note <> v_rr.credit_note_id) THEN
      RAISE EXCEPTION 'resolve the return with a refund first' USING ERRCODE = 'OM057', DETAIL = 'return_status';
    END IF;
    v_order := v_rr.order_id;
    v_note := v_rr.credit_note_id;
  END IF;
  IF v_note IS NOT NULL THEN
    SELECT n.invoice_id INTO v_cn FROM public.credit_notes n WHERE n.tenant_id = v_tenant AND n.id = v_note AND n.source = 'erp' AND n.status = 'issued';
    IF NOT FOUND OR v_cn.invoice_id IS NULL OR (v_invoice IS NOT NULL AND v_invoice <> v_cn.invoice_id) THEN
      RAISE EXCEPTION 'credit note not found' USING ERRCODE = 'OM002', DETAIL = 'credit_note_id';
    END IF;
    v_invoice := v_cn.invoice_id;
  END IF;
  IF v_invoice IS NULL AND v_order IS NOT NULL THEN
    v_invoice := app.return_invoice(v_tenant, v_order);
    IF v_invoice IS NULL THEN
      IF EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = v_order) THEN
        RAISE EXCEPTION 'the order has no invoice' USING ERRCODE = 'OM057', DETAIL = 'invoice_required';
      END IF;
      RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
    END IF;
  END IF;
  -- The order row before the invoice, as in every other function that moves money on it.
  PERFORM 1 FROM public.orders o WHERE o.tenant_id = v_tenant
    AND o.id = (SELECT i.order_id FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = v_invoice) FOR UPDATE;
  IF v_order IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = v_invoice AND i.order_id = v_order) THEN
    RAISE EXCEPTION 'invoice not found for this order' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  v_result := app.refund_post(v_tenant, v_invoice, v_note, v_return, p->>'method',
    CASE WHEN p->>'amount' IS NOT NULL THEN app.json_decimal(p->'amount', 'amount') END, p->>'reference', nullif(p->>'register_id', '')::uuid, p_key);
  PERFORM app.doc_commit(v_tenant, 'order_refund', p_key, p, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- p: resolution refund | exchange | marketplace_claim, plus the fields of that resolution.
CREATE FUNCTION app.rpc_return_resolve(p_request_id uuid, p jsonb, p_expected_updated_at timestamptz, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('return_request_id', p_request_id, 'payload', p);
  v_kind text := p->>'resolution';
  v_prior jsonb;
  v_order uuid;
  v_o public.orders;
  v_rr public.return_requests;
  v_units numeric;
  v_invoice uuid;
  v_note uuid := nullif(p->>'credit_note_id', '')::uuid;
  v_lines jsonb;
  v_cn record;
  v_due numeric;
  v_refund jsonb;
  v_out jsonb := '[]'::jsonb;
  v_allowed numeric;
  v_asked numeric;
  v_minor integer;
  v_gross numeric;
  v_disc numeric := 0;
  v_l record;
  v_new record;
  v_claim uuid;
  v_amount numeric;
  v_ref text;
  v_status text := 'resolved';
  v_result jsonb := '{}'::jsonb;
  v_updated timestamptz;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF v_kind IS NULL OR v_kind NOT IN ('refund', 'exchange', 'marketplace_claim') THEN
    RAISE EXCEPTION 'invalid resolution' USING ERRCODE = '22023', DETAIL = 'resolution';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'return_resolve', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT r.order_id INTO v_order FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.id = p_request_id;
  SELECT o.* INTO v_o FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = v_order AND o.deleted_at IS NULL FOR UPDATE;
  SELECT r.* INTO v_rr FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.id = p_request_id FOR UPDATE;
  IF v_rr.id IS NULL OR v_o.id IS NULL THEN
    RAISE EXCEPTION 'return not found' USING ERRCODE = 'OM002', DETAIL = 'return_request_id';
  END IF;
  PERFORM app.assert_fresh(v_rr.updated_at, p_expected_updated_at);
  IF v_rr.status <> 'inspected' THEN
    RAISE EXCEPTION 'grade the goods first' USING ERRCODE = 'OM057', DETAIL = 'return_status';
  END IF;
  SELECT sum(x.received_good_qty + x.received_damaged_qty) INTO v_units FROM public.return_request_items x WHERE x.tenant_id = v_tenant AND x.return_request_id = v_rr.id;
  IF v_units = 0 AND v_kind <> 'marketplace_claim' THEN
    RAISE EXCEPTION 'nothing came back' USING ERRCODE = 'OM057', DETAIL = 'nothing_received';
  END IF;

  IF v_kind = 'refund' THEN
    -- The register before the number series and the invoice: another refund may hold it while it waits for them.
    IF nullif(p->>'register_id', '') IS NOT NULL THEN
      PERFORM 1 FROM public.pos_sessions s WHERE s.tenant_id = v_tenant AND s.register_id = (p->>'register_id')::uuid AND s.status = 'open' FOR UPDATE;
    END IF;
    v_invoice := app.return_invoice(v_tenant, v_o.id);
    IF v_invoice IS NULL THEN
      -- A marketplace pays its buyer back itself; there is nothing to pay or credit here.
      IF v_rr.source <> 'marketplace' THEN
        RAISE EXCEPTION 'issue the invoice first' USING ERRCODE = 'OM057', DETAIL = 'invoice_required';
      END IF;
      IF p->>'method' IS NOT NULL OR v_note IS NOT NULL THEN
        RAISE EXCEPTION 'the marketplace pays this buyer' USING ERRCODE = 'OM044', DETAIL = 'nothing_to_refund';
      END IF;
    ELSE
      IF v_note IS NOT NULL THEN
        PERFORM 1 FROM public.credit_notes n WHERE n.tenant_id = v_tenant AND n.id = v_note AND n.invoice_id = v_invoice AND n.source = 'erp' AND n.status = 'issued';
        IF NOT FOUND THEN
          RAISE EXCEPTION 'credit note not found for this order' USING ERRCODE = 'OM002', DETAIL = 'credit_note_id';
        END IF;
        IF EXISTS (SELECT 1 FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.credit_note_id = v_note) THEN
          RAISE EXCEPTION 'credit note belongs to another return' USING ERRCODE = 'OM057', DETAIL = 'credit_note_used';
        END IF;
      ELSE
        SELECT jsonb_agg(jsonb_build_object('invoice_item_id', l.invoice_item_id, 'quantity', l.quantity::text) ORDER BY l.invoice_item_id) INTO v_lines
        FROM app.return_credit_lines(v_tenant, v_rr.id, v_invoice) l;
        IF v_lines IS NULL THEN
          RAISE EXCEPTION 'these goods are already credited' USING ERRCODE = 'OM057', DETAIL = 'already_credited';
        END IF;
        SELECT * INTO v_cn FROM app.rpc_credit_note_issue(v_invoice, v_lines, pg_catalog.left('Return ' || v_rr.return_number || ': ' || v_rr.reason, 300), NULL, p_key || ':cn', NULL);
        v_note := v_cn.credit_note_id;
      END IF;
      SELECT least(i.amount_paid - i.amount_refunded + i.amount_credited - i.grand_total,
                   n.amount - (SELECT coalesce(sum(x.amount), 0) FROM public.payment_refunds x WHERE x.tenant_id = v_tenant AND x.credit_note_id = n.id)) INTO v_due
      FROM public.invoices i JOIN public.credit_notes n ON n.tenant_id = i.tenant_id AND n.id = v_note WHERE i.tenant_id = v_tenant AND i.id = v_invoice;
      IF v_due > 0 AND p->>'method' IS NULL THEN
        RAISE EXCEPTION 'say how the buyer was paid back' USING ERRCODE = 'OM044', DETAIL = 'method_required';
      END IF;
      IF p->>'method' IS NOT NULL THEN
        v_refund := app.refund_post(v_tenant, v_invoice, v_note, v_rr.id, p->>'method',
          CASE WHEN p->>'amount' IS NOT NULL THEN app.json_decimal(p->'amount', 'amount') END, p->>'reference', nullif(p->>'register_id', '')::uuid, p_key || ':rf');
      END IF;
      v_result := (SELECT jsonb_build_object('credit_note_id', n.id, 'credit_number', n.credit_number, 'credit_amount', n.amount::text, 'currency', n.currency)
                   FROM public.credit_notes n WHERE n.tenant_id = v_tenant AND n.id = v_note)
        || jsonb_build_object('refund', v_refund);
    END IF;

  ELSIF v_kind = 'exchange' THEN
    -- Goods that were already credited were paid back: they cannot be replaced for free as well. Units exchanged on earlier returns count too.
    -- The tolerance is for combo shares, which are rounded each time they are credited.
    v_invoice := app.return_invoice(v_tenant, v_o.id);
    IF v_invoice IS NOT NULL THEN
      PERFORM 1 FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = v_invoice FOR UPDATE;
      IF EXISTS (SELECT 1 FROM public.return_request_items x
                 JOIN public.invoice_items ii ON ii.tenant_id = x.tenant_id AND ii.invoice_id = v_invoice AND ii.order_item_id = x.order_item_id
                 JOIN public.return_requests h ON h.tenant_id = x.tenant_id AND h.id = x.return_request_id
                 WHERE x.tenant_id = v_tenant AND h.order_id = v_o.id AND (h.id = v_rr.id OR (h.status = 'resolved' AND h.resolution_type = 'exchange'))
                 GROUP BY ii.id, ii.quantity, ii.credited_qty
                 HAVING sum((x.received_good_qty + x.received_damaged_qty) * x.credit_share) > ii.quantity - ii.credited_qty + 0.001
                    AND sum(x.received_good_qty + x.received_damaged_qty) FILTER (WHERE x.return_request_id = v_rr.id) > 0) THEN
        RAISE EXCEPTION 'these goods are already credited' USING ERRCODE = 'OM057', DETAIL = 'already_credited';
      END IF;
    END IF;
    -- Whole sets go out as the combo, loose products as themselves.
    WITH got AS (
      SELECT x.order_item_id, x.product_id, x.component_product_id, x.received_good_qty + x.received_damaged_qty AS qty,
             (SELECT c.qty_per_bundle FROM public.order_item_components c WHERE c.tenant_id = v_tenant AND c.order_item_id = x.order_item_id
                AND c.component_product_id = x.component_product_id) AS factor
      FROM public.return_request_items x WHERE x.tenant_id = v_tenant AND x.return_request_id = v_rr.id
    ), sets AS (
      SELECT g.order_item_id, g.product_id,
             CASE WHEN count(*) = (SELECT count(*) FROM public.order_item_components c WHERE c.tenant_id = v_tenant AND c.order_item_id = g.order_item_id)
                  THEN min(pg_catalog.trunc(g.qty / g.factor)) ELSE 0 END AS n
      FROM got g WHERE g.component_product_id IS NOT NULL GROUP BY 1, 2
    ), units AS (
      SELECT g.product_id, g.qty FROM got g WHERE g.component_product_id IS NULL
      UNION ALL SELECT s.product_id, s.n FROM sets s
      UNION ALL SELECT g.component_product_id, g.qty - pg_catalog.round(s.n * g.factor, 4) FROM got g JOIN sets s USING (order_item_id) WHERE g.component_product_id IS NOT NULL
    )
    SELECT jsonb_agg(jsonb_build_object('product_id', u.product_id, 'quantity', u.qty)), sum(u.qty) INTO v_lines, v_allowed
    FROM (SELECT units.product_id, sum(units.qty) AS qty FROM units WHERE units.qty > 0 GROUP BY 1) u;
    IF jsonb_typeof(p->'lines') = 'array' AND jsonb_array_length(p->'lines') > 0 THEN
      SELECT jsonb_agg(jsonb_build_object('product_id', z.product_id, 'quantity', z.qty)), sum(z.qty) INTO v_lines, v_asked
      FROM (SELECT (e->>'product_id')::uuid AS product_id, sum(app.stock_check_qty(app.json_decimal(e->'quantity', 'quantity'), false)) AS qty
            FROM jsonb_array_elements(p->'lines') e GROUP BY 1) z;
      IF v_asked > v_allowed THEN
        RAISE EXCEPTION 'more units than came back' USING ERRCODE = 'OM057', DETAIL = 'exchange_exceeds_return';
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_lines) e WHERE e->>'product_id' IS NULL) THEN
      RAISE EXCEPTION 'choose a product to send' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    v_minor := app.currency_minor_units(v_o.currency);
    -- The buyer paid on the first order: list price, fully discounted, so nothing is charged or taxed twice.
    FOR v_l IN SELECT (e->>'product_id')::uuid AS product_id, (e->>'quantity')::numeric AS qty, coalesce(pr.selling_price, 0) AS price
               FROM jsonb_array_elements(v_lines) e LEFT JOIN public.products pr ON pr.tenant_id = v_tenant AND pr.id = (e->>'product_id')::uuid ORDER BY 1 LOOP
      v_gross := pg_catalog.round(v_l.qty * v_l.price, v_minor);
      v_disc := v_disc + v_gross;
      v_out := v_out || jsonb_build_array(jsonb_build_object('product_id', v_l.product_id, 'quantity', v_l.qty::text,
        'unit_price', v_l.price::text, 'discount', v_gross::text, 'taxable_value', '0', 'tax_rate', '0', 'tax_amount', '0', 'line_total', '0', 'tax_components', '[]'::jsonb));
    END LOOP;
    SELECT * INTO v_new FROM app.order_create_core(jsonb_strip_nulls(jsonb_build_object(
      'channel', CASE WHEN v_o.b2b_account_id IS NOT NULL THEN 'b2b_wholesale' WHEN v_o.channel = 'crm_direct' THEN 'crm_direct' ELSE 'manual' END,
      'confirm', true, 'payment_type', 'prepaid', 'warehouse_id', coalesce(nullif(p->>'warehouse_id', '')::uuid, v_o.warehouse_id), 'b2b_account_id', v_o.b2b_account_id,
      'currency', v_o.currency, 'tax_profile_id', v_o.tax_profile_id, 'place_of_supply', v_o.place_of_supply, 'supply_type', v_o.supply_type,
      'customer', jsonb_build_object('name', v_o.customer_name, 'phone', v_o.customer_phone, 'email', v_o.customer_email, 'tax_id', v_o.customer_tax_id),
      'billing_address', v_o.billing_address, 'shipping_address', v_o.shipping_address,
      'notes', 'Replacement for return ' || v_rr.return_number, 'lines', v_out,
      'totals', jsonb_build_object('subtotal', '0', 'tax_total', '0', 'discount_total', v_disc::text, 'rounding_adjustment', '0', 'shipping_total', '0', 'grand_total', '0'))),
      p_key || ':xo', NULL);
    -- Nothing is due on it: no payment link, no cash on delivery.
    UPDATE public.orders o SET payment_status = 'paid', metadata = o.metadata || jsonb_build_object('exchange_return_id', v_rr.id, 'exchange_order_id', v_o.id)
    WHERE o.tenant_id = v_tenant AND o.id = v_new.order_id;
    v_result := jsonb_build_object('replacement_order_id', v_new.order_id, 'replacement_order_number', v_new.order_number);

  ELSE
    IF v_rr.source <> 'marketplace' THEN
      RAISE EXCEPTION 'only marketplace orders can be claimed' USING ERRCODE = 'OM057', DETAIL = 'not_marketplace';
    END IF;
    v_amount := app.assert_money(app.json_decimal(p->'claimed_amount', 'claimed_amount'), v_o.currency, 'claimed_amount');
    IF v_amount <= 0 OR v_amount > v_o.grand_total THEN
      RAISE EXCEPTION 'claim must be between zero and the order total' USING ERRCODE = '22023', DETAIL = 'claimed_amount';
    END IF;
    v_ref := nullif(pg_catalog.btrim(p->>'claim_reference'), '');
    IF v_ref !~ '^[[:print:]]{2,80}$' OR pg_catalog.char_length(p->>'evidence_notes') > 2000 THEN
      RAISE EXCEPTION 'invalid claim details' USING ERRCODE = '22023', DETAIL = 'claim_reference';
    END IF;
    INSERT INTO public.marketplace_claims (tenant_id, return_request_id, order_id, channel, claim_reference, claim_status, currency, claimed_amount, evidence_notes, submitted_at, created_by)
    VALUES (v_tenant, v_rr.id, v_o.id, v_o.channel, v_ref, CASE WHEN v_ref IS NULL THEN 'draft' ELSE 'submitted' END, v_o.currency, v_amount,
            nullif(pg_catalog.btrim(p->>'evidence_notes'), ''), CASE WHEN v_ref IS NOT NULL THEN pg_catalog.now() END, app.current_app_user_id())
    RETURNING id INTO v_claim;
    v_status := 'approved';
    v_result := jsonb_build_object('claim_id', v_claim, 'claim_status', CASE WHEN v_ref IS NULL THEN 'draft' ELSE 'submitted' END, 'claimed_amount', v_amount::text, 'currency', v_o.currency);
  END IF;

  UPDATE public.return_requests r SET status = v_status, resolution_type = v_kind, approved_by = app.current_app_user_id(),
    credit_note_id = CASE WHEN v_kind = 'refund' THEN v_note END, replacement_order_id = (v_result->>'replacement_order_id')::uuid,
    resolved_at = CASE WHEN v_status = 'resolved' THEN pg_catalog.now() END
  WHERE r.tenant_id = v_tenant AND r.id = v_rr.id RETURNING r.updated_at INTO v_updated;
  v_result := jsonb_build_object('return_request_id', v_rr.id, 'return_number', v_rr.return_number, 'order_id', v_o.id, 'resolution', v_kind, 'status', v_status,
                                 'updated_at', v_updated) || v_result;
  PERFORM app.doc_commit(v_tenant, 'return_resolve', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- p: status?, claim_reference?, claimed_amount?, reimbursed_amount?, evidence_notes?. A key that is absent leaves the value as it is.
CREATE FUNCTION app.rpc_marketplace_claim_update(p_claim_id uuid, p jsonb, p_expected_updated_at timestamptz, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('claim_id', p_claim_id, 'payload', p);
  v_prior jsonb;
  v_rr uuid;
  v_c public.marketplace_claims;
  v_to text;
  v_ref text;
  v_claimed numeric;
  v_paid numeric;
  v_total numeric;
  v_updated timestamptz;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'claim_update', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  -- The return before its claim, as when the claim is opened.
  SELECT c.return_request_id INTO v_rr FROM public.marketplace_claims c WHERE c.tenant_id = v_tenant AND c.id = p_claim_id;
  PERFORM 1 FROM public.return_requests r WHERE r.tenant_id = v_tenant AND r.id = v_rr FOR UPDATE;
  SELECT c.* INTO v_c FROM public.marketplace_claims c WHERE c.tenant_id = v_tenant AND c.id = p_claim_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim not found' USING ERRCODE = 'OM002', DETAIL = 'claim_id';
  END IF;
  PERFORM app.assert_fresh(v_c.updated_at, p_expected_updated_at);
  v_to := coalesce(p->>'status', v_c.claim_status);
  IF v_c.claim_status IN ('rejected', 'reimbursed') OR (v_to <> v_c.claim_status AND NOT (
       (v_c.claim_status = 'draft' AND v_to = 'submitted') OR (v_c.claim_status = 'submitted' AND v_to = 'under_review')
       OR (v_c.claim_status = 'under_review' AND v_to IN ('approved', 'rejected')) OR (v_c.claim_status = 'approved' AND v_to = 'reimbursed'))) THEN
    RAISE EXCEPTION 'cannot move claim from % to %', v_c.claim_status, v_to USING ERRCODE = 'OM058', DETAIL = 'claim_transition';
  END IF;
  v_ref := CASE WHEN p ? 'claim_reference' THEN nullif(pg_catalog.btrim(p->>'claim_reference'), '') ELSE v_c.claim_reference END;
  v_claimed := CASE WHEN p->>'claimed_amount' IS NULL THEN v_c.claimed_amount
                    ELSE app.assert_money(app.json_decimal(p->'claimed_amount', 'claimed_amount'), v_c.currency, 'claimed_amount') END;
  IF v_claimed <> v_c.claimed_amount AND v_c.claim_status NOT IN ('draft', 'submitted') THEN
    RAISE EXCEPTION 'the claimed amount is fixed once the claim is under review' USING ERRCODE = 'OM058', DETAIL = 'claim_transition';
  END IF;
  SELECT o.grand_total INTO v_total FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = v_c.order_id;
  IF v_claimed <= 0 OR v_claimed > v_total THEN
    RAISE EXCEPTION 'claim must be between zero and the order total' USING ERRCODE = '22023', DETAIL = 'claimed_amount';
  END IF;
  IF v_to <> 'draft' AND v_ref IS NULL THEN
    RAISE EXCEPTION 'claim reference required' USING ERRCODE = 'OM058', DETAIL = 'claim_reference_required';
  END IF;
  IF v_ref !~ '^[[:print:]]{2,80}$' OR pg_catalog.char_length(p->>'evidence_notes') > 2000 THEN
    RAISE EXCEPTION 'invalid claim details' USING ERRCODE = '22023', DETAIL = 'claim_reference';
  END IF;
  IF v_to = 'reimbursed' THEN
    v_paid := app.assert_money(app.json_decimal(p->'reimbursed_amount', 'reimbursed_amount'), v_c.currency, 'reimbursed_amount');
    IF v_paid <= 0 OR v_paid > v_claimed THEN
      RAISE EXCEPTION 'reimbursement must be between zero and the claim' USING ERRCODE = '22023', DETAIL = 'reimbursed_amount';
    END IF;
  ELSIF p->>'reimbursed_amount' IS NOT NULL THEN
    RAISE EXCEPTION 'record the amount when the claim is reimbursed' USING ERRCODE = '22023', DETAIL = 'reimbursed_amount';
  END IF;
  UPDATE public.marketplace_claims c SET claim_status = v_to, claim_reference = v_ref, claimed_amount = v_claimed, reimbursed_amount = v_paid,
    evidence_notes = CASE WHEN p ? 'evidence_notes' THEN nullif(pg_catalog.btrim(p->>'evidence_notes'), '') ELSE c.evidence_notes END,
    submitted_at = CASE WHEN v_to <> 'draft' THEN coalesce(c.submitted_at, pg_catalog.now()) END,
    resolved_at = CASE WHEN v_to IN ('rejected', 'reimbursed') THEN pg_catalog.now() END
  WHERE c.tenant_id = v_tenant AND c.id = v_c.id RETURNING c.updated_at INTO v_updated;
  IF v_to IN ('rejected', 'reimbursed') THEN
    UPDATE public.return_requests r SET status = 'resolved', resolved_at = pg_catalog.now() WHERE r.tenant_id = v_tenant AND r.id = v_rr;
  END IF;
  v_result := jsonb_build_object('claim_id', v_c.id, 'return_request_id', v_rr, 'old_status', v_c.claim_status, 'status', v_to, 'claimed_amount', v_claimed::text,
    'reimbursed_amount', v_paid::text, 'currency', v_c.currency, 'updated_at', v_updated);
  PERFORM app.doc_commit(v_tenant, 'claim_update', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- ===========================================================================
-- G. Supplier returns and debit notes
-- ===========================================================================
-- With a purchase order, a product can go back only as often as it was received on it.
CREATE FUNCTION app.supplier_return_check_po(p_tenant uuid, p_return uuid, p_po uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_bad record;
BEGIN
  SELECT coalesce(pi.quantity_received, 0) AS received INTO v_bad
  FROM (SELECT x.product_id, sum(x.quantity) AS qty FROM public.supplier_return_items x WHERE x.tenant_id = p_tenant AND x.supplier_return_id = p_return GROUP BY 1) x
  LEFT JOIN public.purchase_order_items pi ON pi.tenant_id = p_tenant AND pi.purchase_order_id = p_po AND pi.product_id = x.product_id
  WHERE x.qty > coalesce(pi.quantity_received, 0) - coalesce((
    SELECT sum(y.quantity) FROM public.supplier_return_items y JOIN public.supplier_returns s ON s.tenant_id = y.tenant_id AND s.id = y.supplier_return_id
    WHERE y.tenant_id = p_tenant AND y.product_id = x.product_id AND s.purchase_order_id = p_po AND s.status = 'issued'), 0)
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'more than was received on this purchase order' USING ERRCODE = 'OM059',
      DETAIL = CASE WHEN v_bad.received = 0 THEN 'not_on_purchase_order' ELSE 'exceeds_received' END;
  END IF;
END;
$$;

-- p: supplier_id, purchase_order_id?, warehouse_id, reason, notes?, currency?, exchange_rate?, lines [{product_id, batch_id?, source_bucket, quantity, unit_cost, tax_rate?}].
CREATE FUNCTION app.rpc_supplier_return_create(p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_sup record;
  v_po record;
  v_po_id uuid := nullif(p->>'purchase_order_id', '')::uuid;
  v_wh uuid := (p->>'warehouse_id')::uuid;
  v_cur text;
  v_base text;
  v_rate numeric;
  v_minor integer;
  v_id uuid;
  v_e jsonb;
  v_n integer := 0;
  v_prod record;
  v_batch record;
  v_qty numeric;
  v_cost numeric;
  v_tr numeric;
  v_ls numeric;
  v_lt numeric;
  v_sub numeric := 0;
  v_tax numeric := 0;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'supplier_return_create', p_key, p);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT s.id, s.currency INTO v_sup FROM public.suppliers s WHERE s.tenant_id = v_tenant AND s.id = (p->>'supplier_id')::uuid AND s.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = v_wh) THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;
  IF p->>'reason' IS NULL OR p->>'reason' NOT IN ('damaged', 'expired', 'excess', 'wrong_item', 'other') THEN
    RAISE EXCEPTION 'invalid reason' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  IF jsonb_typeof(p->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'lines') NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'a debit note needs 1 to 200 lines' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  v_base := pg_catalog.btrim(app.tenant_base_currency(v_tenant));
  IF v_po_id IS NOT NULL THEN
    SELECT po.currency, po.base_currency, po.exchange_rate INTO v_po FROM public.purchase_orders po
    WHERE po.tenant_id = v_tenant AND po.id = v_po_id AND po.supplier_id = v_sup.id AND po.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'purchase order not found' USING ERRCODE = 'OM002', DETAIL = 'purchase_order_id';
    END IF;
    -- Same money as the purchase order it lowers.
    v_cur := v_po.currency; v_base := v_po.base_currency; v_rate := v_po.exchange_rate;
  ELSE
    v_cur := coalesce(nullif(p->>'currency', ''), v_sup.currency);
    IF v_cur !~ '^[A-Z]{3}$' THEN
      RAISE EXCEPTION 'invalid currency' USING ERRCODE = '22023', DETAIL = 'currency';
    END IF;
    IF v_cur = v_base THEN
      v_rate := 1;
    ELSIF p->>'exchange_rate' IS NULL THEN
      v_rate := app.fx_rate(v_tenant, v_cur, v_base);
    ELSIF p->>'exchange_rate' !~ '^[0-9]{1,7}(\.[0-9]{1,10})?$' OR (p->>'exchange_rate')::numeric <= 0 THEN
      RAISE EXCEPTION 'invalid exchange rate' USING ERRCODE = '22023', DETAIL = 'exchange_rate';
    ELSE
      v_rate := (p->>'exchange_rate')::numeric;
    END IF;
  END IF;
  v_minor := app.currency_minor_units(v_cur);
  INSERT INTO public.supplier_returns (tenant_id, supplier_id, purchase_order_id, warehouse_id, reason, currency, base_currency, exchange_rate, notes, created_by)
  VALUES (v_tenant, v_sup.id, v_po_id, v_wh, p->>'reason', v_cur, v_base, v_rate, nullif(pg_catalog.btrim(p->>'notes'), ''), app.current_app_user_id())
  RETURNING id INTO v_id;

  FOR v_e IN SELECT e.value FROM jsonb_array_elements(p->'lines') WITH ORDINALITY e(value, n) ORDER BY e.n LOOP
    v_n := v_n + 1;
    SELECT pr.id, pr.sku, pr.name, pr.hsn_sac, pr.uom, pr.is_bundle, pr.track_inventory, pr.track_expiry INTO v_prod
    FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.id = (v_e->>'product_id')::uuid AND pr.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
    END IF;
    IF v_prod.is_bundle OR NOT v_prod.track_inventory THEN
      RAISE EXCEPTION 'product does not hold stock' USING ERRCODE = 'OM022', DETAIL = v_prod.sku;
    END IF;
    IF v_e->>'source_bucket' IS NULL OR v_e->>'source_bucket' NOT IN ('available', 'damaged') THEN
      RAISE EXCEPTION 'invalid bucket' USING ERRCODE = '22023', DETAIL = 'source_bucket';
    END IF;
    SELECT NULL::uuid AS id, NULL::text AS batch_number, NULL::date AS expiry_date INTO v_batch;
    IF v_prod.track_expiry THEN
      IF nullif(v_e->>'batch_id', '') IS NULL THEN
        RAISE EXCEPTION 'choose the batch' USING ERRCODE = 'OM037', DETAIL = 'batch_required';
      END IF;
      SELECT b.id, b.batch_number, b.expiry_date INTO v_batch FROM public.stock_batches b
      WHERE b.tenant_id = v_tenant AND b.id = (v_e->>'batch_id')::uuid AND b.product_id = v_prod.id AND b.warehouse_id = v_wh;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'batch is not in this location' USING ERRCODE = 'OM038', DETAIL = 'batch_not_here';
      END IF;
    ELSIF nullif(v_e->>'batch_id', '') IS NOT NULL THEN
      RAISE EXCEPTION 'product does not track expiry' USING ERRCODE = 'OM038', DETAIL = 'expiry_not_tracked';
    END IF;
    v_qty := app.stock_check_qty(app.json_decimal(v_e->'quantity', 'quantity'), false);
    v_cost := app.json_decimal(v_e->'unit_cost', 'unit_cost');
    v_tr := app.json_decimal(coalesce(v_e->'tax_rate', '"0"'::jsonb), 'tax_rate');
    IF v_tr > 100 THEN
      RAISE EXCEPTION 'invalid tax rate' USING ERRCODE = '22023', DETAIL = 'tax_rate';
    END IF;
    v_ls := pg_catalog.round(v_qty * v_cost, v_minor);
    v_lt := pg_catalog.round(v_ls * v_tr / 100, v_minor);
    v_sub := v_sub + v_ls;
    v_tax := v_tax + v_lt;
    IF v_sub + v_tax >= 10000000000 OR (v_sub + v_tax) * v_rate >= 10000000000 THEN
      RAISE EXCEPTION 'debit note total too large' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    BEGIN
      INSERT INTO public.supplier_return_items (tenant_id, supplier_return_id, line_no, product_id, batch_id, sku, name, hsn_sac, uom, batch_number, expiry_date,
                                                source_bucket, quantity, unit_cost, tax_rate, line_subtotal, tax_amount, line_total)
      VALUES (v_tenant, v_id, v_n, v_prod.id, v_batch.id, v_prod.sku, v_prod.name, v_prod.hsn_sac, v_prod.uom, v_batch.batch_number, v_batch.expiry_date,
              v_e->>'source_bucket', v_qty, v_cost, v_tr, v_ls, v_lt, v_ls + v_lt);
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'the same stock is on two lines' USING ERRCODE = '22023', DETAIL = 'lines';
    END;
  END LOOP;
  IF v_po_id IS NOT NULL THEN
    PERFORM app.supplier_return_check_po(v_tenant, v_id, v_po_id);
  END IF;
  UPDATE public.supplier_returns s SET subtotal = v_sub, tax_total = v_tax, grand_total = v_sub + v_tax,
    base_grand_total = pg_catalog.round((v_sub + v_tax) * v_rate, app.currency_minor_units(v_base))
  WHERE s.tenant_id = v_tenant AND s.id = v_id;
  v_result := jsonb_build_object('supplier_return_id', v_id, 'status', 'draft', 'grand_total', (v_sub + v_tax)::numeric(14, 4)::text, 'currency', v_cur, 'lines', v_n);
  PERFORM app.doc_commit(v_tenant, 'supplier_return_create', p_key, p, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_supplier_return_issue(p_return_id uuid, p_expected_updated_at timestamptz, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('supplier_return_id', p_return_id);
  v_prior jsonb;
  v_r public.supplier_returns;
  v_po record;
  v_bucket text;
  v_plan jsonb;
  v_op record;
  v_key text;
  v_leg integer;
  v_l record;
  v_applied numeric := 0;
  v_number text;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'supplier_return_issue', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT s.* INTO v_r FROM public.supplier_returns s WHERE s.tenant_id = v_tenant AND s.id = p_return_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier return not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_return_id';
  END IF;
  PERFORM app.assert_fresh(v_r.updated_at, p_expected_updated_at);
  IF v_r.status <> 'draft' THEN
    RAISE EXCEPTION 'only drafts can be issued' USING ERRCODE = 'OM059', DETAIL = 'not_draft';
  END IF;
  IF v_r.purchase_order_id IS NOT NULL THEN
    -- The purchase order before stock, as when goods are received; payments wait here too.
    SELECT po.status, po.total, po.received_total, po.amount_paid, po.amount_debited INTO v_po FROM public.purchase_orders po
    WHERE po.tenant_id = v_tenant AND po.id = v_r.purchase_order_id AND po.deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'purchase order not found' USING ERRCODE = 'OM002', DETAIL = 'purchase_order_id';
    END IF;
    PERFORM app.supplier_return_check_po(v_tenant, v_r.id, v_r.purchase_order_id);
    -- Only against goods received and not paid yet: a later cancellation leaves exactly that payable.
    v_applied := least(v_r.grand_total, greatest(least(app.po_payable(v_po.status, v_po.total, v_po.received_total), v_po.received_total)
                                                 - v_po.amount_paid - v_po.amount_debited, 0));
    UPDATE public.purchase_orders po SET amount_debited = po.amount_debited + v_applied WHERE po.tenant_id = v_tenant AND po.id = v_r.purchase_order_id;
  END IF;

  -- Every balance in product order, then the legs.
  FOR v_l IN SELECT DISTINCT x.product_id FROM public.supplier_return_items x WHERE x.tenant_id = v_tenant AND x.supplier_return_id = v_r.id ORDER BY 1 LOOP
    PERFORM app.stock_lock_balances(v_tenant, v_l.product_id, ARRAY[v_r.warehouse_id]);
  END LOOP;
  -- One operation per bucket: the same batch can go back from both.
  FOREACH v_bucket IN ARRAY ARRAY['available', 'damaged'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM public.supplier_return_items x WHERE x.tenant_id = v_tenant AND x.supplier_return_id = v_r.id AND x.source_bucket = v_bucket);
    v_key := p_key || CASE v_bucket WHEN 'available' THEN ':av' ELSE ':dm' END;
    SELECT jsonb_agg(jsonb_build_object('product_id', x.product_id, 'batch_id', x.batch_id, 'quantity', x.quantity::text) ORDER BY x.line_no) INTO v_plan
    FROM public.supplier_return_items x WHERE x.tenant_id = v_tenant AND x.supplier_return_id = v_r.id AND x.source_bucket = v_bucket AND x.batch_id IS NOT NULL;
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'supplier_return', v_key,
      jsonb_build_object('supplier_return_id', v_r.id, 'bucket', v_bucket) || app.stock_batches_key(app.stock_norm_batches(v_tenant, v_plan, NULL, v_bucket)), NULL, NULL);
    v_leg := 0;
    FOR v_l IN SELECT x.product_id, sum(x.quantity) AS qty FROM public.supplier_return_items x
               WHERE x.tenant_id = v_tenant AND x.supplier_return_id = v_r.id AND x.source_bucket = v_bucket GROUP BY 1 ORDER BY 1 LOOP
      v_leg := v_leg + 1;
      PERFORM app.stock_post_leg(v_tenant, v_op.op_id, v_key, v_leg, v_r.warehouse_id, v_l.product_id, v_bucket::public.stock_bucket, -v_l.qty, 'supplier_return',
                                 'supplier return: ' || v_r.reason, NULL, 'supplier_return', v_r.id::text, NULL, NULL);
    END LOOP;
    PERFORM app.stock_assert_plan_used(v_tenant, v_op.op_id);
  END LOOP;

  v_number := app.doc_next_number(v_tenant, 'debit_note');
  UPDATE public.supplier_returns s SET status = 'issued', debit_note_number = v_number, applied_amount = v_applied, issued_by = app.current_app_user_id(), issued_at = pg_catalog.now(),
    seller = (SELECT jsonb_strip_nulls(jsonb_build_object('name', t.name, 'legal_name', t.legal_name, 'country_code', t.country_code, 'tax_id', tp.config->>'tax_id',
                'address', app.seller_address(t.registered_address), 'support_email', t.support_email, 'support_phone', t.support_phone))
              FROM public.tenants t LEFT JOIN public.tax_profiles tp ON tp.tenant_id = t.id AND tp.is_default WHERE t.id = v_tenant LIMIT 1),
    supplier = (SELECT jsonb_strip_nulls(jsonb_build_object('name', u.name, 'tax_id', u.tax_id, 'contact', u.contact)) FROM public.suppliers u
                WHERE u.tenant_id = v_tenant AND u.id = v_r.supplier_id)
  WHERE s.tenant_id = v_tenant AND s.id = v_r.id;
  v_result := jsonb_build_object('supplier_return_id', v_r.id, 'debit_note_number', v_number, 'status', 'issued', 'grand_total', v_r.grand_total::text, 'currency', v_r.currency,
    'applied_amount', v_applied::numeric(14, 4)::text, 'credit_amount', (v_r.grand_total - v_applied)::numeric(14, 4)::text, 'purchase_order_id', v_r.purchase_order_id);
  PERFORM app.doc_commit(v_tenant, 'supplier_return_issue', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_supplier_return_cancel(p_return_id uuid, p_expected_updated_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_r record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT s.id, s.status, s.updated_at INTO v_r FROM public.supplier_returns s WHERE s.tenant_id = v_tenant AND s.id = p_return_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier return not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_return_id';
  END IF;
  PERFORM app.assert_fresh(v_r.updated_at, p_expected_updated_at);
  IF v_r.status <> 'draft' THEN
    RAISE EXCEPTION 'an issued debit note cannot be cancelled' USING ERRCODE = 'OM059', DETAIL = 'not_draft';
  END IF;
  UPDATE public.supplier_returns s SET status = 'cancelled', cancelled_at = pg_catalog.now() WHERE s.tenant_id = v_tenant AND s.id = v_r.id;
  RETURN jsonb_build_object('supplier_return_id', v_r.id, 'status', 'cancelled');
END;
$$;

-- ===========================================================================
-- H. Payment reminders: at most one e-mail per invoice in 3 days, 20 per workspace in 24 hours. Scheduled ones: 50 on the platform.
-- ===========================================================================
CREATE FUNCTION app.reminder_mask(p_email text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.left(p_email, 1) || '***@' || pg_catalog.left(pg_catalog.split_part(p_email, '@', 2), 100);
$$;

CREATE FUNCTION app.reminder_recent(p_tenant uuid, p_invoice uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.invoice_payment_reminders r WHERE r.tenant_id = p_tenant AND r.invoice_id = p_invoice AND r.channel = 'email'
                 AND r.status <> 'failed' AND r.sent_at > pg_catalog.now() - interval '3 days');
$$;

CREATE FUNCTION app.reminder_payload(p_tenant uuid, p_invoice uuid, p_reminder uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object('reminder_id', p_reminder, 'tenant_id', p_tenant, 'invoice_id', i.id, 'invoice_number', i.invoice_number, 'due_date', i.due_date,
    'days_overdue', app.tenant_today(p_tenant) - i.due_date, 'balance_due', i.balance_due::text, 'currency', i.currency, 'buyer_name', i.buyer->>'name',
    'buyer_email', nullif(pg_catalog.btrim(i.buyer->>'email'), ''), 'buyer_phone', i.buyer->>'phone', 'buyer_country', i.buyer->>'country_code',
    'seller_name', coalesce(t.legal_name, t.name), 'support_email', t.support_email,
    'upi_id', CASE WHEN i.currency = 'INR' THEN t.upi_id END, 'sandbox', t.sandbox_mode)
  FROM public.invoices i JOIN public.tenants t ON t.id = i.tenant_id WHERE i.tenant_id = p_tenant AND i.id = p_invoice;
$$;

CREATE FUNCTION app.rpc_payment_reminder_begin(p_invoice_id uuid, p_channel text, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('invoice_id', p_invoice_id, 'channel', p_channel);
  v_prior jsonb;
  v_i public.invoices;
  v_p jsonb;
  v_id uuid;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_channel IS NULL OR p_channel NOT IN ('email', 'whatsapp_link') THEN
    RAISE EXCEPTION 'invalid channel' USING ERRCODE = '22023', DETAIL = 'channel';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'payment_reminder', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    -- Its outcome is unknown, so it is sent again: only while the money is still due.
    IF EXISTS (SELECT 1 FROM public.invoice_payment_reminders r JOIN public.invoices i ON i.tenant_id = r.tenant_id AND i.id = r.invoice_id
               WHERE r.tenant_id = v_tenant AND r.id = (v_prior->>'reminder_id')::uuid AND r.status = 'reserved'
                 AND (i.deleted_at IS NOT NULL OR i.status NOT IN ('issued', 'partially_paid') OR i.balance_due <= 0 OR i.due_date IS NULL OR i.due_date >= app.tenant_today(v_tenant))) THEN
      RAISE EXCEPTION 'invoice is not overdue' USING ERRCODE = 'OM067', DETAIL = 'not_overdue';
    END IF;
    RETURN app.reminder_payload(v_tenant, p_invoice_id, (v_prior->>'reminder_id')::uuid)
      || jsonb_build_object('replayed', true, 'status', (SELECT r.status FROM public.invoice_payment_reminders r WHERE r.tenant_id = v_tenant AND r.id = (v_prior->>'reminder_id')::uuid));
  END IF;
  -- One workspace's sends queue here, so two of them cannot both be the last one under the daily cap.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('payment_reminder:' || v_tenant::text, 0));
  SELECT i.* INTO v_i FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_i.source <> 'erp' OR v_i.invoice_type <> 'tax_invoice' OR v_i.status NOT IN ('issued', 'partially_paid') OR v_i.balance_due <= 0
     OR v_i.due_date IS NULL OR v_i.due_date >= app.tenant_today(v_tenant) THEN
    RAISE EXCEPTION 'invoice is not overdue' USING ERRCODE = 'OM067', DETAIL = 'not_overdue';
  END IF;
  v_p := app.reminder_payload(v_tenant, v_i.id, NULL);
  IF p_channel = 'email' THEN
    IF v_p->>'buyer_email' IS NULL THEN
      RAISE EXCEPTION 'the buyer has no e-mail address' USING ERRCODE = 'OM067', DETAIL = 'no_buyer_email';
    END IF;
    IF app.reminder_recent(v_tenant, v_i.id) THEN
      RAISE EXCEPTION 'this buyer was reminded less than 3 days ago' USING ERRCODE = 'OM066', DETAIL = 'reminder_cooldown';
    END IF;
    IF (SELECT count(*) FROM public.invoice_payment_reminders r WHERE r.tenant_id = v_tenant AND r.channel = 'email' AND r.sent_at > pg_catalog.now() - interval '24 hours') >= 20 THEN
      RAISE EXCEPTION 'daily limit of reminder e-mails reached' USING ERRCODE = 'OM067', DETAIL = 'reminder_daily_cap';
    END IF;
  END IF;
  INSERT INTO public.invoice_payment_reminders (tenant_id, invoice_id, channel, trigger_source, status, recipient_masked, days_overdue, balance_due, currency, sent_by, finished_at)
  VALUES (v_tenant, v_i.id, p_channel, 'manual', CASE p_channel WHEN 'email' THEN 'reserved' ELSE 'sent' END,
          CASE p_channel WHEN 'email' THEN app.reminder_mask(v_p->>'buyer_email') END, (v_p->>'days_overdue')::integer, v_i.balance_due, v_i.currency,
          app.current_app_user_id(), CASE p_channel WHEN 'whatsapp_link' THEN pg_catalog.now() END)
  RETURNING id INTO v_id;
  -- No contact details in the stored result.
  PERFORM app.doc_commit(v_tenant, 'payment_reminder', p_key, v_request, jsonb_build_object('reminder_id', v_id));
  RETURN v_p || jsonb_build_object('reminder_id', v_id, 'replayed', false, 'status', CASE p_channel WHEN 'email' THEN 'reserved' ELSE 'sent' END);
END;
$$;

CREATE FUNCTION app.rpc_payment_reminder_finish(p_reminder_id uuid, p_status text, p_message_id text, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_status IS NULL OR p_status NOT IN ('sent', 'stubbed', 'failed') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;
  UPDATE public.invoice_payment_reminders r SET status = p_status, provider_message_id = p_message_id, error_code = p_error, finished_at = pg_catalog.now()
  WHERE r.tenant_id = v_tenant AND r.id = p_reminder_id AND r.status = 'reserved' AND r.trigger_source = 'manual' AND r.sent_by = app.current_app_user_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reminder not found' USING ERRCODE = 'OM002', DETAIL = 'reminder_id';
  END IF;
END;
$$;

-- Reserves the scheduled reminders that are due and returns what to send. Workspaces opt in; demo and suspended ones are left out.
CREATE FUNCTION app.payment_reminders_claim(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
  v_i record;
  v_room integer;
  v_tenant_room integer;
  v_id uuid;
  v_out jsonb := '[]'::jsonb;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'invalid scan limit' USING ERRCODE = '22023', DETAIL = 'limit';
  END IF;
  -- One run at a time: the platform cap is counted, then used.
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('payment_reminders_claim', 0)) THEN
    RETURN v_out;
  END IF;
  -- Only what this job sent: reminders by hand and demo sends must not use up the other workspaces' day.
  SELECT least(p_limit, 50 - count(*)) INTO v_room FROM public.invoice_payment_reminders r
  WHERE r.channel = 'email' AND r.trigger_source = 'scheduled' AND r.status <> 'stubbed' AND r.sent_at > pg_catalog.now() - interval '24 hours';
  FOR v_t IN
    SELECT s.tenant_id FROM public.notification_settings s JOIN public.tenants t ON t.id = s.tenant_id
    WHERE s.payment_reminders_enabled AND t.suspended_at IS NULL AND NOT t.sandbox_mode
      AND (NOT s.quiet_hours_enabled OR app.notify_quiet_end(pg_catalog.now(), coalesce(t.timezone, CASE WHEN t.country_code = 'IN' THEN 'Asia/Kolkata' END, 'UTC'), s.quiet_start, s.quiet_end) IS NULL)
    ORDER BY (SELECT max(r.sent_at) FROM public.invoice_payment_reminders r WHERE r.tenant_id = s.tenant_id) NULLS FIRST, s.tenant_id
  LOOP
    EXIT WHEN v_room <= 0;
    CONTINUE WHEN NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('payment_reminder:' || v_t.tenant_id::text, 0));
    -- At most 5 per run, so one workspace cannot use up everyone's day.
    SELECT least(20 - count(*), v_room, 5) INTO v_tenant_room FROM public.invoice_payment_reminders r
    WHERE r.tenant_id = v_t.tenant_id AND r.channel = 'email' AND r.sent_at > pg_catalog.now() - interval '24 hours';
    CONTINUE WHEN v_tenant_room <= 0;
    FOR v_i IN
      SELECT i.id, i.balance_due, i.currency, app.tenant_today(v_t.tenant_id) - i.due_date AS days, i.buyer->>'email' AS email FROM public.invoices i
      WHERE i.tenant_id = v_t.tenant_id AND i.source = 'erp' AND i.invoice_type = 'tax_invoice' AND i.deleted_at IS NULL AND i.status IN ('issued', 'partially_paid')
        AND i.balance_due > 0 AND i.due_date < app.tenant_today(v_t.tenant_id) AND i.due_date >= app.tenant_today(v_t.tenant_id) - 90
        AND i.buyer->>'email' ~ '^[^@\s]{1,64}@[^@\s]{1,190}$'
        AND NOT app.reminder_recent(v_t.tenant_id, i.id)
        -- After four unanswered e-mails a person takes over. Ones that never left because live e-mail was off do not count.
        AND (SELECT count(*) FROM public.invoice_payment_reminders r WHERE r.tenant_id = i.tenant_id AND r.invoice_id = i.id AND r.trigger_source = 'scheduled'
             AND r.status <> 'stubbed') < 4
      ORDER BY i.due_date, i.id LIMIT v_tenant_room
      FOR UPDATE SKIP LOCKED
    LOOP
      INSERT INTO public.invoice_payment_reminders (tenant_id, invoice_id, channel, trigger_source, recipient_masked, days_overdue, balance_due, currency)
      VALUES (v_t.tenant_id, v_i.id, 'email', 'scheduled', app.reminder_mask(v_i.email), v_i.days, v_i.balance_due, v_i.currency) RETURNING id INTO v_id;
      v_out := v_out || jsonb_build_array(app.reminder_payload(v_t.tenant_id, v_i.id, v_id));
      v_room := v_room - 1;
    END LOOP;
  END LOOP;
  RETURN v_out;
END;
$$;

-- The job has no signed-in user: one narrow 'system' row per scheduled reminder, as for the daily digest.
CREATE POLICY audit_logs_payment_reminder_insert ON public.audit_logs FOR INSERT TO audit_writer
  WITH CHECK (actor_type = 'system' AND actor_user_id IS NULL AND impersonator_id IS NULL AND status IN ('success', 'failed') AND action = 'invoice.payment_reminder');
CREATE FUNCTION app.audit_payment_reminder(p_tenant uuid, p_invoice uuid, p_reminder uuid, p_delivery text, p_days integer)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.audit_logs (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, summary, status, metadata)
  VALUES (p_tenant, NULL, 'system', 'invoice.payment_reminder', 'invoice', p_invoice::text, 'Scheduled payment reminder', CASE p_delivery WHEN 'failed' THEN 'failed' ELSE 'success' END,
          jsonb_build_object('reminder_id', p_reminder, 'channel', 'email', 'delivery', p_delivery, 'days_overdue', p_days));
$$;

CREATE FUNCTION app.payment_reminder_job_finish(p_reminder_id uuid, p_status text, p_message_id text, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_r record;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('sent', 'stubbed', 'failed') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;
  UPDATE public.invoice_payment_reminders r SET status = p_status, provider_message_id = p_message_id, error_code = p_error, finished_at = pg_catalog.now()
  WHERE r.id = p_reminder_id AND r.status = 'reserved' AND r.trigger_source = 'scheduled'
  RETURNING r.tenant_id, r.invoice_id, r.days_overdue INTO v_r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reminder not found' USING ERRCODE = 'OM002', DETAIL = 'reminder_id';
  END IF;
  PERFORM app.audit_payment_reminder(v_r.tenant_id, v_r.invoice_id, p_reminder_id, p_status, v_r.days_overdue);
END;
$$;

-- ===========================================================================
-- Ownership, grants, assertions
-- ===========================================================================
DROP FUNCTION app.p38_patch(regprocedure, text, text, integer);

GRANT CREATE ON SCHEMA app TO ledger_writer, audit_writer;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'tg_supplier_return_final', 'return_open_qty', 'return_assert_order', 'rpc_return_create', 'rpc_return_receive', 'return_credit_lines', 'return_invoice',
      'rpc_return_refund_quote', 'return_request_money', 'rpc_return_close', 'refund_post', 'rpc_order_refund', 'rpc_return_resolve', 'rpc_marketplace_claim_update',
      'supplier_return_check_po', 'rpc_supplier_return_create', 'rpc_supplier_return_issue', 'rpc_supplier_return_cancel', 'reminder_mask', 'reminder_recent',
      'reminder_payload', 'rpc_payment_reminder_begin', 'rpc_payment_reminder_finish', 'payment_reminders_claim', 'payment_reminder_job_finish')
  LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || r.f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'ALTER FUNCTION ' || r.f || ' OWNER TO ledger_writer';
    -- return_open_qty runs with the caller's own row policies.
    IF r.proname LIKE 'rpc\_%' OR r.proname IN ('return_request_money', 'return_open_qty') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION ' || r.f || ' TO app_runtime';
    ELSIF r.proname IN ('payment_reminders_claim', 'payment_reminder_job_finish') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION ' || r.f || ' TO sync_worker';
    END IF;
  END LOOP;
END $$;
ALTER FUNCTION app.audit_payment_reminder(uuid, uuid, uuid, text, integer) OWNER TO audit_writer;
REVOKE CREATE ON SCHEMA app FROM ledger_writer, audit_writer;
REVOKE ALL ON FUNCTION app.audit_payment_reminder(uuid, uuid, uuid, text, integer) FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker;
GRANT EXECUTE ON FUNCTION app.audit_payment_reminder(uuid, uuid, uuid, text, integer) TO ledger_writer;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef,
           has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime, has_function_privilege('sync_worker', p.oid, 'EXECUTE') AS worker,
           has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE') AS browser
    FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'rpc_return_create', 'rpc_return_receive', 'rpc_return_resolve', 'rpc_return_close', 'rpc_return_refund_quote', 'return_request_money', 'rpc_order_refund', 'refund_post',
      'rpc_marketplace_claim_update', 'rpc_supplier_return_create', 'rpc_supplier_return_issue', 'rpc_supplier_return_cancel', 'rpc_payment_reminder_begin',
      'rpc_payment_reminder_finish', 'payment_reminders_claim', 'payment_reminder_job_finish', 'rpc_credit_note_issue', 'rpc_supplier_payment', 'rpc_po_transition')
  LOOP
    IF r.owner <> 'ledger_writer' OR r.browser OR r.prosecdef <> (r.proname <> 'refund_post')
       OR r.runtime <> (r.proname LIKE 'rpc\_%' OR r.proname = 'return_request_money') OR r.worker <> (r.proname LIKE 'payment\_reminder%') THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.f;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid IN ('public.return_requests'::regclass, 'public.return_request_items'::regclass, 'public.marketplace_claims'::regclass,
               'public.supplier_returns'::regclass, 'public.supplier_return_items'::regclass, 'public.invoice_payment_reminders'::regclass, 'public.payment_refunds'::regclass)
             AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
                  OR has_table_privilege('app_runtime', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege('app_runtime', c.oid, 'INSERT,UPDATE')
                  OR has_table_privilege('ledger_writer', c.oid, 'DELETE,TRUNCATE') OR has_any_column_privilege('sync_worker', c.oid, 'SELECT,INSERT,UPDATE')
                  OR has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))) THEN
    RAISE EXCEPTION 'return, refund, debit note and reminder tables must have forced RLS and stay read-only for the app role';
  END IF;
  IF has_any_column_privilege('ledger_writer', 'public.payment_refunds', 'UPDATE') OR has_any_column_privilege('ledger_writer', 'public.supplier_return_items', 'UPDATE') THEN
    RAISE EXCEPTION 'recorded refunds and debit note lines must not be editable';
  END IF;
  IF has_column_privilege('app_runtime', 'public.return_request_items', 'unit_refund_amount', 'SELECT') THEN
    RAISE EXCEPTION 'refund amounts must stay behind app.return_request_money';
  END IF;
END $$;

RESET lock_timeout;
