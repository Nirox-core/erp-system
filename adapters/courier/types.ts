export type CourierProfile = "b2c_express" | "b2b_surface_ltl";

/** Phase 6: Region-aware courier adapter interface. */
export interface CourierAdapter {
  readonly providerId: string;
  readonly profile: CourierProfile;
}