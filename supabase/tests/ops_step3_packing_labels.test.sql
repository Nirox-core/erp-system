-- Ops Step 3A: order_labels, store crop prefs, private shipping-labels bucket, order.label_ready.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(16);
GRANT app_login TO postgres;

INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('c3000000-0000-4000-8000-000000000001', 's3-test', 'S3 Test', false, 50, 5, 20, 5, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, support_email) VALUES
  ('13000000-0000-4000-8000-00000000000a', 's3-test-a', 'S3 Test A', 'IN', 'INR', true, 'help@s3.test'),
  ('13000000-0000-4000-8000-00000000000b', 's3-test-b', 'S3 Test B', 'IN', 'INR', true, NULL);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('13000000-0000-4000-8000-00000000000a', 'c3000000-0000-4000-8000-000000000001', 'active'),
  ('13000000-0000-4000-8000-00000000000b', 'c3000000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('23000000-0000-4000-8000-000000000001', 'admin@s3.test'),
  ('23000000-0000-4000-8000-000000000002', 'wh@s3.test'),
  ('23000000-0000-4000-8000-000000000003', 'rep@s3.test'),
  ('23000000-0000-4000-8000-000000000004', 'adminb@s3.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('13000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('13000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000002', 'warehouse_staff'),
  ('13000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000003', 'sales_rep'),
  ('13000000-0000-4000-8000-00000000000b', '23000000-0000-4000-8000-000000000004', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('33000000-0000-4000-8000-000000000001', '13000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('33000000-0000-4000-8000-00000000000b', '13000000-0000-4000-8000-00000000000b', 'WB', 'WH B');
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, track_inventory) VALUES
  ('43000000-0000-4000-8000-000000000001', '13000000-0000-4000-8000-00000000000a', 'S3A', 'Item A', 10, 20, true),
  ('43000000-0000-4000-8000-00000000000b', '13000000-0000-4000-8000-00000000000b', 'S3B', 'Item B', 10, 20, true);

INSERT INTO public.orders (id, tenant_id, channel, source, order_number, status, payment_type, warehouse_id, currency, subtotal, grand_total, shipping_address)
VALUES
  ('53000000-0000-4000-8000-00000000000a', '13000000-0000-4000-8000-00000000000a', 'manual', 'manual', 'SO-S3-A', 'confirmed', 'prepaid',
   '33000000-0000-4000-8000-000000000001', 'INR', 20, 20, '{"country_code":"IN"}'::jsonb),
  ('53000000-0000-4000-8000-00000000000b', '13000000-0000-4000-8000-00000000000b', 'manual', 'manual', 'SO-S3-B', 'confirmed', 'prepaid',
   '33000000-0000-4000-8000-00000000000b', 'INR', 20, 20, '{"country_code":"IN"}'::jsonb);

SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname = 'order_labels'), 'order_labels RLS FORCE');
SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname = 'store_label_crop_prefs'), 'store_label_crop_prefs RLS FORCE');

SELECT ok(
  (SELECT public = false AND file_size_limit = 4194304 AND allowed_mime_types = ARRAY['application/pdf']
   FROM storage.buckets WHERE id = 'shipping-labels'),
  'shipping-labels is private, 4 MB, PDF only'
);

