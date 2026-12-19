import "./index.d.ts";

import { getMemoryUsageDetails, Loader } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import { assertAuthConfiguration } from "@Helpers/auth.ts";
import { emailConfigured, emailProblems } from "@Helpers/email.ts";
import { assertRoutesGuarded } from "@Helpers/access-guard.ts";
import { startFleetChecks } from "@Jobs/fleet-alerts.service.ts";

if (import.meta.main) {
  console.time("Server Startup Time:");

  assertAuthConfiguration();
  if (!emailConfigured()) {
    console.warn(
      `No email sender is configured: no codes are sent, so nobody can register or recover a password. Missing or wrong: ${
        emailProblems().join(", ")
      }. See docs/email-sender/README.md.`,
    );
  }

  await Loader.load({ excludeTypes: ["templates", "models"] });

  // One route without access control is enough to expose a user's data.
  await assertRoutesGuarded();

  const { start, end } = createAppServer();

  await start();
  const stopFleetChecks = startFleetChecks();

  (["SIGINT", "SIGBREAK", "SIGTERM"] satisfies Deno.Signal[]).map((_) => {
    try {
      Deno.addSignalListener(_, async () => {
        stopFleetChecks();
        await end();
        Deno.exit();
      });
    } catch {
      // Do nothing...
    }
  });

  console.timeEnd("Server Startup Time:");
  console.log(
    "Initial Memory Footprint:",
    getMemoryUsageDetails({
      project: {
        usageMb: 1,
        rssPercentage: 1,
        heapPercentage: 1,
      },
    }),
  );
}
