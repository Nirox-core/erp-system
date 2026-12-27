/** Whether an "available" number means anything: a Product counts through its items, a service or an uncounted item never does. */
export function countsStock(product: { isBundle: boolean; trackInventory: boolean }): boolean {
  return product.isBundle || product.trackInventory;
}
