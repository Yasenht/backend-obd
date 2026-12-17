// deno-lint-ignore-file no-explicit-any
/**
 * The account object of AUTHENTICATION_AND_FLEET_MANAGEMENT §6.2, returned by
 * login, refresh, `auth/me` and password change. Only its owner receives it.
 * It always carries the current memberships: this is how a phone learns that
 * a permission changed or an assignment ended (§5.7).
 */
import { FleetModel, MembershipModel } from "@Models/fleet.ts";
import { memberVehicleIds } from "@Helpers/fleet-service.ts";
import { seesAllVehicles } from "@Helpers/fleet-access.ts";
import { effectivePermissions } from "@Helpers/permissions.ts";

/** Owner decision on question Q7: one fleet per account at first. */
export const MaxFleetsPerAccount = 1;

const membershipsOf = async (account: any) => {
  const Members: any[] = await MembershipModel.collection.find({
    accountId: account._id,
    status: "active",
  } as any).sort({ createdAt: 1, _id: 1 }).toArray();
  if (!Members.length) return [];

  const Fleets: any[] = await FleetModel.collection.find({
    _id: { $in: Members.map((member) => member.fleetId) },
    status: "active",
  } as any).toArray();
  const ById = new Map(Fleets.map((row) => [row._id.toHexString(), row]));
  const VehicleIds = await memberVehicleIds(Members);

  return Members.flatMap((member) => {
    const Fleet = ById.get(member.fleetId.toHexString());
    if (!Fleet) return [];
    const All = seesAllVehicles(member);
    return [{
      fleetId: Fleet._id.toHexString(),
      fleetName: Fleet.name,
      role: member.role,
      permissions: effectivePermissions(member.role, member.permissions),
      allVehicles: All,
      ...(All ? {} : {
        vehicleIds: VehicleIds.get(member._id.toHexString())!
          .map((id) => id.toHexString()),
      }),
      status: "active",
    }];
  });
};

export const ownedFleets = (accountId: any, session?: any) =>
  FleetModel.collection.countDocuments({ ownerAccountId: accountId }, {
    session,
  });

export const accountView = async (account: any) => ({
  id: account._id.toHexString(),
  username: account.username,
  accountType: account.accountType,
  status: account.status,
  displayName: account.displayName ?? null,
  email: account.email ?? null,
  emailVerified: !!account.emailVerified,
  phone: account.phone ?? null,
  mustChangePassword: !!account.mustChangePassword,
  canCreateFleet: account.accountType === "personal" &&
    account.status === "active" &&
    await ownedFleets(account._id) < MaxFleetsPerAccount,
  memberships: await membershipsOf(account),
});
