import { cookies } from "next/headers";
import { getRequestConfig } from "next-intl/server";

export const SUPPORTED_LOCALES = ["en"] as const;
export type AppLocale = (typeof SUPPORTED_LOCALES)[number];

function isSupported(value: string | undefined): value is AppLocale {
  return value !== undefined && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

export default getRequestConfig(async () => {
  const store = await cookies();
  const requested = store.get("locale")?.value;
  const locale: AppLocale = isSupported(requested) ? requested : "en";
  const messages = (await import(`../messages/${locale}.json`)).default;
  return { locale, messages };
});