SELECT ok(app.notify_event_valid('order.label_ready'), 'order.label_ready is a valid event');
SELECT ok(app.notify_event_valid('order.created'), 'order.created stays valid');
SELECT is(app.notify_event_roles('order.label_ready'), ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff'], 'label_ready audience');
SELECT is(app.notify_list_link('order.label_ready', NULL), '/logistics/packing', 'label_ready deep link');
SELECT is(app.notify_event_roles('order.created'), ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer'], 'new-order audience unchanged');

INSERT INTO public.order_labels (tenant_id, order_id, original_path, cropped_path, preset, crop_box, page_count, file_size_bytes)
VALUES (
  '13000000-0000-4000-8000-00000000000a',
  '53000000-0000-4000-8000-00000000000a',
  '13000000-0000-4000-8000-00000000000a/53000000-0000-4000-8000-00000000000a/original-63000000-0000-4000-8000-000000000001.pdf',
  '13000000-0000-4000-8000-00000000000a/53000000-0000-4000-8000-00000000000a/cropped-63000000-0000-4000-8000-000000000002.pdf',
  'meesho',
  '{"pageIndex":0,"x":0,"y":0.578,"width":1,"height":0.422}'::jsonb,
  1, 1200
);

SELECT throws_ok(
  $$INSERT INTO public.order_labels (tenant_id, order_id, original_path, cropped_path, preset, crop_box, page_count, file_size_bytes)
    VALUES (
      '13000000-0000-4000-8000-00000000000a',
      '53000000-0000-4000-8000-00000000000a',
      '13000000-0000-4000-8000-00000000000a/53000000-0000-4000-8000-00000000000a/original-63000000-0000-4000-8000-000000000003.pdf',
      '13000000-0000-4000-8000-00000000000a/53000000-0000-4000-8000-00000000000a/cropped-63000000-0000-4000-8000-000000000004.pdf',
      'dhl',
      '{"pageIndex":0,"x":0,"y":0,"width":1,"height":1}'::jsonb,
      1, 100
    )$$,
  '23514',
  NULL,
  'unknown preset is refused'
);

SELECT throws_ok(
  $$INSERT INTO public.store_label_crop_prefs (tenant_id, store_key, preset, crop_box)
    VALUES ('13000000-0000-4000-8000-00000000000a', 'flipkart', 'flipkart', '{"pageIndex":0,"x":0,"y":0,"width":0.01,"height":1}'::jsonb)$$,
  '23514',
  NULL,
  'tiny crop box is refused'
);

SELECT lives_ok(
  $$INSERT INTO public.store_label_crop_prefs (tenant_id, store_key, preset, crop_box)
    VALUES ('13000000-0000-4000-8000-00000000000a', 'flipkart', 'flipkart', '{"pageIndex":0,"x":0,"y":0.56,"width":1,"height":0.44}'::jsonb)$$,
  'valid store crop pref is stored'
);

-- Cross-tenant: tenant B admin cannot see tenant A labels.
SELECT app.set_request_context('23000000-0000-4000-8000-000000000004', '13000000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
SELECT set_config('s3.b_labels', (SELECT count(*)::text FROM public.order_labels), true);
SELECT set_config('s3.b_prefs', (SELECT count(*)::text FROM public.store_label_crop_prefs), true);
RESET ROLE;
SELECT is(current_setting('s3.b_labels'), '0', 'tenant B sees no tenant A labels');
SELECT is(current_setting('s3.b_prefs'), '0', 'tenant B sees no tenant A crop prefs');

DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
SELECT app.set_request_context('23000000-0000-4000-8000-000000000003', '13000000-0000-4000-8000-00000000000a');
SET LOCAL ROLE app_runtime;
SELECT set_config('s3.rep_labels', (SELECT count(*)::text FROM public.order_labels), true);
RESET ROLE;
SELECT is(current_setting('s3.rep_labels'), '0', 'sales_rep cannot read labels');

DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
SELECT app.set_request_context('23000000-0000-4000-8000-000000000002', '13000000-0000-4000-8000-00000000000a');
SET LOCAL ROLE app_runtime;
SELECT set_config('s3.wh_labels', (SELECT count(*)::text FROM public.order_labels), true);
RESET ROLE;
SELECT is(current_setting('s3.wh_labels'), '1', 'warehouse_staff can read own-tenant labels');

SELECT throws_ok(
  $$INSERT INTO public.notifications (tenant_id, event_type, title, dedupe_key, severity, audience_roles)
    VALUES ('13000000-0000-4000-8000-00000000000a', 'order.label_unknown', 'x', 'x', 'info', ARRAY['tenant_admin'])$$,
  '23514',
  NULL,
  'unknown label event is refused'
);

SELECT * FROM finish();
ROLLBACK;
