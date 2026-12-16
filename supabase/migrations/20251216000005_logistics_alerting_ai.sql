-- Logistics, Alerting, AI operational tables

CREATE TABLE public.courier_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  provider text NOT NULL,
  profile text NOT NULL DEFAULT 'b2c_express',
  credentials_ciphertext bytea,
  sandbox boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'disconnected',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, profile, sandbox)
);

CREATE INDEX courier_connections_tenant_idx ON public.courier_connections (tenant_id, provider);

CREATE TRIGGER courier_connections_updated_at
BEFORE UPDATE ON public.courier_connections
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.shipping_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  name text NOT NULL,
  priority integer NOT NULL DEFAULT 100,
  conditions jsonb NOT NULL DEFAULT '{}',
  courier_connection_id uuid REFERENCES public.courier_connections (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX shipping_rules_tenant_priority_idx ON public.shipping_rules (tenant_id, priority);

CREATE TRIGGER shipping_rules_updated_at
BEFORE UPDATE ON public.shipping_rules
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.shipments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  order_id uuid REFERENCES public.orders (id),
  awb text NOT NULL,
  carrier text,
  status text NOT NULL DEFAULT 'created',
  label_storage_path text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, awb)
);

CREATE INDEX shipments_tenant_order_idx ON public.shipments (tenant_id, order_id);

CREATE TRIGGER shipments_updated_at
BEFORE UPDATE ON public.shipments
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.shipment_boxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL REFERENCES public.shipments (id) ON DELETE CASCADE,
  box_number integer NOT NULL,
  weight_kg numeric(12, 4),
  dimensions jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX shipment_boxes_tenant_shipment_idx ON public.shipment_boxes (tenant_id, shipment_id);

CREATE TABLE public.tracking_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL REFERENCES public.shipments (id) ON DELETE CASCADE,
  event_code text NOT NULL,
  event_at timestamptz NOT NULL,
  location text,
  raw_payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX tracking_events_tenant_shipment_idx ON public.tracking_events (tenant_id, shipment_id, event_at DESC);

CREATE TABLE public.ndr_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL REFERENCES public.shipments (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'open',
  reason text,
  resolution text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ndr_cases_tenant_status_idx ON public.ndr_cases (tenant_id, status);

CREATE TRIGGER ndr_cases_updated_at
BEFORE UPDATE ON public.ndr_cases
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.pickup_manifests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  manifest_number text NOT NULL,
  courier_connection_id uuid REFERENCES public.courier_connections (id),
  status text NOT NULL DEFAULT 'draft',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, manifest_number)
);

CREATE INDEX pickup_manifests_tenant_idx ON public.pickup_manifests (tenant_id, created_at DESC);

CREATE TABLE public.freight_reconciliation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  shipment_id uuid REFERENCES public.shipments (id),
  billed_amount numeric(14, 4) NOT NULL,
  expected_amount numeric(14, 4) NOT NULL,
  variance numeric(14, 4) NOT NULL,
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX freight_reconciliation_tenant_idx ON public.freight_reconciliation (tenant_id, status);

CREATE TABLE public.notification_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  event_type text NOT NULL,
  channels jsonb NOT NULL DEFAULT '[]',
  quiet_hours jsonb NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX notification_rules_tenant_event_idx ON public.notification_rules (tenant_id, event_type);

CREATE TRIGGER notification_rules_updated_at
BEFORE UPDATE ON public.notification_rules
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.user_notification_preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  channels jsonb NOT NULL DEFAULT '{}',
  chime_enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);

CREATE INDEX user_notification_preferences_tenant_user_idx ON public.user_notification_preferences (tenant_id, user_id);

CREATE TRIGGER user_notification_preferences_updated_at
BEFORE UPDATE ON public.user_notification_preferences
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  event_type text NOT NULL,
  external_order_id text,
  title text NOT NULL,
  body text,
  deep_link text,
  dedupe_key text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, dedupe_key)
);

CREATE INDEX notifications_tenant_created_idx ON public.notifications (tenant_id, created_at DESC);

CREATE TABLE public.notification_delivery_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  notification_id uuid REFERENCES public.notifications (id) ON DELETE CASCADE,
  channel text NOT NULL,
  status text NOT NULL,
  provider_response jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX notification_delivery_logs_tenant_idx ON public.notification_delivery_logs (tenant_id, created_at DESC);

CREATE TABLE public.ai_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  user_id uuid REFERENCES public.users (id),
  title text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ai_conversations_tenant_idx ON public.ai_conversations (tenant_id, created_at DESC);

CREATE TABLE public.ai_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES public.ai_conversations (id) ON DELETE CASCADE,
  role text NOT NULL,
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ai_messages_tenant_conversation_idx ON public.ai_messages (tenant_id, conversation_id);

CREATE TABLE public.ai_insights_digests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  digest_date date NOT NULL,
  summary jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, digest_date)
);

CREATE TABLE public.ai_forecast_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'completed',
  result jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ai_forecast_runs_tenant_idx ON public.ai_forecast_runs (tenant_id, created_at DESC);

CREATE TABLE public.ai_credit_balances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  credits_remaining bigint NOT NULL DEFAULT 0,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, period_start)
);

CREATE INDEX ai_credit_balances_tenant_idx ON public.ai_credit_balances (tenant_id, period_end);

CREATE TABLE public.ai_usage_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  feature text NOT NULL,
  credits_used integer NOT NULL DEFAULT 1,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ai_usage_logs_tenant_created_idx ON public.ai_usage_logs (tenant_id, created_at DESC);