import { config } from "zod/v4/core";

/**
 * Runs before the app's own code. Zod otherwise tries `new Function` once per page to see whether it may compile schemas.
 * Our Content-Security-Policy forbids that, so every page with a form would report a violation of our own making.
 */
config({ jitless: true });
