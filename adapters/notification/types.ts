/** Phase 7: Built-in vs metered notification channels. */
export interface NotificationAdapter {
  readonly channel: string;
  readonly metered: boolean;
}