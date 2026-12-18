"use client";

import { usePathname } from "next/navigation";
import { ThemeProvider } from "next-themes";

export function Providers({ children }: { children: React.ReactNode }) {
  // The buyer quote page is a light, print-like document whatever the visitor's device theme.
  const forced = usePathname()?.startsWith("/quote/") ? "light" : undefined;
  return (
    <ThemeProvider forcedTheme={forced} attribute="class" defaultTheme="light" enableSystem disableTransitionOnChange>
      {children}
    </ThemeProvider>
  );
}
