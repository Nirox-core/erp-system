/** A place a SKU can be listed: a manual store ("My stores") or a connected channel. Written `manual:<id>` / `channel:<id>`. */
export type StoreRef = { kind: "manual" | "channel"; id: string };

export const STORE_REF_PATTERN = /^(manual|channel):[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;

/** For values that already passed STORE_REF_PATTERN. */
export function parseStoreRef(value: string): StoreRef {
  const [kind, id] = value.split(":");
  return { kind: kind === "manual" ? "manual" : "channel", id: id ?? "" };
}
