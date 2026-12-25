/** Rules for a new password. Pure and shared: Step 2 shows the same rules in the browser. Messages are i18n keys. */
import { z } from "zod";

export const PASSWORD_MIN_LENGTH = 12;
/** Supabase Auth (bcrypt) refuses anything longer, counted in bytes. */
export const PASSWORD_MAX_BYTES = 72;

export type PasswordProblem = "password_too_short" | "password_too_long" | "password_needs_mix" | "password_mismatch" | "password_same" | "password_weak";

export const newPasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, "password_too_short")
  .refine((v) => new TextEncoder().encode(v).length <= PASSWORD_MAX_BYTES, "password_too_long")
  .refine((v) => /\p{Ll}/u.test(v) && /\p{Lu}/u.test(v) && /[^\p{L}\s]/u.test(v), "password_needs_mix");

const pair = { newPassword: newPasswordSchema, confirmPassword: z.string().max(200) };
const matches = (v: { newPassword: string; confirmPassword: string }) => v.newPassword === v.confirmPassword;
const mismatch = { path: ["confirmPassword"], message: "password_mismatch" };

export const resetPasswordSchema = z.object(pair).refine(matches, mismatch);

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1, "password_required").max(200), ...pair })
  .refine(matches, mismatch)
  .refine((v) => v.newPassword !== v.currentPassword, { path: ["newPassword"], message: "password_same" });
