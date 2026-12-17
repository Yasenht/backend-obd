/**
 * Roles and permissions, as constants in the code
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §10.1–§10.2,
 * FLEET_ROLES_AND_PERMISSIONS.md §2–§3). The app's enum `FleetPermission` is
 * the source of truth; tests compare this table with the document.
 */
export const FleetRoles = ["owner", "manager", "driver", "viewer"] as const;
export type FleetRole = typeof FleetRoles[number];

export const Permissions = [
  "vehicle.view",
  "vehicle.edit",
  "odometer.update",
  "diagnostics.run",
  "dtc.read",
  "dtc.clear",
  "live.view",
  "diagnostics.history",
  "health.history",
  "maintenance.view",
  "maintenance.create",
  "trips.record",
  "routes.view",
  "fuel.view",
  "assistant.use",
  "reports.generate",
  "garage.use",
  "fleet.users.manage",
  "fleet.vehicles.manage",
  "fleet.assignments.manage",
  "fleet.stats.view",
  "fleet.reports.export",
  "fleet.audit.view",
] as const;
export type Permission = typeof Permissions[number];

const without = (...codes: Permission[]): ReadonlySet<Permission> =>
  new Set(Permissions.filter((code) => !codes.includes(code)));

/** The most a role may hold. A code outside it is refused, never dropped. */
export const RoleCeilings: Record<FleetRole, ReadonlySet<Permission>> = {
  owner: new Set(Permissions),
  manager: new Set(Permissions),
  driver: without(
    "fleet.users.manage",
    "fleet.vehicles.manage",
    "fleet.assignments.manage",
    "fleet.stats.view",
    "fleet.reports.export",
    "fleet.audit.view",
  ),
  viewer: new Set<Permission>([
    "vehicle.view",
    "dtc.read",
    "live.view",
    "diagnostics.history",
    "health.history",
    "maintenance.view",
    "routes.view",
    "fuel.view",
    "reports.generate",
    "fleet.stats.view",
    "fleet.reports.export",
  ]),
};

export const isPermission = (value: unknown): value is Permission =>
  (Permissions as readonly unknown[]).includes(value);

/** Stored codes limited to the role's ceiling, in the table's order. */
export const effectivePermissions = (
  role: FleetRole,
  stored: readonly string[],
): Permission[] =>
  role === "owner"
    ? [...Permissions]
    : Permissions.filter((code) =>
      RoleCeilings[role].has(code) && stored.includes(code)
    );
