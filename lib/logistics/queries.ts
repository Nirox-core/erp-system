import "server-only";

import { sql } from "drizzle-orm";

import { COURIERS, isCourierProvider } from "@/adapters/courier/registry";
import type { CourierProfile, CourierProviderId, CourierRegion, CourierShipment, ManifestInput, PaymentMode, VolumetricUnit } from "@/adapters/courier/types";
import { can } from "@/lib/auth/rbac";
import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { fromDbAddress } from "@/lib/orders/dto";
import { withOrdersRead } from "@/lib/orders/queries";
import { flagIs, oneOf, oneOfIds, textKey } from "@/lib/search/compile";
import { defineList, requestFromParams, searchRows } from "@/lib/search/engine";

import { isLiveCourierEnabled } from "./credentials";
import type {
  CourierCatalogEntry,
  CourierConnectionDto,
  CourierStatus,
  DispatchQueueItem,
  ManifestDto,
  NdrCaseDto,
  Paged,
  RtoCandidateComponentDto,
  RtoCandidateDto,
  ShipmentDetail,
  ShipmentListItem,
  ShippingRuleDto,
} from "./dto";
import type { PackingSlipInput } from "./label";
import { canChangeShippingMode, orderShippingMode, type ShippingMode } from "./routing";
import { ruleConditionsSchema } from "./rules";
import { awbSchema, ndrFiltersSchema, pageSchema, shipmentFiltersSchema } from "./schemas";

/**
 * Phase 6 reads. Every function runs in the caller's verified tenant transaction (withOrdersRead:
 * DB-derived role + permission); RLS narrows sales_rep to shipments of their own orders and hides
 * freight from everyone but admins / operations managers. Columns are listed explicitly: secret
 * columns have no SELECT grant.
 */
const iso = (v: DbTimestamp | null): string | null => (v === null ? null : toIso(v));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Courier accounts and rules
// ---------------------------------------------------------------------------
/** Static carrier catalog for the connect form (no DB, no secrets). */
export function getCourierCatalog(): CourierCatalogEntry[] {
  const live = isLiveCourierEnabled();
  return Object.values(COURIERS).map((c) => ({
    id: c.id,
    name: c.name,
    regions: c.regions,
    profiles: c.profiles,
    credentialFields: c.credentialFields.map((f) => ({ ...f })),
    services: c.services.map((s) => ({ code: s.code, name: s.name, profile: s.profile })),
    volumetric: c.volumetric,
    liveCallsEnabled: live,
  }));
}

export type ConnectionRow = {
  id: string;
  provider: string;
  profile: CourierProfile;
  region: CourierRegion;
  sandbox: boolean;
  status: CourierStatus;
  display_name: string | null;
  external_account_ref: string | null;
  volumetric_divisor: string;
  volumetric_unit: VolumetricUnit;
  pickup_warehouse_id: string | null;
  last_error_code: string | null;
  last_used_at: DbTimestamp | null;
  updated_at: DbTimestamp;
};

export async function loadCourierRows(tx: DbTx): Promise<(ConnectionRow & { provider: CourierProviderId })[]> {
  const rows = await tx.execute<ConnectionRow>(sql`
    select id, provider, profile, region, sandbox, status, display_name, external_account_ref, volumetric_divisor::text as volumetric_divisor,
      volumetric_unit, pickup_warehouse_id, last_error_code, last_used_at, updated_at
    from public.courier_connections order by provider, profile, sandbox`);
  return rows.filter((r): r is ConnectionRow & { provider: CourierProviderId } => isCourierProvider(r.provider));
}

