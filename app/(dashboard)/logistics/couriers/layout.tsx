import { requirePagePermission } from "@/lib/auth/guards";

/** Above this segment's loading.tsx, so a denied role gets a real 403 before anything streams. */
export default async function LogisticsCouriersLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("logistics.dispatch", "/logistics/couriers");
  return children;
}
