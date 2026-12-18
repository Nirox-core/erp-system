const OPEN_ORDER = new Set(["pending", "confirmed", "packed", "shipped"]);

export function orderTags(
  order: { status: string; paymentType: string; slaDueAt: string | null },
  nowMs: number
): Array<"sla" | "overdue" | "cod"> {
  const tags: Array<"sla" | "overdue" | "cod"> = [];
  if (order.paymentType === "cod") tags.push("cod");
  if (!order.slaDueAt || !OPEN_ORDER.has(order.status)) return tags;
  const due = new Date(order.slaDueAt).getTime();
  if (Number.isNaN(due)) return tags;
  if (due < nowMs) tags.push("overdue");
  else if (due - nowMs <= 4 * 60 * 60 * 1000) tags.push("sla");
  return tags;
}

export function invoiceIsOverdue(row: { dueDate: string | null; balanceDue: string; status: string }, today: string): boolean {
  if (!row.dueDate || row.status === "void" || row.status === "paid") return false;
  if (row.dueDate >= today) return false;
  return !/^0+(\.0+)?$/.test(row.balanceDue);
}
