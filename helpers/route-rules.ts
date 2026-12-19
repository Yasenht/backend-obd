/**
 * The access rule of every route
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §4.2, §10.7), keyed by
 * `<controller>.<method>`. A route without a rule stops the server from
 * starting (`assertRoutesGuarded`) and is refused at run time.
 *
 * Routes marked "F7" are missing from the document's table; they take the
 * permission of the closest listed route (owner decision F7).
 */
import type { Need } from "@Helpers/access.ts";
import type { AuditAction } from "@Models/fleet.ts";

export type RouteRule =
  /** No check: the status pages and signed file URLs. */
  | { kind: "public" }
  /** The route has its own checks (the account routes themselves). */
  | { kind: "own" }
  /** A token is required, unless ENFORCE_AUTH is switched off. */
  | { kind: "optional" }
  /** A token is required. */
  | { kind: "account" }
  /** One vehicle, named in the path. */
  | {
    kind: "vehicle";
    need: Need;
    param: "vehicleId" | "id";
    /** Never anonymous, whatever ENFORCE_AUTH says (trip routes). */
    signedIn?: boolean;
    /** Records belong to the caller, not to the vehicle's owner. */
    personal?: boolean;
    /** Uploads: also within 7 days after an assignment ended (§10.10). */
    late?: boolean;
  }
  /** `fleets/{id}/…`: an active member, with a permission if named. */
  | {
    kind: "fleet";
    need?: Need;
    /** Refused attempts are written to the fleet's audit log (§17.1). */
    action?: AuditAction;
  }
  /** A record addressed by its own id; the vehicle is read from it. */
  | {
    kind: "record";
    record: "report" | "rawUpload" | "prediction";
    need: Need;
  };

const vehicle = (
  need: Need,
  options: { signedIn?: boolean; personal?: boolean; late?: boolean } = {},
): RouteRule => ({ kind: "vehicle", param: "vehicleId", need, ...options });

const fleet = (need?: Need, action?: AuditAction): RouteRule => ({
  kind: "fleet",
  need,
  action,
});

const byId = (need: Need): RouteRule => ({
  kind: "vehicle",
  param: "id",
  need,
});

const Public: RouteRule = { kind: "public" };
const Own: RouteRule = { kind: "own" };
const Optional: RouteRule = { kind: "optional" };
const Account: RouteRule = { kind: "account" };
const Assistant = vehicle("assistant.use", { personal: true });
const FleetAssistant = fleet({ all: ["assistant.use", "fleet.stats.view"] });

