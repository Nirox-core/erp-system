import { InventorySubnav } from "@/components/inventory/inventory-subnav";

export default function InventoryLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4">
      <InventorySubnav />
      {children}
    </div>
  );
}