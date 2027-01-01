/**
 * Verify a prior Pipedrive push. Re-derives the records the connector writes
 * for the same scope (the cohort gate, or one `--opp=`), lists the company's
 * records, and reports missing or duplicated records, changed values and
 * missing organization or person links. Read-only. Exits non-zero on any issue.
 *
 *   npm run pipedrive:verify
 *   npm run pipedrive:verify -- --opp=opp-042
 */

import { loadConfig } from "../src/config/load.js";
import { CohortIndex, loadCohort } from "../src/cohort.js";
import { PipedriveClient } from "../src/connectors/pipedrive/client.js";
import { pipedriveDataset } from "../src/connectors/pipedrive/connector.js";
import { verifyPipedriveDataset } from "../src/connectors/pipedrive/verify.js";
import { loadWorld } from "../src/ledger/ledger.js";

async function main(): Promise<void> {
  const oppId = process.argv.find((value) => value.startsWith("--opp="))?.slice("--opp=".length);
  const settings = loadConfig().connectors.pipedrive;
  const world = loadWorld();
  const dataset = pipedriveDataset(world, { dryRun: true, oppId, cohort: new CohortIndex(loadCohort()) });
  if (oppId && dataset.opportunities.length === 0) {
    throw new Error(`--opp: ${oppId} is not in the ledger or not in the cohort`);
  }

  const client = PipedriveClient.fromEnv();
  console.log(
    `Verifying ${dataset.accounts.length} organizations, ${dataset.contacts.length} persons, ` +
      `${dataset.opportunities.length} deals on ${client.origin}...`,
  );
  const report = await verifyPipedriveDataset(
    client,
    world,
    dataset,
    { pipeline: settings.pipeline, currency: settings.currency },
    (message) => console.log(`  … ${message}`),
  );

  console.log("\nVerification summary:");
  console.log(
    `  checked organizations=${report.checked.organizations} persons=${report.checked.persons} ` +
      `deals=${report.checked.deals}`,
  );
  console.log(`  issues=${report.issues.length}`);
  for (const issue of report.issues) console.log(`    ✗ [${issue.kind}] ${issue.entity}: ${issue.message}`);

  if (report.issues.length > 0) {
    process.exitCode = 1;
  } else {
    console.log("\nAll checked records and links match the ledger. ✓");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
