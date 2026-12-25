import "server-only";

import { cookies } from "next/headers";
import { z } from "zod";

import { safeNext } from "@/lib/auth/sign-in-url";

/** Holds the one-time part of an emailed link between opening it and the person's click on "Continue". */
export const RESET_LINK_COOKIE = "oms_reset_link";
/** Set at /auth/callback, read by the confirmation page and its action. */
const COOKIE_PATH = "/reset-password";
/** As long as Supabase Auth accepts the link. */
const MAX_AGE_SECONDS = 60 * 60;

export const RESET_CONFIRM_PATH = "/reset-password/confirm";
export const RESET_LINK_FAILED_PATH = "/forgot-password?error=link_invalid";

const linkSchema = z.union([
  // The recovery email template (supabase/templates/recovery.html). Works on any device.
  z.object({ token_hash: z.string().min(20).max(200).regex(/^[\w-]+$/), type: z.literal("recovery") }),
  // Supabase's default link. Works only in the browser that asked for it, which holds the code verifier cookie.
  z.object({ code: z.string().min(8).max(200).regex(/^[\w-]+$/), next: z.string().max(2_000).optional() }),
]);
export type ResetLink = z.infer<typeof linkSchema>;

export function parseResetLink(input: unknown): ResetLink | null {
  const parsed = linkSchema.safeParse(input);
  if (!parsed.success) return null;
  return "code" in parsed.data ? { code: parsed.data.code, next: safeNext(parsed.data.next) ?? undefined } : parsed.data;
}

export async function storeResetLink(link: ResetLink): Promise<void> {
  (await cookies()).set(RESET_LINK_COOKIE, JSON.stringify(link), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: COOKIE_PATH,
    maxAge: MAX_AGE_SECONDS,
  });
}

/** Checked again like fresh input: a cookie can be edited in the browser. */
export async function readResetLink(): Promise<ResetLink | null> {
  const raw = (await cookies()).get(RESET_LINK_COOKIE)?.value;
  if (!raw) return null;
  try {
    return parseResetLink(JSON.parse(raw));
  } catch {
    return null; // not JSON: the same as no link
  }
}

export async function clearResetLink(): Promise<void> {
  (await cookies()).set(RESET_LINK_COOKIE, "", { path: COOKIE_PATH, maxAge: 0 });
}
