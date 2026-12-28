import type { AbstractIntlMessages } from "next-intl";

/** Namespaces only signed-in staff screens read. They name internal figures, so they never reach public HTML. */
const STAFF_ONLY = new Set(["catalog", "history", "quotations", "procurement", "reconciliation", "search", "nav", "logistics", "alerts"]);

/** Messages the root provider may serialize into every page; the dashboard layout provides the full set. */
export function publicMessages(all: AbstractIntlMessages): AbstractIntlMessages {
  const open = Object.fromEntries(Object.entries(all).filter(([namespace]) => !STAFF_ONLY.has(namespace)));
  const errors = all.errors;
  if (typeof errors === "object") {
    open.errors = Object.fromEntries(Object.entries(errors).filter(([code]) => code !== "margin_approval"));
  }
  return open;
}
