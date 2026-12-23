/**
 * Header with the workspace a page was rendered for. Client-safe constant, sent by <WorkspaceRequestGuard>.
 * It can only cause a refusal: the workspace that a request acts on always comes from the verified session.
 */
export const EXPECTED_TENANT_HEADER = "x-oms-expected-tenant";
