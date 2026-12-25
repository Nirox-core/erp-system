/** Rules for a new password. Pure and shared: the browser shows the same rules. Messages are i18n keys. */
import { z } from "zod";

export const PASSWORD_MIN_LENGTH = 12;
/** Supabase Auth (bcrypt) refuses anything longer, counted in bytes. */
export const PASSWORD_MAX_BYTES = 72;

export type PasswordProblem = "password_too_short" | "password_too_long" | "password_needs_mix" | "password_mismatch" | "password_same" | "password_weak";

/** Each rule on its own, for ticking them off while someone types. */
export function passwordRules(v: string): { length: boolean; letters: boolean; mix: boolean } {
  return { length: v.length >= PASSWORD_MIN_LENGTH, letters: /\p{Ll}/u.test(v) && /\p{Lu}/u.test(v), mix: /[^\p{L}\s]/u.test(v) };
}

export const newPasswordSchema = z
  .string()
  .refine((v) => passwordRules(v).length, "password_too_short")
  .refine((v) => new TextEncoder().encode(v).length <= PASSWORD_MAX_BYTES, "password_too_long")
  .refine((v) => passwordRules(v).letters && passwordRules(v).mix, "password_needs_mix");

const pair = { newPassword: newPasswordSchema, confirmPassword: z.string().max(200) };
const matches = (v: { newPassword: string; confirmPassword: string }) => v.newPassword === v.confirmPassword;
const mismatch = { path: ["confirmPassword"], message: "password_mismatch" };

export const resetPasswordSchema = z.object(pair).refine(matches, mismatch);

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1, "password_required").max(200), ...pair })
  .refine(matches, mismatch)
  .refine((v) => v.newPassword !== v.currentPassword, { path: ["newPassword"], message: "password_same" });
