/**
 * Create the custom fields the Pipedrive connector writes (`demo_world_id`
 * plus the `demo_world_*` detail fields). Idempotent: existing fields are kept.
 *
 *   npm run pipedrive:setup
 *   npm run pipedrive:setup -- --dry-run
 */

import { PipedriveClient } from "../src/connectors/pipedrive/client.js";
import { ensurePipedriveSchema } from "../src/connectors/pipedrive/schema.js";

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  if (dryRun) {
    console.log("Pipedrive schema dry-run (no credentials or writes required):");
    await ensurePipedriveSchema(undefined, { dryRun: true, log: console.log });
    return;
  }

  const client = PipedriveClient.fromEnv();
  console.log(`Provisioning Pipedrive demo-world fields on ${client.origin}:`);
  const result = await ensurePipedriveSchema(client, { log: console.log });
  console.log(`\nDone. created=${result.created} existing=${result.existing}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
