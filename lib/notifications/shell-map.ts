import type { NotificationDTO } from "@/lib/notifications/dto";
import { isNotificationEventType } from "@/lib/notifications/events";
import type { NotificationItem } from "@/lib/tenant/queries";

export function shellItemToDto(item: NotificationItem): NotificationDTO | null {
  if (!isNotificationEventType(item.eventType)) return null;
  return {
    id: item.id,
    seq: item.seq,
    eventType: item.eventType,
    severity: item.severity,
    title: item.title,
    body: item.body,
    deepLink: item.deepLink,
    sourceChannel: null,
    externalOrderId: null,
    entityType: null,
    entityId: null,
    isBatch: item.isBatch,
    batchCount: item.batchCount,
    batchWindowEnd: null,
    createdAt: item.createdAt,
    read: item.read,
    payload: {},
  };
}

export function shellItemsToDto(items: NotificationItem[]): NotificationDTO[] {
  const out: NotificationDTO[] = [];
  for (const item of items) {
    const dto = shellItemToDto(item);
    if (dto) out.push(dto);
  }
  return out;
}