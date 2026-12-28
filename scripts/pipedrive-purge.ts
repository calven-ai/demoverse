/**
 * Reversible cleanup of a Pipedrive test company: deletes every deal, person
 * and organization that carries a `demo_world_id` (every record this engine
 * could have created). Pipedrive keeps deleted records restorable for 30 days.
 * Records without `demo_world_id` are never touched.
 *
 * Defaults to a dry-run (list + count only). Pass --confirm to delete.
 *
 *   npm run pipedrive:purge                # dry-run
 *   npm run pipedrive:purge -- --confirm   # delete
 */

import { PipedriveClient, type PipedriveEntity } from "../src/connectors/pipedrive/client.js";
import { ID_FIELD } from "../src/connectors/pipedrive/schema.js";

const ENTITIES: PipedriveEntity[] = ["deal", "person", "organization"]; // children before parents

async function main(): Promise<void> {
  const confirm = process.argv.includes("--confirm");
  const client = PipedriveClient.fromEnv();

  const found = new Map<PipedriveEntity, { id: number; demoWorldId: string }[]>();
  for (const entity of ENTITIES) {
    const key = (await client.fields(entity)).find((f) => f.field_name === ID_FIELD)?.field_code;
    if (!key) {
      found.set(entity, []);
      continue;
    }
    const tagged = (await client.records(entity)).flatMap((record) => {
      const value = record.custom_fields?.[key];
      return typeof value === "string" && value ? [{ id: record.id, demoWorldId: value }] : [];
    });
    found.set(entity, tagged);
  }

  console.log(
    `${confirm ? "Deleting" : "(dry-run) Would delete"} demo_world_id-tagged records on ${client.origin}:`,
  );
  let total = 0;
  for (const entity of ENTITIES) {
    const records = found.get(entity) ?? [];
    total += records.length;
    console.log(`  ${entity}: ${records.length}`);
    for (const record of records.slice(0, 20))
      console.log(`    • ${record.demoWorldId} (pipedrive id ${record.id})`);
    if (records.length > 20) console.log(`    … and ${records.length - 20} more`);
  }

  if (total === 0) {
    console.log("\nNothing to do.");
    return;
  }
  if (!confirm) {
    console.log(`\n${total} record(s) would be deleted. Rerun with --confirm to delete them.`);
    return;
  }

  for (const entity of ENTITIES) {
    const records = found.get(entity) ?? [];
    for (const record of records) await client.remove(entity, record.id);
    if (records.length > 0) console.log(`Deleted ${records.length} ${entity} record(s).`);
  }
  console.log(`\nDone. ${total} record(s) deleted (restorable in Pipedrive for 30 days).`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
