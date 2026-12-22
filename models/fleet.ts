// deno-lint-ignore-file no-explicit-any
/**
 * Fleets, memberships, vehicles, assignments and audit
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §10–§12, §17,
 * §18). Adding a vehicle to a fleet changes neither its owner nor a record.
 */
import e from "validator";
import { Mongo, ObjectId } from "mongo";
import { FleetRoles } from "@Helpers/permissions.ts";

const IdField = () => e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const RefField = () => e.instanceOf(ObjectId, { instantiate: true });
// `null` first: the id validator would turn null into a new random id.
const NullableRef = () => e.optional(e.or([e.null(), RefField()]));
const NullableDate = () => e.optional(e.or([e.date(), e.null()]));
const NullableText = (max: number) =>
  e.optional(e.or([e.string().max(max), e.null()]));
const Timestamps = () => ({
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
});

export const BusinessTypes = [
  "personal",
  "transport",
  "delivery",
  "taxi",
  "rental",
  "construction",
  "services",
  "government",
  "other",
] as const;

export const FleetSchema = e.object({
  _id: IdField(),
  ownerAccountId: RefField(),
  name: e.string().min(1).max(80),
  organization: NullableText(120),
  description: NullableText(500),
  contactEmail: NullableText(254),
  contactPhone: NullableText(16),
  businessType: NullableText(40),
  logoUrl: NullableText(500),
  status: e.optional(e.string().max(40)).default("active"),
  version: e.optional(e.number().int()).default(1),
  ...Timestamps(),
});
export const FleetModel = Mongo.model("fleet", FleetSchema);

export const MembershipStatuses = ["active", "suspended", "revoked"] as const;

/**
 * `pending_activation` is not stored: it is an active membership whose
 * account still has its temporary password.
 */
export const MembershipSchema = e.object({
  _id: IdField(),
  fleetId: RefField(),
  accountId: RefField(),
  role: e.in([...FleetRoles]),
  permissions: e.array(e.string().max(60)).max(60),
  allVehicles: e.boolean(),
  // Managers and viewers only. Drivers reach vehicles through assignments,
  // which are the single source for them (§10.6).
  vehicleIds: e.optional(e.array(RefField()).max(1000)).default([]),
  status: e.in([...MembershipStatuses]),
  // Raised in a transaction to serialise assignment changes of one member.
  assignmentRevision: e.optional(e.number().int()).default(0),
  ...Timestamps(),
});
export const MembershipModel = Mongo.model("fleetMembership", MembershipSchema);

export const OperationalStatuses = ["in_service", "out_of_service"] as const;

/** A vehicle's time in a fleet. At most one link per vehicle is active. */
export const FleetVehicleSchema = e.object({
  _id: IdField(),
  fleetId: RefField(),
  vehicleId: RefField(),
  plate: NullableText(20),
  color: NullableText(40),
  notes: NullableText(1000),
  operationalStatus: e.in([...OperationalStatuses]),
  active: e.boolean(),
  addedAt: e.date(),
  removedAt: NullableDate(),
  ...Timestamps(),
});
export const FleetVehicleModel = Mongo.model(
  "fleetVehicle",
  FleetVehicleSchema,
);

/** Never deleted: ending one sets `endedAt` (§10.6). */
export const AssignmentSchema = e.object({
  _id: IdField(),
  fleetId: RefField(),
  vehicleId: RefField(),
  memberId: RefField(),
  startsAt: e.date(),
  endsAt: NullableDate(),
  endedAt: NullableDate(),
  createdBy: NullableRef(),
  endedBy: NullableRef(),
  ...Timestamps(),
});
export const AssignmentModel = Mongo.model("fleetAssignment", AssignmentSchema);

export const AuditActions = [
  "fleet.create",
  "fleet.update",
  "vehicle.add",
  "vehicle.update",
  "vehicle.remove",
  "member.create",
  "member.role_change",
  "member.permission_change",
  "member.suspend",
  "member.activate",
  "member.reset_access",
  "member.accept_invitation",
  "assignment.create",
  "assignment.end",
] as const;
export type AuditAction = typeof AuditActions[number];

