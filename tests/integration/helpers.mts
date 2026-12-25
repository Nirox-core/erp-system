/** Shared integration-test plumbing: an in-memory cookie jar + real Supabase sign-in. */
import assert from "node:assert/strict";

import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";

// @ts-expect-error -- plain ESM dev script without type declarations
import { passSecondStep as passSecondStepJs, totpSecrets as totpSecretsJs } from "../../scripts/dev-users.mjs";
// @ts-expect-error -- plain ESM dev script without type declarations
import { totp as totpJs } from "../../scripts/totp.mjs";

export const totp = totpJs as (secret: string, nowMs?: number) => string;
/** email -> secret of every authenticator connected by the seed or by connectAuthenticator(). */
export const totpSecrets = totpSecretsJs as Map<string, string>;
const passSecondStep = passSecondStepJs as (client: ReturnType<typeof jarClient>, email: string) => Promise<void>;

export type Cookie = { name: string; value: string };

export class CookieJar {
  private jar = new Map<string, string>();
  getAll(): Cookie[] {
    return [...this.jar].map(([name, value]) => ({ name, value }));
  }
  get(name: string): Cookie | undefined {
    const value = this.jar.get(name);
    return value === undefined ? undefined : { name, value };
  }
  set(name: string, value: string): void {
    if (value === "") this.jar.delete(name);
    else this.jar.set(name, value);
  }
  delete(name: string): void {
    this.jar.delete(name);
  }
}

/** Mutable holder the `next/headers` mock reads from. */
export const requestState = { jar: new CookieJar() };

type JarLike = { getAll(): Cookie[]; set(name: string, value: string): void };

export function jarClient(jar: JarLike) {
  return createServerClient(process.env.SUPABASE_URL!, process.env.SUPABASE_PUBLISHABLE_KEY!, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (list) => list.forEach(({ name, value }) => jar.set(name, value)),
    },
  });
}

/** Real sign-in: the password, then a real code when the account has an authenticator the tests know. */
export async function signInto(jar: JarLike, email: string, password: string, options: { secondStep?: boolean } = {}): Promise<void> {
  const client = jarClient(jar);
  const { error } = await client.auth.signInWithPassword({ email, password });
  assert.equal(error, null, `sign-in failed for ${email}`);
  if (options.secondStep !== false) await passSecondStep(client, email);
}

export async function signInJar(email: string, password: string, options: { secondStep?: boolean } = {}): Promise<CookieJar> {
  const jar = new CookieJar();
  await signInto(jar, email, password, options);
  return jar;
}

/** What a new owner does on /mfa-setup: connects an authenticator to the login in `jar` and passes the second step. */
export async function connectAuthenticator(jar: JarLike, email: string): Promise<void> {
  const client = jarClient(jar);
  const { data, error } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "Test authenticator" });
  assert.equal(error, null, `enroll ${email}`);
  const verified = await client.auth.mfa.challengeAndVerify({ factorId: data!.id, code: totp(data!.totp.secret) });
  assert.equal(verified.error, null, `verify ${email}`);
  totpSecrets.set(email, data!.totp.secret);
}

export async function createAuthUser(email: string, password: string): Promise<void> {
  const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  assert.equal(error, null, `createUser ${email}`);
}

/** Server actions call redirect() on success; the mock throws this so tests can assert it. */
export class RedirectSignal extends Error {
  constructor(readonly url: string) {
    super(`redirect:${url}`);
  }
}

export async function expectRedirect(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof RedirectSignal) return err.url;
    throw err;
  }
  assert.fail("expected the action to redirect");
}
