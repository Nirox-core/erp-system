/** Shared integration-test plumbing: an in-memory cookie jar + real Supabase sign-in. */
import assert from "node:assert/strict";

import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";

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

export async function signInJar(email: string, password: string): Promise<CookieJar> {
  const jar = new CookieJar();
  const client = createServerClient(process.env.SUPABASE_URL!, process.env.SUPABASE_PUBLISHABLE_KEY!, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (list) => list.forEach(({ name, value }) => jar.set(name, value)),
    },
  });
  const { error } = await client.auth.signInWithPassword({ email, password });
  assert.equal(error, null, `sign-in failed for ${email}`);
  return jar;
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
