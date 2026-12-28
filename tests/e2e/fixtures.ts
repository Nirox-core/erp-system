import { readFile } from "node:fs/promises";
import path from "node:path";

import { totp } from "../../scripts/totp";
import { test as base, expect, type Page, type Request } from "@playwright/test";

const DEV_EMAIL_CODE_PATH = path.join(process.cwd(), "tmp", "email-otp-dev.json");

export async function readDevEmailCode(): Promise<string> {
  for (let i = 0; i < 40; i++) {
    try {
      const raw = await readFile(DEV_EMAIL_CODE_PATH, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && "code" in parsed && typeof (parsed as { code: string }).code === "string") {
        return (parsed as { code: string }).code;
      }
    } catch {
      // wait for auto-send on /mfa-challenge
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`No dev email code in ${DEV_EMAIL_CODE_PATH}; sign in once or run npm run dev:email-code`);
}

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
  return totp(totpSecret);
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

/** Finish `/mfa-challenge` with a dev email code or optional TOTP for seeded dev users. */
export async function finishMfaChallenge(page: Page, key?: UserKey): Promise<void> {
  if (new URL(page.url()).pathname !== "/mfa-challenge") return;
  const totpSecret = key ? credentials(key).totpSecret : null;
  if (totpSecret) {
    await page.getByRole("button", { name: /authenticator app/i }).click();
    await page.locator('input[name="code"]').fill(authenticatorCode(key!));
    await page.getByRole("button", { name: /^Continue$/ }).click();
  } else {
    await page.locator('input[name="code"]').fill(await readDevEmailCode());
    await page.getByRole("button", { name: /Verify code/i }).click();
  }
  await page.waitForURL((url) => url.pathname !== "/mfa-challenge", { timeout: 60_000 });
}

export async function signIn(page: Page, key: UserKey, next?: string): Promise<void> {
  const { email, password } = credentials(key);
  await page.goto(next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"), { timeout: 60_000 });
  await finishMfaChallenge(page, key);
}

/** No horizontal page overflow at the current viewport. */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  // Not window.innerWidth: a mobile browser widens it to fit overflowing content, hiding the overflow.
  const width = page.viewportSize()!.width;
  expect(scrollWidth, `page is ${scrollWidth}px wide at a ${width}px viewport`).toBeLessThanOrEqual(width);
}

let shot = 0;

export async function screenCheck(page: Page): Promise<void> {
  await waitForNetworkQuiet(page);
  await expectNoHorizontalOverflow(page);
  // For looking at the screens: E2E_SHOTS=<folder> npm run test:e2e
  if (process.env.E2E_SHOTS) {
    const name = `${page.viewportSize()!.width}-${String(shot++).padStart(3, "0")}-${new URL(page.url()).pathname.replaceAll("/", "_")}.png`;
    await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}`, fullPage: true });
  }
}

/** Every setup starts with the password: an open screen is not enough. */
export async function startSetup(page: Page, password: string): Promise<void> {
  const start = page.getByRole("button", { name: "Start setup" });
  await page.locator("form").filter({ has: start }).getByLabel("Current password").fill(password);
  await start.click();
}

/** From "Start setup" to the ten codes. Returns the app's secret and the codes. */
export async function connectApp(page: Page): Promise<{ secret: string; codes: string[] }> {
  await expect(page.getByLabel("6-digit code")).toBeVisible();
  const qr = page.getByRole("img", { name: "QR code for your authenticator app" });
  await expect.poll(() => qr.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  const secret = (await page.getByTestId("mfa-secret").innerText()).trim();
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: /^(Turn on two-step login|Connect this app)$/ }).click();
  return { secret, codes: await shownCodes(page) };
}

export async function shownCodes(page: Page): Promise<string[]> {
  await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
  const codes = await page.getByRole("list", { name: "Recovery codes" }).getByRole("listitem").allInnerTexts();
  expect(new Set(codes).size).toBe(10);
  for (const c of codes) expect(c).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
  return codes;
}

/** A new owner arrives here before anything else opens. */
export async function setUpTwoStep(page: Page, password: string): Promise<void> {
  const url = page.url();
  if (url.includes("/mfa-challenge")) {
    const code = await readDevEmailCode();
    await page.locator('input[name="code"]').fill(code);
    await page.getByRole("button", { name: /Verify code/i }).click();
    await page.waitForURL((u) => !u.pathname.includes("/mfa-challenge"), { timeout: 60_000 });
    return;
  }
  await expect(page).toHaveURL(/\/mfa-setup/, { timeout: 60_000 });
  await startSetup(page, password);
  await connectApp(page);
  await page.getByLabel("I have saved these recovery codes").check();
  await page.getByRole("button", { name: /^Continue/ }).click();
}
