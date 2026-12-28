/**
 * The custom fields the Pipedrive connector writes. Pipedrive addresses a
 * custom field by a generated key, so the fields are created once under a
 * stable name (`npm run pipedrive:setup`) and the import resolves name → key
 * at run time. `demo_world_id` is the upsert key on every record type.
 *
 * Fields mirror the HubSpot connector's `demo_world_*` properties, plus the
 * two values Pipedrive has no built-in field for without contact sync
 * (organization domain, person job title).
 */

import type { PipedriveClient, PipedriveEntity, PipedriveFieldType } from "./client.js";

export interface PipedriveFieldSpec {
  name: string;
  type: PipedriveFieldType;
}

const varchar = (name: string): PipedriveFieldSpec => ({ name, type: "varchar" });
/** Large text: list values and notices can pass varchar's 255-character cap. */
const text = (name: string): PipedriveFieldSpec => ({ name, type: "text" });
const date = (name: string): PipedriveFieldSpec => ({ name, type: "date" });

export const ID_FIELD = "demo_world_id";

export const PIPEDRIVE_FIELDS: Record<PipedriveEntity, PipedriveFieldSpec[]> = {
  organization: [
    varchar(ID_FIELD),
    text("demo_world_notice"),
    varchar("demo_world_domain"),
    varchar("demo_world_source"),
    varchar("demo_world_industry"),
    varchar("demo_world_company_size"),
    varchar("demo_world_employee_band"),
    varchar("demo_world_revenue_band"),
    varchar("demo_world_funding_stage"),
    varchar("demo_world_region"),
    text("demo_world_triggers"),
    text("demo_world_tech_stack"),
  ],
  person: [
    varchar(ID_FIELD),
    text("demo_world_notice"),
    varchar("demo_world_job_title"),
    varchar("demo_world_buying_role"),
    varchar("demo_world_seniority"),
  ],
  deal: [
    varchar(ID_FIELD),
    text("demo_world_notice"),
    varchar("demo_world_source_stage"),
    varchar("demo_world_source_status"),
    varchar("demo_world_tier"),
    varchar("demo_world_billing_term"),
    varchar("demo_world_complexity"),
    text("demo_world_competitors"),
    varchar("demo_world_win_loss_reason"),
    varchar("demo_world_ae_loss_reason"),
    text("demo_world_price_feedback"),
    text("demo_world_product_feedback"),
    text("demo_world_tech_requirements"),
    varchar("demo_world_win_loss_mode"),
    varchar("demo_world_account_executive"),
    varchar("demo_world_ae_email"),
    varchar("demo_world_sales_manager"),
    date("demo_world_original_created_at"),
  ],
};

const ENTITIES = Object.keys(PIPEDRIVE_FIELDS) as PipedriveEntity[];

/** Field name → generated key, per record type. */
export type PipedriveFieldKeys = Record<PipedriveEntity, Map<string, string>>;

/** Create every missing field. Idempotent: existing fields (matched by name) are left alone. */
export async function ensurePipedriveSchema(
  client: PipedriveClient | undefined,
  options: { dryRun?: boolean; log?: (message: string) => void } = {},
): Promise<{ created: number; existing: number }> {
  const log = options.log ?? (() => undefined);
  let created = 0;
  let existing = 0;

  for (const entity of ENTITIES) {
    if (options.dryRun) {
      for (const spec of PIPEDRIVE_FIELDS[entity]) log(`  ~ ${entity}.${spec.name} (${spec.type})`);
      continue;
    }
    if (!client) throw new Error("Pipedrive client is required outside dry-run mode");
    const present = new Map((await client.fields(entity)).map((f) => [f.field_name, f]));
    for (const spec of PIPEDRIVE_FIELDS[entity]) {
      const found = present.get(spec.name);
      if (found) {
        if (found.field_type && found.field_type !== spec.type) {
          throw new Error(
            `Pipedrive ${entity} field "${spec.name}" exists as ${found.field_type}, expected ${spec.type}; delete it and rerun pipedrive:setup`,
          );
        }
        existing++;
        log(`  = ${entity}.${spec.name} (existing)`);
        continue;
      }
      await client.createField(entity, spec.name, spec.type);
      created++;
      log(`  + ${entity}.${spec.name} (created)`);
    }
  }
  return { created, existing };
}

/** Resolve every connector field's key. Throws, naming the gaps, if `pipedrive:setup` has not run. */
export async function resolvePipedriveFieldKeys(client: PipedriveClient): Promise<PipedriveFieldKeys> {
  const keys = {} as PipedriveFieldKeys;
  const missing: string[] = [];
  for (const entity of ENTITIES) {
    const byName = new Map((await client.fields(entity)).map((f) => [f.field_name, f.field_code]));
    keys[entity] = new Map();
    for (const spec of PIPEDRIVE_FIELDS[entity]) {
      const key = byName.get(spec.name);
      if (key) keys[entity].set(spec.name, key);
      else missing.push(`${entity}.${spec.name}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Pipedrive is missing ${missing.length} custom field(s) (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}). Run \`npm run pipedrive:setup\` first.`,
    );
  }
  return keys;
}
