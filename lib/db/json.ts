/** snake_case RPC JSON -> camelCase DTO. Audit payloads keep their stored keys. */
const VERBATIM = new Set(["old_values", "new_values", "metadata"]);

function camel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

export function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [camel(k), VERBATIM.has(k) ? v : camelizeKeys(v)]));
}

/** The shape is guaranteed by our own versioned RPC, which is covered by pgTAP and integration tests. */
export function rpcDto<T>(value: unknown, rpc: string): T {
  if (value === null || value === undefined) throw new Error(`${rpc} returned no result`);
  return camelizeKeys(value) as T;
}
