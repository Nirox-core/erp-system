const SECTIONS = ["catalog", "logistics", "reconciliation", "procurement", "b2b", "crm", "quotations", "inventory", "orders", "integrations", "invoices"];

/** Stored links only ever open one of our own screens; anything else (schemes, //host, odd characters) is dropped. */
export function safeAppPath(link: string | null | undefined): string | null {
  if (!link || link.length > 300 || !/^\/[a-z0-9-]+(?:\/[a-zA-Z0-9-]+)*(?:\?[A-Za-z0-9_=&%.-]*)?$/.test(link)) return null;
  return SECTIONS.includes(link.slice(1).split(/[/?]/, 1)[0]) ? link : null;
}
