import { seedDevUsers } from "../../scripts/dev-users.mjs";

/** Ensures the role-per-user dev accounts exist; credentials are passed to specs via env. */
export default async function globalSetup() {
  const users = await seedDevUsers();
  process.env.E2E_USERS = JSON.stringify(Object.fromEntries(users.map((u) => [u.key, { email: u.email, password: u.password, totpSecret: u.totpSecret }])));
}
