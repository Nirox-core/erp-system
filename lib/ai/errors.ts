/** Expected AI failures. `code` is an OM09x SQLSTATE-style code, so mapDbError() treats both layers alike. Pure. */
export const AI_ERROR_CODES = {
  creditsExhausted: "OM090",
  sqlRejected: "OM091",
  liveNotEnabled: "OM092",
  providerError: "OM093",
  viewForbidden: "OM094",
} as const;
export type AiErrorCode = (typeof AI_ERROR_CODES)[keyof typeof AI_ERROR_CODES];

export class AiError extends Error {
  readonly code: AiErrorCode;
  /** Short machine token, safe to show and to store in ai_usage_logs.error_code. Never provider text. */
  readonly detail: string;
  /** Tokens the provider billed for a call that still failed. */
  usage: { inputTokens: number; outputTokens: number } | null = null;
  constructor(code: AiErrorCode, detail: string, message: string = detail) {
    super(message);
    this.name = "AiError";
    this.code = code;
    this.detail = detail;
  }
}
