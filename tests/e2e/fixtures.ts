import { totp } from "../../scripts/totp.mjs";
import { test as base, expect, type Page, type Request } from "@playwright/test";

export type UserKey = "admin" | "ops" | "sales" | "viewer" | "warehouse" | "newbie";

type Credentials = { email: string; password: string; totpSecret: string | null };

export function credentials(key: UserKey): Credentials {
  const users = JSON.parse(process.env.E2E_USERS ?? "{}") as Record<string, Credentials>;
  const cred = users[key];
  if (!cred) throw new Error(`E2E_USERS has no ${key}; run via npm run test:e2e`);
  return cred;
}

/** The current code of this user's authenticator app. */
export function authenticatorCode(key: UserKey): string {
  const { totpSecret } = credentials(key);
  if (!totpSecret) throw new Error(`${key} has no authenticator`);
  return (totp as (secret: string) => string)(totpSecret);
}

type ConsoleGuard = {
  /** Console messages matching these patterns are expected (e.g. a deliberate 403 document). */
  allow: (pattern: RegExp) => void;
};

const inFlight = new WeakMap<Page, Set<Request>>();

function trackRequests(page: Page): void {
  const pending = new Set<Request>();
  inFlight.set(page, pending);
  page.on("request", (r) => pending.add(r));
  page.on("requestfinished", (r) => pending.delete(r));
  page.on("requestfailed", (r) => pending.delete(r));
}

/** "networkidle" for the fixture page: 500 ms with nothing in flight. */
export async function waitForNetworkQuiet(page: Page): Promise<void> {
  const pending = inFlight.get(page);
  if (!pending) return page.waitForLoadState("networkidle");
  await page.waitForLoadState("load");
  let quietSince = Date.now();
  await expect
    .poll(
      () => {
        if (pending.size > 0) quietSince = Date.now();
        return Date.now() - quietSince >= 500;
      },
      { timeout: 30_000, intervals: [100] }
    )
    .toBe(true);
}

/**
 * Every test fails on browser console errors, uncaught page errors, or React hydration
 * warnings (dev server, so React reports them verbosely).
 */
export const test = base.extend<{ consoleGuard: ConsoleGuard }>({
  consoleGuard: [
    async ({ page }, use) => {
      const problems: string[] = [];
      const allowed: RegExp[] = [];
      page.on("console", (msg) => {
        const text = msg.text();
        const hydration = /hydrat|did not match|server rendered html/i.test(text);
        if ((msg.type() === "error" || hydration) && !allowed.some((re) => re.test(text))) {
          problems.push(`[console.${msg.type()}] ${text}`);
        }
      });
      trackRequests(page);
      page.on("pageerror", (err) => problems.push(`[pageerror] ${err.message}`));
      await use({ allow: (re) => allowed.push(re) });
      expect(problems, problems.join("\n")).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

export async function signIn(page: Page, key: UserKey, next?: string): Promise<void> {
  const { email, password } = credentials(key);
  await page.goto(next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"), { timeout: 60_000 });
  if (new URL(page.url()).pathname !== "/mfa-challenge") return;
  await page.locator('input[name="code"]').fill(authenticatorCode(key));
  await page.locator('input[name="code"]').press("Enter");
  await page.waitForURL((url) => url.pathname !== "/mfa-challenge", { timeout: 60_000 });
}

/** No horizontal page overflow at the current viewport. */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  // Not window.innerWidth: a mobile browser widens it to fit overflowing content, hiding the overflow.
  const width = page.viewportSize()!.width;
  expect(scrollWidth, `page is ${scrollWidth}px wide at a ${width}px viewport`).toBeLessThanOrEqual(width);
}

export async function screenCheck(page: Page): Promise<void> {
  await waitForNetworkQuiet(page);
  await expectNoHorizontalOverflow(page);
}
