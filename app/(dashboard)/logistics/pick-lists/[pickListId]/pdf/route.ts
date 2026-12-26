import { z } from "zod";

import { withSessionTenant } from "@/lib/db/pool";
import { binaryResponse, guardRoute, logDocumentOpened, textResponse } from "@/lib/documents/route-helpers";
import { renderCombinedPickList } from "@/lib/logistics/pick-list-pdf";
import { loadCombinedPickList } from "@/lib/logistics/pick-lists";

export const dynamic = "force-dynamic";

/** GET /logistics/pick-lists/[pickListId]/pdf (admin, operations, warehouse). No prices; every opening is in the action log. */
export async function GET(_request: Request, ctx: { params: Promise<{ pickListId: string }> }): Promise<Response> {
  const guard = await guardRoute("orders.fulfil", "logistics.documents");
  if (!guard.ok) return guard.response;
  const id = z.guid().safeParse((await ctx.params).pickListId);
  if (!id.success) return textResponse(404, "Not found");
  const list = await withSessionTenant(guard.session, (tx) => loadCombinedPickList(tx, id.data));
  if (!list) return textResponse(404, "Not found");
  const pdf = renderCombinedPickList(list);
  await logDocumentOpened(guard.session, "combined_pick_list", { id: id.data, reference: list.number });
  return binaryResponse(pdf, "application/pdf", `${list.number}.pdf`, "inline");
}