/** Append-only: no route edits or deletes an entry (§17.3). */
export const FleetAuditSchema = e.object({
  _id: IdField(),
  fleetId: RefField(),
  at: e.date(),
  action: e.in([...AuditActions]),
  result: e.in(["success", "denied", "failed"] as const),
  actorAccountId: NullableRef(),
  actorName: NullableText(80),
  targetType: NullableText(40),
  targetId: NullableText(120),
  targetName: NullableText(200),
  changes: e.optional(e.or([e.null(), e.any()])),
  sessionId: NullableRef(),
  requestId: NullableText(80),
  purgeAt: e.date(),
  ...Timestamps(),
});
export const FleetAuditModel = Mongo.model("fleetAudit", FleetAuditSchema);

/** `read` and `acknowledgedAt` of an alert, per account (§4.2). */
export const AlertStateSchema = e.object({
  _id: IdField(),
  alertId: RefField(),
  accountId: RefField(),
  read: e.optional(e.boolean()).default(false),
  acknowledgedAt: NullableDate(),
  ...Timestamps(),
});
export const AlertStateModel = Mongo.model("alertState", AlertStateSchema);

/** First answers of requests with an `Idempotency-Key` (§3.6). */
export const FleetIdempotencySchema = e.object({
  _id: IdField(),
  key: e.string().max(128),
  bodyHmac: e.string().max(128),
  state: e.in(["pending", "completed"] as const),
  status: e.optional(e.number().int()).default(0),
  data: e.optional(e.any()),
  expiresAt: e.date(),
  ...Timestamps(),
});
export const FleetIdempotencyModel = Mongo.model(
  "fleetIdempotency",
  FleetIdempotencySchema,
);

const IndexSpecs: Array<[any, any[]]> = [
  [FleetModel, [{ key: { ownerAccountId: 1 }, name: "fleet_owner" }]],
  [MembershipModel, [
    {
      key: { fleetId: 1, accountId: 1 },
      name: "membership_unique",
      unique: true,
    },
    { key: { accountId: 1, status: 1 }, name: "membership_account" },
  ]],
  [FleetVehicleModel, [
    {
      key: { vehicleId: 1 },
      name: "fleet_vehicle_one_fleet",
      unique: true,
      partialFilterExpression: { active: true },
    },
    { key: { fleetId: 1, active: 1 }, name: "fleet_vehicle_fleet" },
  ]],
  [AssignmentModel, [
    {
      key: { memberId: 1, endedAt: 1, startsAt: 1 },
      name: "assignment_member",
    },
    { key: { vehicleId: 1, endedAt: 1 }, name: "assignment_vehicle" },
    { key: { fleetId: 1, startsAt: 1 }, name: "assignment_fleet" },
  ]],
  [FleetAuditModel, [
    { key: { fleetId: 1, at: -1 }, name: "fleet_audit_time" },
    { key: { purgeAt: 1 }, name: "fleet_audit_ttl", expireAfterSeconds: 0 },
  ]],
  [AlertStateModel, [
    {
      key: { alertId: 1, accountId: 1 },
      name: "alert_state_unique",
      unique: true,
    },
  ]],
  [FleetIdempotencyModel, [
    { key: { key: 1 }, name: "fleet_idempotency_key", unique: true },
    {
      key: { expiresAt: 1 },
      name: "fleet_idempotency_ttl",
      expireAfterSeconds: 0,
    },
  ]],
];

let Ensured: Promise<void> | null = null;

/**
 * "One fleet per vehicle" and "one account per key" rely on these indexes.
 * Creating them also creates the collections, which a transaction needs.
 */
export const ensureFleetIndexes = (): Promise<void> =>
  Ensured ??= (async () => {
    for (const [Model, Specs] of IndexSpecs) {
      await Model.collection.createIndexes(Specs);
    }
  })().catch((error) => {
    Ensured = null;
    throw error;
  });