export const RouteRules: Record<string, RouteRule> = {
  // Framework: the status page is open, the diagnostic pages are not.
  "api.home": Public,
  "api.test": Optional,
  "api.postman": Optional,
  "api.heapSnapshot": Optional,
  "api.memoryUsage": Optional,
  "api.prometheusMetrics": Optional,

  // Account routes check their own tokens.
  "auth.usernameAvailability": Own,
  "auth.register": Own,
  "auth.verifyEmail": Own,
  "auth.changeEmail": Own,
  "auth.resendCode": Own,
  "auth.login": Own,
  "auth.refresh": Own,
  "auth.me": Own,
  "auth.updateMe": Own,
  "auth.logout": Own,
  "auth.logoutAll": Own,
  "auth.sessions": Own,
  "auth.endSession": Own,
  "auth.forgotPassword": Own,
  "auth.verifyRecoveryCode": Own,
  "auth.resetPassword": Own,
  "auth.changePassword": Own,

  // Vehicles
  "vehicles.create": Optional,
  "vehicles.search": Optional,
  "vehicles.list": Optional,
  "vehicles.get": byId("vehicle.view"),
  "vehicles.updateSpecs": byId("vehicle.edit"),
  "vehicles.createTelemetry": byId("live.view"),
  "vehicles.listTelemetry": byId("live.view"),

  // AI. `analyzeDtc.create` checks the vehicle named in its body.
  "sendcoomend.create": Optional, // F7
  "analyzeDtc.create": Optional,
  "analyzeDtc.check": Public,

  // Profiles, scans, fault codes
  "health.listProfiles": Account,
  "health.getProfile": vehicle("vehicle.view"),
  "health.putProfile": vehicle("vehicle.edit"),
  "health.migrateVehicle": vehicle("owner"),
  "health.deleteVehicle": vehicle("owner"),
  "health.listScans": vehicle("diagnostics.history"),
  "health.getScan": vehicle({
    any: ["diagnostics.history", "diagnostics.run"],
  }),
  "health.getFreezeFrame": vehicle({
    any: ["diagnostics.history", "diagnostics.run"],
  }), // F7
  "health.createScan": vehicle("diagnostics.run", { late: true }),
  "health.putScan": vehicle("diagnostics.run"), // F7
  "health.updateScanAnalysis": vehicle({
    any: ["diagnostics.run", "diagnostics.history"],
  }),
  "health.listDtcs": vehicle("dtc.read"),
  "health.dtcHistory": vehicle("dtc.read"), // F7
  "health.observeDtcs": vehicle("dtc.read"),
  "health.recordClearEvent": vehicle("dtc.clear"),

  // Sensors
  "healthSensors.listReadings": vehicle("health.history"),
  "healthSensors.createReadings": vehicle("diagnostics.run"),
  "healthSensors.sensorSummary": vehicle("health.history"), // F7
  "healthSensors.timeline": vehicle("diagnostics.history"), // F7

  // Maintenance
  "healthMaintenance.listMaintenance": vehicle("maintenance.view"),
  "healthMaintenance.putMaintenance": vehicle("maintenance.create"),
  "healthMaintenance.deleteMaintenance": vehicle("maintenance.create"),
  "healthMaintenance.verifyMaintenance": vehicle("maintenance.create"), // F7
  "healthMaintenance.createAssessment": vehicle("diagnostics.run"), // F7
  "healthMaintenance.latestAssessment": vehicle("health.history"), // F7

  // Reports, raw files, predictions
  "healthReports.createReport": vehicle("reports.generate"), // F7
  "healthReports.getReport": {
    kind: "record",
    record: "report",
    need: "reports.generate",
  }, // F7
  "healthReports.downloadReport": {
    kind: "record",
    record: "report",
    need: "reports.generate",
  }, // F7
  "healthReports.createRawUpload": vehicle("diagnostics.run"), // F7
  "healthReports.uploadRawContent": {
    kind: "record",
    record: "rawUpload",
    need: "diagnostics.run",
  }, // F7
  "healthReports.completeRawUpload": {
    kind: "record",
    record: "rawUpload",
    need: "diagnostics.run",
  }, // F7
  "healthReports.createPrediction": vehicle("diagnostics.run"), // F7
  "healthReports.predictionFeedback": {
    kind: "record",
    record: "prediction",
    need: "diagnostics.run",
  }, // F7
  "healthReports.models": Optional, // F7
  "healthReports.sync": Account,
  "healthReports.healthz": Public,
  "healthReports.version": Public,

  // Analyses, score, baseline
  "healthInsights.submitAnalysis": vehicle("assistant.use"),
  "healthInsights.listAnalyses": vehicle("assistant.use"),
  "healthInsights.getAnalysis": vehicle("assistant.use"),
  "healthInsights.evaluateScore": vehicle("diagnostics.run"),
  "healthInsights.currentScore": vehicle("health.history"),
  "healthInsights.scoreHistory": vehicle("health.history"),
  "healthInsights.submitBaselineCollection": vehicle("diagnostics.run"),
  "healthInsights.getBaseline": vehicle("health.history"),

  // Plan, odometer, trips, recordings
  "healthSync.getMaintenancePlan": vehicle({
    any: ["maintenance.view", "odometer.update"],
  }),
  "healthSync.putMaintenancePlan": vehicle({
    any: ["maintenance.create", "odometer.update"],
  }),
  "healthSync.getOdometer": vehicle("vehicle.view"),
  "healthSync.listOdometerHistory": vehicle("vehicle.view"), // F7
  "healthSync.submitOdometer": vehicle({
    any: ["odometer.update", "trips.record"],
  }, { late: true }),
  "healthSync.listTrips": vehicle({ any: ["trips.record", "health.history"] }),
  "healthSync.submitTrip": vehicle("trips.record", { late: true }),
  "healthSync.deleteTrip": vehicle("trips.record"),
  "healthSync.submitLiveRecording": vehicle("live.view", { late: true }),
  "healthSync.putCapabilities": vehicle("diagnostics.run"),
  "healthSync.reportData": vehicle("reports.generate"),

  // Trip routes: location data, never without a token (T3)
  "healthRoutes.putRoutePart": vehicle("trips.record", { signedIn: true }),
  "healthRoutes.getRoute": vehicle("routes.view", { signedIn: true }),
  "healthRoutes.deleteRoute": vehicle("trips.record", { signedIn: true }),
  "healthRoutes.deleteAllRoutes": vehicle("owner", { signedIn: true }),

  // Notifications, thresholds, images, anomalies
  "healthMonitoring.listNotifications": vehicle("health.history"),
  "healthMonitoring.createNotification": vehicle({
    any: ["live.view", "diagnostics.run"],
  }, { late: true }),
  "healthMonitoring.updateNotificationStates": vehicle("health.history"),
  "healthMonitoring.updateNotificationState": vehicle("health.history"),
  "healthMonitoring.getPreferences": vehicle("vehicle.view", {
    personal: true,
  }),
  "healthMonitoring.putPreferences": vehicle("vehicle.view", {
    personal: true,
  }),
  "healthMonitoring.getThresholds": vehicle("live.view"),
  "healthMonitoring.putThresholds": vehicle("vehicle.edit"),
  "healthMonitoring.getImage": vehicle("vehicle.view"),
  // The URL carries a short-lived signature made after the check above.
  "healthMonitoring.getImageContent": Public,
  "healthMonitoring.putImage": vehicle("vehicle.edit"),
  "healthMonitoring.deleteImage": vehicle("vehicle.edit"),
  "healthMonitoring.listAnomalies": vehicle("health.history"),
  "healthMonitoring.putAnomaly": vehicle("live.view"),
  "healthMonitoring.suggestReference": vehicle("live.view"),

  // Fleets (§12). Every list covers only the vehicles the caller can reach.
  "fleets.createFleet": Account,
  "fleets.getFleet": fleet(),
  "fleets.updateFleet": fleet("owner", "fleet.update"),
  "fleets.overview": fleet("fleet.stats.view"),
  "fleets.listVehicles": fleet("vehicle.view"),
  "fleets.getVehicle": fleet("vehicle.view"),
  "fleets.addVehicle": fleet("fleet.vehicles.manage", "vehicle.add"),
  "fleets.updateVehicle": fleet("fleet.vehicles.manage", "vehicle.update"),
  "fleets.removeVehicle": fleet("fleet.vehicles.manage", "vehicle.remove"),
  "fleets.telemetry": fleet("live.view"),
  "fleets.listMembers": fleet({
    any: ["fleet.users.manage", "fleet.assignments.manage"],
  }),
  "fleets.createMember": fleet("fleet.users.manage", "member.create"),
  "fleets.updateMember": fleet(
    "fleet.users.manage",
    "member.permission_change",
  ),
  "fleets.activateMember": fleet("fleet.users.manage", "member.activate"),
  "fleets.suspendMember": fleet("fleet.users.manage", "member.suspend"),
  "fleets.resetAccess": fleet("fleet.users.manage", "member.reset_access"),
  "fleets.listAssignments": fleet("fleet.assignments.manage"),
  "fleets.createAssignment": fleet(
    "fleet.assignments.manage",
    "assignment.create",
  ),
  "fleets.endAssignment": fleet("fleet.assignments.manage", "assignment.end"),
  "fleets.alerts": fleet("health.history"),
  "fleets.report": fleet("fleet.stats.view"),
  "fleets.audit": fleet("fleet.audit.view"),

  // Assistant: conversations belong to the caller, not to the vehicle
  "healthAssistant.createConversation": Assistant,
  "healthAssistant.listConversations": Assistant,
  "healthAssistant.getConversation": Assistant,
  "healthAssistant.renameConversation": Assistant,
  "healthAssistant.deleteConversation": Assistant,
  "healthAssistant.listMessages": Assistant,
  "healthAssistant.sendMessage": Assistant,
  "healthAssistant.streamMessage": Assistant,
  "healthAssistant.regenerate": Assistant,
  "healthAssistant.regenerateStream": Assistant,
  "healthAssistant.feedback": Assistant,
  "healthAssistant.sources": Assistant,
  "healthAssistant.suggestions": Assistant,
  "healthAssistant.requestStatus": Assistant,
  "healthAssistant.cancelRequest": Assistant,

  // Parts (SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md §5.1–§5.6). The
  // vehicle is in the body or query and is checked by the handler.
  "parts.search": Account,
  "parts.lookup": Account,
  "parts.fluids": Account,
  "parts.specifications": Account,
  "parts.recognize": Account,
  "parts.get": Account,

  // A fleet's parts stock (§5.7)
  "fleetParts.listItems": fleet("maintenance.view"),
  "fleetParts.createItem": fleet("maintenance.create"),
  "fleetParts.updateItem": fleet("maintenance.create"),
  "fleetParts.addMovement": fleet("maintenance.create"),
  "fleetParts.listMovements": fleet("maintenance.view"),

  // The same assistant about a whole fleet (FL22, §16)
  "fleetAssistant.createConversation": FleetAssistant,
  "fleetAssistant.listConversations": FleetAssistant,
  "fleetAssistant.getConversation": FleetAssistant,
  "fleetAssistant.renameConversation": FleetAssistant,
  "fleetAssistant.deleteConversation": FleetAssistant,
  "fleetAssistant.listMessages": FleetAssistant,
  "fleetAssistant.sendMessage": FleetAssistant,
  "fleetAssistant.streamMessage": FleetAssistant,
  "fleetAssistant.regenerate": FleetAssistant,
  "fleetAssistant.regenerateStream": FleetAssistant,
  "fleetAssistant.feedback": FleetAssistant,
  "fleetAssistant.suggestions": FleetAssistant,
  "fleetAssistant.requestStatus": FleetAssistant,
  "fleetAssistant.cancelRequest": FleetAssistant,
};
