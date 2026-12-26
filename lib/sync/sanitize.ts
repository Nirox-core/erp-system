/**
 * Last-line scrub for adapter messages before they reach sync_jobs / sync_logs / the UI.
 * Adapters already avoid echoing secrets; this catches bearer tokens, key=value secrets,
 * long opaque strings, and email addresses (buyer PII) that an upstream error might include.
 */
export function sanitizeAdapterMessage(message: string): string {
  return message
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\b(bearer|basic)\s+[^\s,;]+/gi, "$1 [redacted]")
    .replace(/\b(token|secret|password|api[_-]?key|access[_-]?key|client[_-]?secret|authorization)\b\s*[:=]\s*[^\s,;&]+/gi, "$1=[redacted]")
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, "[redacted]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300)
    // Half an emoji (cut here or by the marketplace) is not valid JSON text for Postgres.
    .replace(/\p{Surrogate}/gu, "");
}
