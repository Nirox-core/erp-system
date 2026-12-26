import { requirePagePermission } from "@/lib/auth/guards";

export const dynamic = "force-dynamic";

/** Runs before the skeleton streams, so a refused role gets a real HTTP 403. */
export default async function ReturnsLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("returns.view", "/returns");
  return <div className="mx-auto w-full max-w-7xl">{children}</div>;
}
