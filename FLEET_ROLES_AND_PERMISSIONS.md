# Fleet Roles and Permissions — DriveScope

Date: 2026-12-17. Source of truth: the enum `FleetPermission` in `lib/models/fleet.dart` and `AccessPolicy` in `lib/services/access_policy.dart`. If this file and the code differ, the code decides.

**Status.** The app side works and is tested with isolated test data. The real server has no accounts or fleets yet, so **nothing here is enforced by a server today**. The server rules are in `AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md` §10.

## 1. Supported account types

| Account | Created by | Email | Fleets |
|---|---|---|---|
| No account | — | — | None. The app works as before, with data on the phone |
| Personal (`personal`) | The person, by registering | Required and confirmed by code | Can own fleets. Their own cars stay unrestricted |
| Fleet-managed (`fleet_managed`) | A fleet owner or manager | Optional | Sees only what the fleet gives them |

A fleet-managed account starts with a temporary password. It must be changed at first sign-in, before anything else opens.

## 2. Roles

| Role | For | Vehicles | Can create and manage |
|---|---|---|---|
| Owner (`owner`) | The person who created the fleet. Exactly one per fleet | Always all | Managers, drivers and viewers |
| Manager (`manager`) | Runs the fleet for the owner | All, or a chosen set | Drivers and viewers |
| Driver (`driver`) | Drives assigned cars | Only cars assigned **now**. Never "all" | Nobody |
| Viewer (`viewer`) | Accountant, supervisor | All, or a chosen set | Nobody |

- An unknown role from the server is treated as `viewer`, the weakest.
- The owner role cannot be given in the app.
- An owner is not a system administrator and has no rights in other fleets.

## 3. Permission matrix

**D** = selected by default for a new user. **○** = can be given. **—** = cannot be given to this role, even by the owner. 🔒 = sensitive: the app asks for confirmation before giving it.

| Permission | Code | Owner | Manager | Driver | Viewer |
|---|---|---|---|---|---|
| View vehicle | `vehicle.view` | D | D | D | D |
| Edit vehicle | `vehicle.edit` | D | D | ○ | — |
| Update odometer | `odometer.update` | D | D | D | — |
| Run diagnostics | `diagnostics.run` | D | D | D | — |
| Read fault codes | `dtc.read` | D | D | D | ○ |
| Clear fault codes 🔒 | `dtc.clear` | D | ○ | ○ | — |
| Live data | `live.view` | D | D | D | ○ |
| Diagnostic history | `diagnostics.history` | D | D | ○ | ○ |
| Health history | `health.history` | D | D | D | D |
| View maintenance | `maintenance.view` | D | D | D | D |
| Create maintenance | `maintenance.create` | D | D | ○ | — |
| Record trips | `trips.record` | D | D | D | — |
| View routes and locations 🔒 | `routes.view` | D | ○ | ○ | ○ |
| View fuel | `fuel.view` | D | D | ○ | ○ |
| Use the assistant | `assistant.use` | D | D | ○ | — |
| Generate reports | `reports.generate` | D | D | ○ | D |
| Driving Mode | `garage.use` | D | D | D | — |
| Manage users 🔒 | `fleet.users.manage` | D | ○ | — | — |
| Manage vehicles 🔒 | `fleet.vehicles.manage` | D | ○ | — | — |
| Manage assignments 🔒 | `fleet.assignments.manage` | D | ○ | — | — |
| View statistics | `fleet.stats.view` | D | D | — | ○ |
| Export reports | `fleet.reports.export` | D | D | — | ○ |
| View audit log | `fleet.audit.view` | D | D | — | — |

## 4. What each permission opens

| Permission | In the app |
|---|---|
| View vehicle | Without it the car cannot be opened at all |
| Edit vehicle | Specifications |
| Update odometer | Manual reading, from Home and from the Maintenance Center |
| Run diagnostics | Comprehensive scan |
| Read codes | Faults screen and reading codes |
| Clear codes | Clear button. The existing warning still appears |
| Live data | Live gauges, and sending live state to the fleet |
| Diagnostic history, health history | Sessions, health, baseline, fleet alerts |
| View / create maintenance | Maintenance Center; adding records and uploading the plan |
| Record trips | Automatic trip recording |
| View routes | Trip map, and locations on the fleet map |
| View fuel | Fuel in vehicle lists and reports |
| Assistant | Ask AI. The fleet assistant also needs statistics |
| Reports | PDF reports |
| Garage | Driving Mode |
| Users, vehicles, assignments | The matching fleet screens |
| Statistics, export, audit | Dashboard numbers and reports; PDF export; administrative log |

A tool without permission is hidden or explains why. Operations also check the permission again in `AppController`, so opening a screen by another path does not bypass it.