export async function listCourierConnections(): Promise<CourierConnectionDto[]> {
  return withOrdersRead("logistics.dispatch", async (tx, { role }) => {
    const rows = await loadCourierRows(tx);
    const manages = can(role, "logistics.couriers");
    const previews = manages
      ? await tx.execute<{
          connection_id: string;
          preview: Record<string, string>;
          credentials_set: boolean;
          credentials_updated_at: DbTimestamp | null;
          webhook_secret_set: boolean;
        }>(sql`select * from app.courier_credential_previews()`)
      : [];
    const byId = new Map([...previews].map((p) => [p.connection_id, p]));
    return rows.map((r) => {
      const p = byId.get(r.id);
      return {
        id: r.id,
        provider: r.provider,
        providerName: COURIERS[r.provider].name,
        profile: r.profile,
        region: r.region,
        sandbox: r.sandbox,
        status: r.status,
        displayName: r.display_name,
        accountRef: manages ? r.external_account_ref : null,
        volumetricDivisor: r.volumetric_divisor,
        volumetricUnit: r.volumetric_unit,
        pickupWarehouseId: r.pickup_warehouse_id,
        lastErrorCode: r.last_error_code,
        lastUsedAt: iso(r.last_used_at),
        updatedAt: toIso(r.updated_at),
        secrets: p
          ? {
              credentialsSet: p.credentials_set,
              preview: p.preview,
              credentialsUpdatedAt: iso(p.credentials_updated_at),
              webhookSecretSet: p.webhook_secret_set,
              webhookPath: `/api/webhooks/courier/${r.id}`,
            }
          : null,
      };
    });
  });
}

export async function loadShippingRules(tx: DbTx): Promise<ShippingRuleDto[]> {
  const rows = await tx.execute<{
    id: string;
    name: string;
    priority: number;
    is_active: boolean;
    courier_connection_id: string;
    service_code: string | null;
    conditions: unknown;
    created_at: DbTimestamp;
    updated_at: DbTimestamp;
  }>(sql`
    select id, name, priority, is_active, courier_connection_id, service_code, conditions, created_at, updated_at
    from public.shipping_rules order by priority, created_at, id`);
  return rows.flatMap((r) => {
    const conditions = ruleConditionsSchema.safeParse(r.conditions);
    if (!conditions.success) {
      // An unreadable condition must not turn into "matches everything".
      console.error(`[logistics] shipping rule ${r.id} has invalid conditions and was skipped`);
      return [];
    }
    return [{
      id: r.id,
      name: r.name,
      priority: r.priority,
      isActive: r.is_active,
      courierConnectionId: r.courier_connection_id,
      serviceCode: r.service_code,
      conditions: conditions.data,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }];
  });
}

export async function listShippingRules(): Promise<ShippingRuleDto[]> {
  return withOrdersRead("logistics.dispatch", (tx) => loadShippingRules(tx));
}

// ---------------------------------------------------------------------------
// Dispatch queue
// ---------------------------------------------------------------------------
export async function listDispatchQueue(input: unknown = {}): Promise<Paged<DispatchQueueItem>> {
  const f = pageSchema.parse(input ?? {});
  return withOrdersRead("logistics.dispatch", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      order_number: string | null;
      channel: string;
      source: string;
      payment_type: PaymentMode;
      b2b: boolean;
      status: string;
      shipping_mode: ShippingMode | null;
      stock_short: boolean;
      shipping_address: unknown;
      sla_due_at: DbTimestamp | null;
      placed_at: DbTimestamp | null;
      updated_at: DbTimestamp;
      total: number;
    }>(sql`
      select o.id, coalesce(o.order_number, o.external_order_id) as order_number, o.channel, o.source, o.payment_type,
        o.b2b_account_id is not null as b2b, o.status, o.shipping_mode, o.stock_short, o.shipping_address, o.sla_due_at, o.placed_at,
        o.updated_at, count(*) over ()::int as total
      from public.orders o
      where o.deleted_at is null and o.status in ('confirmed', 'packed')
        and not exists (select 1 from public.shipments s where s.tenant_id = o.tenant_id and s.order_id = o.id and s.status not in ('cancelled', 'failed'))
      order by o.sla_due_at nulls last, o.created_at, o.id
      limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`);
    return {
      page: f.page,
      pageSize: f.pageSize,
      total: rows[0]?.total ?? 0,
      rows: rows.map((r) => {
        const a = fromDbAddress(r.shipping_address);
        return {
          orderId: r.id,
          orderNumber: r.order_number,
          channel: r.channel,
          source: r.source,
          paymentType: r.payment_type,
          isB2b: r.b2b,
          status: r.status,
          shippingMode: orderShippingMode({ source: r.source, channel: r.channel, shippingMode: r.shipping_mode }),
          canChangeShippingMode: canChangeShippingMode(r),
          stockShort: r.stock_short,
          city: a.city,
          postalCode: a.postalCode,
          countryCode: a.countryCode,
          slaDueAt: iso(r.sla_due_at),
          placedAt: iso(r.placed_at),
          updatedAt: toIso(r.updated_at),
        };
      }),
    };
  });
}

