import type { Instrumentation } from "next";

/** Emails the operator about errors that reached Next.js unhandled (pages, server actions, route handlers). */
export const onRequestError: Instrumentation.onRequestError = async (err, _request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // A closed browser tab is not a problem of the server.
  if (err instanceof Error && (err.name === "AbortError" || err.name === "ResponseAborted")) return;
  const { reportServerError } = await import("@/lib/email/ops-alerts");
  // The route pattern, not the URL: URLs hold ids, searches and tokens of public links.
  await reportServerError(err, `${context.routeType} ${context.routePath}`);
};
