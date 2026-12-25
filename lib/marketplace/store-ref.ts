/** A place a SKU can be listed: a manual store ("My stores") or a connected channel. Written `manual:<id>` / `channel:<id>`. */
export type StoreRef = { kind: "manual" | "channel"; id: string };

export const STORE_REF_PATTERN = /^(manual|channel):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** For values that already passed STORE_REF_PATTERN. */
export function parseStoreRef(value: string): StoreRef {
  const [kind, id] = value.split(":");
  return { kind: kind === "manual" ? "manual" : "channel", id: id ?? "" };
}
