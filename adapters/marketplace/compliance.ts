/**
 * Compliance mapper: checks a listing against the connector's required attributes and
 * regional rules before (sandbox) or instead of (live pre-flight) calling the marketplace.
 * Messages are English fallbacks; `code` is the i18n key (`marketplace.issues.<code>`).
 */
import { compareDecimal, isDecimal } from "../../lib/marketplace/decimal.ts";

import { CONNECTORS, type AttributeField } from "./registry.ts";
import type { ConnectorId, ListingInput, ValidationIssue } from "./types.ts";

const LABELS: Record<string, string> = {
  hsn: "HSN Code",
  brand: "Brand",
  productType: "Product Type",
  fsn: "Flipkart FSN",
  procurementSlaDays: "Procurement SLA",
  shippingFeeLocal: "Local Shipping Fee",
  shippingFeeZonal: "Zonal Shipping Fee",
  shippingFeeNational: "National Shipping Fee",
  category: "Category",
  categoryId: "Category",
  condition: "Condition",
  gtin: "GTIN / Barcode",
};

const INDIA_MRP_CONNECTORS: readonly ConnectorId[] = ["amazon_in", "flipkart", "meesho"];

function snake(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

function issue(code: string, field: string | null, message: string): ValidationIssue {
  return { code, field, message };
}

/** Attribute value with the catalog fallback applied; empty strings count as missing. */
export function resolveAttribute(input: ListingInput, field: AttributeField): unknown {
  const raw = input.attributes[field.key];
  if (raw !== undefined && raw !== null && !(typeof raw === "string" && raw.trim() === "")) return raw;
  switch (field.fallback) {
    case "hsnSac":
      return input.product.hsnSac;
    case "brand":
      return input.product.brand;
    case "barcode":
      return input.product.barcode;
    case "category":
      return input.product.category;
    default:
      return null;
  }
}

function kindIssue(field: AttributeField, value: unknown): ValidationIssue | null {
  const label = LABELS[field.key] ?? field.key;
  switch (field.kind) {
    case "integer":
      if (!(typeof value === "number" && Number.isInteger(value)) && !(typeof value === "string" && /^\d{1,6}$/.test(value))) {
        return issue(`invalid_${snake(field.key)}`, field.key, `Invalid ${label}`);
      }
      return null;
    case "money":
      if (!isDecimal(typeof value === "number" ? String(value) : value) || String(value).trim().startsWith("-")) {
        return issue(`invalid_${snake(field.key)}`, field.key, `Invalid ${label}`);
      }
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : issue(`invalid_${snake(field.key)}`, field.key, `Invalid ${label}`);
    case "code":
      return typeof value === "string" && /^[\x21-\x7e]{1,120}$/.test(value)
        ? null
        : issue(`invalid_${snake(field.key)}`, field.key, `Invalid ${label}`);
    default:
      return typeof value === "string" && value.trim().length <= 200
        ? null
        : issue(`invalid_${snake(field.key)}`, field.key, `Invalid ${label}`);
  }
}

export function checkListingCompliance(connectorId: ConnectorId, input: ListingInput): ValidationIssue[] {
  const def = CONNECTORS[connectorId];
  const issues: ValidationIssue[] = [];

  const title = input.title.trim();
  if (!title) issues.push(issue("missing_title", "title", "Missing Title"));
  else if (title.length > 200) issues.push(issue("title_too_long", "title", "Title must be 200 characters or fewer"));

  if (connectorId !== "sandbox_simulator") {
    if (!input.sellingPrice) issues.push(issue("missing_price", "sellingPrice", "Missing Selling Price"));
    if (!input.currency) issues.push(issue("missing_currency", "currency", "Missing Currency"));
  }
  if (INDIA_MRP_CONNECTORS.includes(connectorId)) {
    if (!input.mrp) issues.push(issue("missing_mrp", "mrp", "Missing MRP"));
    else if (input.sellingPrice && compareDecimal(input.sellingPrice, input.mrp) > 0) {
      issues.push(issue("price_above_mrp", "sellingPrice", "Selling Price cannot exceed MRP"));
    }
  }

  for (const field of def.attributes) {
    const value = resolveAttribute(input, field);
    const missing = value === null || value === undefined || (typeof value === "string" && value.trim() === "");
    if (missing) {
      if (field.required) {
        issues.push(issue(`missing_${snake(field.key)}`, field.key, `Missing ${LABELS[field.key] ?? field.key}`));
      }
      continue;
    }
    const bad = kindIssue(field, value);
    if (bad) {
      issues.push(bad);
      continue;
    }
    if (field.key === "hsn" && !/^\d{4}(\d{2}){0,2}$/.test(String(value))) {
      issues.push(issue("invalid_hsn", "hsn", "HSN Code must be 4, 6, or 8 digits"));
    }
    if (field.key === "gtin" && !/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(String(value))) {
      issues.push(issue("invalid_gtin", "gtin", "GTIN must be 8, 12, 13, or 14 digits"));
    }
    if (field.key === "productType" && def.family === "amazon" && !/^[A-Z][A-Z0-9_]{1,59}$/.test(String(value))) {
      issues.push(issue("invalid_product_type", "productType", "Amazon Product Type must be an upper-case PTD name"));
    }
    if (field.key === "procurementSlaDays") {
      const days = Number(value);
      if (days < 1 || days > 30) {
        issues.push(issue("invalid_procurement_sla_days", "procurementSlaDays", "Procurement SLA must be 1-30 days"));
      }
    }
  }
  return issues;
}
