// deno-lint-ignore-file no-explicit-any
/**
 * The account object of AUTHENTICATION_AND_FLEET_MANAGEMENT §6.2, returned by
 * login, refresh, `auth/me` and password change. Only its owner receives it.
 */
export const accountView = (account: any) =>
  Promise.resolve({
    id: account._id.toHexString(),
    username: account.username,
    accountType: account.accountType,
    status: account.status,
    displayName: account.displayName ?? null,
    email: account.email ?? null,
    emailVerified: !!account.emailVerified,
    phone: account.phone ?? null,
    mustChangePassword: !!account.mustChangePassword,
    // Fleets are not deployed in this phase.
    canCreateFleet: false,
    memberships: [],
  });