Two permissions are only as strong as the server: deleting a trip and changing a vehicle's picture have no code of their own in the app. No code covers reading trips either (backend question Q8).

## 5. Vehicle assignment rules

- An assignment links one driver and one car, from a start date, with an optional end date.
- A driver can have several cars, and a car several drivers at different times or together.
- The same driver and car cannot have two overlapping assignments.
- An assignment opens the car at its start and closes it at its end, by the **server's** clock.
- Ending an assignment never deletes it. Trips, scans and maintenance stay with the car.
- A trip is linked to a driver only if that driver's own account recorded it during an assignment. Otherwise the app says the driver is unknown. It never guesses.
- A driver with no car sees an explanation, not an empty app.

## 6. Fleet membership rules

- A user can belong to more than one fleet and switch between them. Each fleet has its own role, permissions and cars.
- Adding a car to a fleet does not change who owns it. Removing it keeps its full history.
- A car is in at most one fleet.
- A suspended membership opens nothing, whatever permissions it lists.

## 7. Isolation between tenants

| Layer | Rule |
|---|---|
| Server (required, not built) | Every request checks session, account, membership, that the object belongs to that fleet, then the permission. Another tenant's object answers `404` |
| Network | One client per account. A request started for one account is cancelled if the account changes. The token goes only to the DriveScope server, over HTTPS |
| Phone storage | Each account has its own key prefix and folders. Data from before signing in moves into an account only if the user agrees |
| Memory | Changing the account rebuilds the whole controller |
| Fleet switch | Late answers for the previous fleet are dropped |
| Assistant | The fleet conversation has its own scope, and answers must use only cars the caller can reach |

The check in the app is for a clear interface. **It is not a security boundary.** Anyone can write their own client, so the server must check every request.

## 8. How permissions combine

1. Permissions are the list sent by the server for that membership. Nothing is inherited silently from the role.
2. The role is a ceiling: a code outside it is ignored, even if the server sends it.
3. Unknown codes are ignored.
4. If a car is reachable through a fleet, the rules of that fleet apply to it. A personal account's other cars are unrestricted.
5. A fleet-managed account has no unrestricted cars. What no membership covers is blocked.
6. Changing a role applies the new ceiling at once and re-selects that role's defaults.
7. A manager cannot give a permission they do not hold, or a car they cannot reach.

## 9. Enforcement

| Where | Component |
|---|---|
| Decision | `AccessPolicy.resolve` |
| Operations | `AppController._allowed`, `can`, `accessTo` |
| Screens and tools | `PermissionGate`, `AppToolEntry.permission` in `appTools`, checks in the fleet screens |
| Giving access | `FleetAccessEditor` (never offers what the giver lacks), `confirmSensitivePermissions` |
| Server | Backend requirements §10.7 and §10.8. **PENDING_BACKEND** |

A car opened from the fleet list is **view only**: readings from the connected device are not recorded to it until the user confirms that the device is in that car.

## 10. Suspension and revocation

| Event | Effect in the app |
|---|---|
| Account suspended | Signed out at the next request, with the reason. The server must end its sessions |
| Permission removed | Applied when the account refreshes: at start, on returning to the app, and after a refused fleet request |
| Car withdrawn from a driver | The car closes at once after that refresh. Live reading stops and its data leaves the screen |
| Signed out from another device | Signed out at the next request |
| Phone stays offline | Fleet-managed accounts stop after 3 days, personal after 30 |
| Temporary password reset | Old sessions must end on the server. The new password is shown once |

**Limitation.** Local records of a withdrawn car stay in the account's isolated storage, unreachable from the screens, and are not erased. Erasing them could destroy trips that were not uploaded yet.

## 11. Sensitive data

| Data | Rule |
|---|---|
| Location | Needs the driver's consent **and** `routes.view` for the reader. Off by default. Never saved in the phone's fleet cache |
| Full VIN | Only to those who can open the car. Never in the audit log |
| Temporary password | Shown once, never saved or logged |
| Clearing codes | Off by default for managers and drivers |
| Managing users, vehicles and assignments | Off by default for managers |
| Assistant | Receives no location, email, phone, password or token |

Drivers must be told what is recorded. Check the local labour law before release.

## 12. Administrative audit

The server must record, with success **and refused** attempts: creating or editing a fleet; adding, editing or removing a vehicle; creating a user; changing a role or permissions; suspending, activating or resetting a user; creating or ending an assignment.

Each entry has the time, the actor, the action, the target and the result. Never passwords, codes, tokens, locations or full VINs. Entries cannot be edited or deleted. The app shows them in `FleetAuditScreen` to holders of `fleet.audit.view`, and never writes its own.