/** The live shipment of an order, so "Ship / track" opens it instead of a second booking form. */
export async function getActiveShipmentId(orderId: string): Promise<string | null> {
  if (!UUID.test(orderId)) return null;
  return withOrdersRead("logistics.view", async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      select id from public.shipments where order_id = ${orderId}::uuid and status not in ('cancelled', 'failed')
      order by created_at desc limit 1`);
    return rows[0]?.id ?? null;
  });
}

// ---------------------------------------------------------------------------
// Shipments
// ---------------------------------------------------------------------------
type ShipmentRow = {
  id: string;
  order_id: string | null;
  order_number: string | null;
  awb: string | null;
  carrier: string | null;
  provider: string;
  route: ShipmentListItem["route"];
  sandbox: boolean;
  status: ShipmentListItem["status"];
  service_name: string | null;
  payment_mode: PaymentMode;
  cod_amount: string;
  currency: string | null;
  box_count: number;
  billable_weight_kg: string | null;
  dest_city: string | null;
  dest_region: string | null;
  dest_postal_code: string | null;
  dest_country: string | null;
  estimated_delivery_at: DbTimestamp | null;
  pickup_at: DbTimestamp | null;
  manifest_id: string | null;
  has_label: boolean;
  cancel_requested_at: DbTimestamp | null;
  last_error_code: string | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};
const SHIPMENT_COLUMNS = sql`
  s.id, s.order_id, coalesce(o.order_number, o.external_order_id) as order_number, s.awb, s.carrier, s.provider, s.route, s.sandbox, s.status,
  s.service_name, s.payment_mode, s.cod_amount::text as cod_amount, s.currency, s.box_count, s.billable_weight_kg::text as billable_weight_kg,
  s.dest_city, s.dest_region, s.dest_postal_code, s.dest_country, s.estimated_delivery_at, s.pickup_at, s.manifest_id,
  s.label_storage_path is not null as has_label, s.cancel_requested_at, s.last_error_code, s.created_at, s.updated_at`;

function toShipmentItem(r: ShipmentRow): ShipmentListItem {
  return {
    id: r.id,
    orderId: r.order_id,
    orderNumber: r.order_number,
    awb: r.awb,
    carrier: r.carrier,
    provider: r.provider,
    route: r.route,
    sandbox: r.sandbox,
    status: r.status,
    serviceName: r.service_name,
    paymentMode: r.payment_mode,
    codAmount: r.cod_amount,
    currency: r.currency,
    boxCount: r.box_count,
    billableWeightKg: r.billable_weight_kg,
    destination: { city: r.dest_city, region: r.dest_region, postalCode: r.dest_postal_code, country: r.dest_country },
    estimatedDeliveryAt: iso(r.estimated_delivery_at),
    pickupAt: iso(r.pickup_at),
    manifestId: r.manifest_id,
    hasLabel: r.has_label || (r.route === "manual" && r.awb !== null),
    cancelPending: r.cancel_requested_at !== null,
    lastErrorCode: r.last_error_code,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

const SHIPMENT_FROM = sql`public.shipments s left join public.orders o on o.tenant_id = s.tenant_id and o.id = s.order_id`;

export const SHIPMENT_LIST = defineList("shipments", "main", {
  read: (fn) => withOrdersRead("logistics.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => sql`select ${SHIPMENT_COLUMNS} from ${SHIPMENT_FROM}`,
  toDto: (r: ShipmentRow) => toShipmentItem(r),
  binding: {
    from: SHIPMENT_FROM,
    root: sql`s`,
    base: sql`true`,
    q: (pattern) => sql`s.awb ilike ${pattern} or o.order_number ilike ${pattern} or o.external_order_id ilike ${pattern}`,
    filters: {
      status: oneOf(sql`s.status`),
      provider: oneOf(sql`s.provider`),
      route: oneOf(sql`s.route`),
      paymentMode: oneOf(sql`s.payment_mode`),
      unmanifested: flagIs(sql`s.manifest_id is null and s.status in ('created', 'pickup_scheduled')`),
      warehouseId: oneOfIds(sql`s.warehouse_id`),
      createdDate: { at: sql`s.created_at` },
    },
    fields: {
      awb: sql`s.awb`,
      orderNumber: sql`coalesce(o.order_number, o.external_order_id)`,
      carrier: sql`coalesce(s.carrier, s.provider)`,
      destinationCity: sql`s.dest_city`,
      destinationPostalCode: sql`s.dest_postal_code`,
      codAmount: sql`s.cod_amount`,
      createdAt: { at: sql`s.created_at` },
    },
    groups: {
      status: { key: sql`s.status` },
      provider: { key: sql`s.provider`, label: sql`coalesce(s.carrier, s.provider)` },
      route: { key: sql`s.route` },
      paymentMode: { key: sql`s.payment_mode` },
      warehouse: { key: sql`s.warehouse_id`, lookup: (key) => sql`(select w.name from public.warehouses w where w.id = ${key}::uuid)` },
      destinationRegion: { key: textKey(sql`s.dest_region`), label: sql`btrim(s.dest_region)` },
      createdDate: { at: sql`s.created_at` },
    },
    sorts: { createdAt: sql`s.created_at`, awb: sql`s.awb` },
    tie: sql`s.id`,
  },
});

export function listShipments(input: unknown = {}): Promise<Paged<ShipmentListItem>> {
  return searchRows(SHIPMENT_LIST, requestFromParams(SHIPMENT_LIST, shipmentFiltersSchema.parse(input ?? {})));
}

type NdrRow = {
  id: string;
  shipment_id: string;
  awb: string | null;
  carrier: string | null;
  order_number: string | null;
  status: NdrCaseDto["status"];
  reason_code: string | null;
  reason: string | null;
  attempt_count: number;
  last_attempt_at: DbTimestamp | null;
  action_deadline_at: DbTimestamp | null;
  action: NdrCaseDto["action"];
  last_error_code: string | null;
  resolution: string | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};
const NDR_COLUMNS = sql`
  n.id, n.shipment_id, s.awb, s.carrier, coalesce(o.order_number, o.external_order_id) as order_number, n.status, n.reason_code, n.reason,
  n.attempt_count, n.last_attempt_at, n.action_deadline_at, n.action, n.last_error_code, n.resolution, n.created_at, n.updated_at`;
const NDR_FROM = sql`
  public.ndr_cases n join public.shipments s on s.tenant_id = n.tenant_id and s.id = n.shipment_id
  left join public.orders o on o.tenant_id = s.tenant_id and o.id = s.order_id`;

const toNdr = (r: NdrRow): NdrCaseDto => ({
  id: r.id,
  shipmentId: r.shipment_id,
  awb: r.awb,
  carrier: r.carrier,
  orderNumber: r.order_number,
  status: r.status,
  reasonCode: r.reason_code,
  reason: r.reason,
  attemptCount: r.attempt_count,
  lastAttemptAt: iso(r.last_attempt_at),
  actionDeadlineAt: iso(r.action_deadline_at),
  action: r.action,
  lastErrorCode: r.last_error_code,
  resolution: r.resolution,
  createdAt: toIso(r.created_at),
  updatedAt: toIso(r.updated_at),
});

export async function getShipmentDetail(shipmentId: string): Promise<ShipmentDetail | null> {
  if (!UUID.test(shipmentId)) return null;
  return withOrdersRead("logistics.view", async (tx, { role }) => {
    const head = await tx.execute<
      ShipmentRow & {
        label_format: ShipmentDetail["labelFormat"];
        dead_weight_kg: string | null;
        volumetric_weight_kg: string | null;
        transporter_name: string | null;
        vehicle_number: string | null;
        lr_number: string | null;
        eway_bill_number: string | null;
        eway_bill_valid_until: DbTimestamp | null;
        pickup_reference: string | null;
        cancel_reason: string | null;
        tracking_revoked: boolean;
        slug: string;
      }
    >(sql`
      select ${SHIPMENT_COLUMNS}, s.label_format, s.dead_weight_kg::text as dead_weight_kg, s.volumetric_weight_kg::text as volumetric_weight_kg,
        s.transporter_name, s.vehicle_number, s.lr_number, s.eway_bill_number, s.eway_bill_valid_until, s.pickup_reference, s.cancel_reason,
        (s.public_tracking_revoked_at is not null) as tracking_revoked, t.slug
      from public.shipments s join public.tenants t on t.id = s.tenant_id
      left join public.orders o on o.tenant_id = s.tenant_id and o.id = s.order_id
      where s.id = ${shipmentId}::uuid`);
    const r = head[0];
    if (!r) return null;
    const boxes = await tx.execute<{
      box_number: number;
      weight_kg: string;
      length_cm: string | null;
      width_cm: string | null;
      height_cm: string | null;
      billable_weight_kg: string | null;
      child_awb: string | null;
    }>(sql`
      select box_number, weight_kg::text as weight_kg, length_cm::text as length_cm, width_cm::text as width_cm, height_cm::text as height_cm,
        billable_weight_kg::text as billable_weight_kg, child_awb
      from public.shipment_boxes where shipment_id = ${shipmentId}::uuid order by box_number`);
    const events = await tx.execute<{
      id: string;
      status: ShipmentDetail["events"][number]["status"];
      event_code: string;
      event_at: DbTimestamp;
      location: string | null;
      description: string | null;
      source: string;
    }>(sql`
      select id, status, event_code, event_at, location, description, source
      from public.tracking_events where shipment_id = ${shipmentId}::uuid order by event_at desc, seq desc limit 200`);
    const ndr = await tx.execute<NdrRow>(sql`
      select ${NDR_COLUMNS} from ${NDR_FROM} where n.shipment_id = ${shipmentId}::uuid order by n.created_at desc`);
    const freight = can(role, "logistics.view_cost")
      ? await tx.execute<{ expected: string | null; billed: string | null; currency: string | null; cod: string; status: string }>(sql`
          select expected_amount::text as expected, billed_amount::text as billed, currency, cod_expected_amount::text as cod, status
          from public.freight_reconciliation where shipment_id = ${shipmentId}::uuid`)
      : [];
    const f = freight[0];
    return {
      ...toShipmentItem(r),
      labelFormat: r.label_format,
      deadWeightKg: r.dead_weight_kg,
      volumetricWeightKg: r.volumetric_weight_kg,
      transporterName: r.transporter_name,
      vehicleNumber: r.vehicle_number,
      lrNumber: r.lr_number,
      ewayBillNumber: r.eway_bill_number,
      ewayBillValidUntil: iso(r.eway_bill_valid_until),
      pickupReference: r.pickup_reference,
      cancelReason: r.cancel_reason,
      trackingRevoked: r.tracking_revoked,
      trackingPath: r.awb && !r.tracking_revoked && !["cancelled", "failed"].includes(r.status) ? `/track/${r.slug}/${r.awb}` : null,
      boxes: boxes.map((b) => ({
        number: b.box_number,
        weightKg: b.weight_kg,
        lengthCm: b.length_cm,
        widthCm: b.width_cm,
        heightCm: b.height_cm,
        billableWeightKg: b.billable_weight_kg,
        childAwb: b.child_awb,
      })),
      events: events.map((e) => ({
        id: e.id,
        status: e.status,
        code: e.event_code,
        at: toIso(e.event_at),
        location: e.location,
        description: e.description,
        source: e.source,
      })),
      ndr: ndr.map(toNdr),
      freight: f ? { quoted: f.expected, billed: f.billed, currency: f.currency, codExpected: f.cod, status: f.status } : null,
    };
  });
}

export async function listNdrCases(input: unknown = {}): Promise<Paged<NdrCaseDto>> {
  const f = ndrFiltersSchema.parse(input ?? {});
  return withOrdersRead("logistics.dispatch", async (tx) => {
    const rows = await tx.execute<NdrRow & { total: number }>(sql`
      select ${NDR_COLUMNS}, count(*) over ()::int as total from ${NDR_FROM}
      where (${f.status ?? null}::text is null or n.status = ${f.status ?? null}::text)
      order by (n.status = 'open') desc, n.action_deadline_at nulls last, n.id
      limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`);
    return { page: f.page, pageSize: f.pageSize, total: rows[0]?.total ?? 0, rows: rows.map(toNdr) };
  });
}

export async function listManifests(input: unknown = {}): Promise<Paged<ManifestDto>> {
  const f = pageSchema.parse(input ?? {});
  return withOrdersRead("logistics.dispatch", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      manifest_number: string;
      provider: string;
      carrier: string | null;
      status: ManifestDto["status"];
      shipments: number;
      handed_over_at: DbTimestamp | null;
      created_at: DbTimestamp;
      total: number;
    }>(sql`
      select m.id, m.manifest_number, m.provider, m.carrier, m.status, m.handed_over_at, m.created_at, count(*) over ()::int as total,
        (select count(*)::int from public.shipments s where s.tenant_id = m.tenant_id and s.manifest_id = m.id) as shipments
      from public.pickup_manifests m order by m.created_at desc, m.id
      limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`);
    return {
      page: f.page,
      pageSize: f.pageSize,
      total: rows[0]?.total ?? 0,
      rows: rows.map((r) => ({
        id: r.id,
        manifestNumber: r.manifest_number,
        provider: r.provider,
        carrier: r.carrier,
        status: r.status,
        shipmentCount: r.shipments,
        handedOverAt: iso(r.handed_over_at),
        createdAt: toIso(r.created_at),
      })),
    };
  });
}

/** Scan lookup for the receiving desk: what went out, what already came back. */
export async function getRtoCandidate(awb: string): Promise<RtoCandidateDto | null> {
  const parsed = awbSchema.safeParse(awb);
  if (!parsed.success) return null;
  return withOrdersRead("logistics.rto", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      awb: string;
      carrier: string | null;
      status: RtoCandidateDto["status"];
      order_id: string;
      order_number: string | null;
    }>(sql`
      select s.id, s.awb, s.carrier, s.status, o.id as order_id, coalesce(o.order_number, o.external_order_id) as order_number
      from public.shipments s join public.orders o on o.tenant_id = s.tenant_id and o.id = s.order_id and o.deleted_at is null
      where s.awb = ${parsed.data}
        -- Multi-carton labels barcode the child AWB; both resolve to the shipment.
        or exists (select 1 from public.shipment_boxes b where b.tenant_id = s.tenant_id and b.shipment_id = s.id and b.child_awb = ${parsed.data})`);
    const r = rows[0];
    if (!r) return null;
    const items = await tx.execute<{
      id: string; product_id: string | null; track_expiry: boolean; sku: string | null; name: string; shipped: string; received: string; remaining: string;
    }>(sql`
      select i.id, i.product_id, coalesce(p.track_expiry, false) as track_expiry, i.sku, i.name, i.fulfilled_qty::text as shipped,
        i.returned_qty::text as received, (i.fulfilled_qty - i.returned_qty)::text as remaining
      from public.order_items i left join public.products p on p.tenant_id = i.tenant_id and p.id = i.product_id
      where i.order_id = ${r.order_id}::uuid and p.item_kind is distinct from 'service' order by i.line_no`);
    // Combo lines: shipped component units = fulfilled sets x qty per set (same rule as app.order_stock_apply).
    const comps = await tx.execute<{
      id: string;
      order_item_id: string;
      component_product_id: string;
      track_expiry: boolean;
      sku: string;
      name: string;
      qty_per_bundle: string;
      shipped: string;
      received: string;
      remaining: string;
    }>(sql`
      select c.id, c.order_item_id, c.component_product_id, coalesce(p.track_expiry, false) as track_expiry, c.sku, c.name, c.qty_per_bundle::text as qty_per_bundle,
        round(i.fulfilled_qty * c.qty_per_bundle, 4)::text as shipped, c.returned_qty::text as received,
        greatest(round(i.fulfilled_qty * c.qty_per_bundle, 4) - c.returned_qty, 0)::text as remaining
      from public.order_item_components c
      join public.order_items i on i.tenant_id = c.tenant_id and i.id = c.order_item_id
      left join public.products p on p.tenant_id = c.tenant_id and p.id = c.component_product_id
      where c.order_id = ${r.order_id}::uuid order by c.order_item_id, c.sku`);
    const days = await tx.execute<{ today: string }>(sql`select app.tenant_today(app.current_tenant_id())::text as today`);
    const shipped = await tx.execute<{ id: string; product_id: string; batch_number: string; expiry_date: string; quantity: string }>(sql`
      select a.batch_id as id, a.product_id, sb.batch_number, sb.expiry_date::text as expiry_date, (a.fulfilled_qty - a.returned_qty)::text as quantity
      from public.stock_batch_allocations a
      join public.stock_batches sb on sb.tenant_id = a.tenant_id and sb.id = a.batch_id
      where a.reference_type = 'order' and a.reference_id = ${r.order_id}::uuid and a.fulfilled_qty > a.returned_qty
      order by sb.expiry_date, sb.id`);
    const byItem = new Map<string, RtoCandidateComponentDto[]>();
    for (const c of comps) {
      const list = byItem.get(c.order_item_id) ?? [];
      list.push({
        componentId: c.id,
        productId: c.component_product_id,
        trackExpiry: c.track_expiry,
        sku: c.sku,
        name: c.name,
        qtyPerBundle: c.qty_per_bundle,
        shipped: c.shipped,
        received: c.received,
        remaining: c.remaining,
      });
      byItem.set(c.order_item_id, list);
    }
    return {
      shipmentId: r.id,
      awb: r.awb,
      carrier: r.carrier,
      status: r.status,
      receivable: r.status === "rto_in_transit" || r.status === "rto_delivered",
      orderId: r.order_id,
      orderNumber: r.order_number,
      today: days[0]!.today,
      batches: shipped.map((b) => ({ id: b.id, productId: b.product_id, batchNumber: b.batch_number, expiryDate: b.expiry_date, quantity: b.quantity })),
      items: items.map((i) => {
        const components = byItem.get(i.id) ?? [];
        return {
          orderItemId: i.id,
          productId: i.product_id,
          trackExpiry: i.track_expiry && components.length === 0,
          sku: i.sku,
          name: i.name,
          isBundle: components.length > 0,
          shipped: i.shipped,
          received: i.received,
          remaining: i.remaining,
          components,
        };
      }),
    };
  });
}

// ---------------------------------------------------------------------------
// Documents (server only: these carry the buyer's address and phone for printing)
// ---------------------------------------------------------------------------
export type ShipmentDocument = { route: ShipmentListItem["route"]; labelPath: string | null; shipment: CourierShipment; packing: PackingSlipInput };

export async function loadShipmentDocument(tx: DbTx, shipmentId: string): Promise<ShipmentDocument | null> {
  const rows = await tx.execute<{
    id: string;
    route: ShipmentListItem["route"];
    label_storage_path: string | null;
    awb: string | null;
    carrier: string | null;
    service_code: string | null;
    service_name: string | null;
    label_format: CourierShipment["labelFormat"];
    payment_mode: PaymentMode;
    cod_amount: string;
    currency: string | null;
    billable: string | null;
    eway_bill_number: string | null;
    eway_until: string | null;
    vehicle_number: string | null;
    lr_number: string | null;
    order_number: string | null;
    customer_name: string | null;
    customer_phone: string | null;
    shipping_address: unknown;
    seller: string;
    wh_address: unknown;
  }>(sql`
    select s.id, s.route, s.label_storage_path, s.awb, s.carrier, s.service_code, s.service_name, s.label_format, s.payment_mode,
      s.cod_amount::text as cod_amount, s.currency, s.billable_weight_kg::text as billable, s.eway_bill_number,
      to_char(s.eway_bill_valid_until at time zone coalesce(t.timezone, 'UTC'), 'YYYY-MM-DD HH24:MI') as eway_until, s.vehicle_number, s.lr_number,
      coalesce(o.order_number, o.external_order_id) as order_number, o.customer_name, o.customer_phone, o.shipping_address,
      t.name as seller, w.address as wh_address
    from public.shipments s join public.tenants t on t.id = s.tenant_id
    left join public.orders o on o.tenant_id = s.tenant_id and o.id = s.order_id
    left join public.warehouses w on w.tenant_id = s.tenant_id and w.id = s.warehouse_id
    where s.id = ${shipmentId}::uuid`);
  const r = rows[0];
  if (!r) return null;
  const boxes = await tx.execute<{
    box_number: number;
    weight_kg: string;
    length_cm: string | null;
    width_cm: string | null;
    height_cm: string | null;
    child_awb: string | null;
    items: { sku: string | null; name: string; quantity: string }[];
  }>(sql`
    select b.box_number, b.weight_kg::text as weight_kg, b.length_cm::text as length_cm, b.width_cm::text as width_cm, b.height_cm::text as height_cm,
      b.child_awb, (select coalesce(jsonb_agg(jsonb_build_object('sku', i.sku, 'name', i.name, 'quantity', c.value->>'quantity') order by i.line_no), '[]'::jsonb)
        from jsonb_array_elements(b.contents) c join public.order_items i on i.tenant_id = b.tenant_id and i.id = (c.value->>'order_item_id')::uuid) as items
    from public.shipment_boxes b where b.shipment_id = ${shipmentId}::uuid order by b.box_number`);
  const to = { name: r.customer_name ?? "Customer", phone: r.customer_phone, ...fromDbAddress(r.shipping_address) };
  const orderNumber = r.order_number ?? r.id.slice(0, 8);
  const cartons = boxes.map((b) => ({
    number: b.box_number,
    weightKg: b.weight_kg,
    lengthCm: b.length_cm,
    widthCm: b.width_cm,
    heightCm: b.height_cm,
    childAwb: b.child_awb,
  }));
  return {
    route: r.route,
    labelPath: r.label_storage_path,
    shipment: {
      id: r.id,
      awb: r.awb,
      carrier: r.carrier,
      serviceCode: r.service_code,
      serviceName: r.service_name,
      orderNumber,
      labelFormat: r.label_format,
      paymentMode: r.payment_mode,
      codAmount: r.cod_amount,
      currency: r.currency,
      billableWeightKg: r.billable,
      ewayBillNumber: r.eway_bill_number,
      from: { name: r.seller, phone: null, ...fromDbAddress(r.wh_address) },
      to,
      boxes: cartons,
    },
    packing: {
      orderNumber,
      awb: r.awb,
      carrier: r.carrier,
      lrNumber: r.lr_number,
      vehicleNumber: r.vehicle_number,
      ewayBillNumber: r.eway_bill_number,
      ewayBillValidUntil: r.eway_until,
      sellerName: r.seller,
      to,
      boxes: cartons.map((c, i) => ({ ...c, contents: boxes[i].items })),
    },
  };
}

export async function loadManifestDocument(tx: DbTx, manifestId: string): Promise<{ storagePath: string | null; manifest: ManifestInput } | null> {
  const rows = await tx.execute<{
    manifest_number: string;
    storage_path: string | null;
    provider: string;
    carrier: string | null;
    seller: string;
    location: string | null;
    created: string;
  }>(sql`
    select m.manifest_number, m.storage_path, m.provider, m.carrier, t.name as seller, w.name as location,
      to_char(m.created_at at time zone coalesce(t.timezone, 'UTC'), 'YYYY-MM-DD HH24:MI') as created
    from public.pickup_manifests m join public.tenants t on t.id = m.tenant_id
    left join public.warehouses w on w.tenant_id = m.tenant_id and w.id = m.warehouse_id
    where m.id = ${manifestId}::uuid`);
  const m = rows[0];
  if (!m) return null;
  const shipments = await tx.execute<{
    awb: string | null;
    lr_number: string | null;
    order_number: string | null;
    box_count: number;
    weight: string;
    dest: string;
    cod_amount: string;
    currency: string | null;
    sandbox: boolean;
  }>(sql`
    select s.awb, s.lr_number, coalesce(o.order_number, o.external_order_id) as order_number, s.box_count,
      coalesce(s.dead_weight_kg, 0)::text as weight, concat_ws(' ', s.dest_city, s.dest_postal_code) as dest, s.cod_amount::text as cod_amount, s.currency, s.sandbox
    from public.shipments s left join public.orders o on o.tenant_id = s.tenant_id and o.id = s.order_id
    where s.manifest_id = ${manifestId}::uuid order by s.created_at, s.id`);
  return {
    storagePath: m.storage_path,
    manifest: {
      manifestNumber: m.manifest_number,
      carrier: m.carrier ?? m.provider,
      sellerName: m.seller,
      location: m.location,
      createdAt: m.created,
      sandbox: shipments.some((s) => s.sandbox),
      shipments: shipments.map((s) => ({
        awb: s.lr_number ?? s.awb ?? "-",
        orderNumber: s.order_number ?? "-",
        boxes: s.box_count,
        weightKg: s.weight,
        destination: s.dest,
        codAmount: s.cod_amount,
        currency: s.currency,
      })),
    },
  };
}
