/**
 * Read-only check of a prior Pipedrive push. Re-derives the records the import
 * would write for a dataset, lists what the company holds, and reports every
 * record that is missing, duplicated (two records share a `demo_world_id`),
 * carries a different value, or lacks its organization or person link.
 * Never writes.
 */

import type { World } from "../../ledger/schema.js";
import { Ledger } from "../../ledger/ledger.js";
import type { PipedriveClient, PipedriveEntity, PipedriveRecord } from "./client.js";
import {
  dealRecord,
  organizationRecord,
  personRecord,
  selectPipeline,
  type MappedRecord,
  type PipedriveDataset,
  type PipedriveImportOptions,
} from "./import.js";
import { ID_FIELD, resolvePipedriveFieldKeys, type PipedriveFieldKeys } from "./schema.js";

export interface PipedriveVerifyIssue {
  kind: "missing" | "duplicate" | "mismatch" | "link";
  entity: string;
  message: string;
}

export interface PipedriveVerifyReport {
  checked: { organizations: number; persons: number; deals: number };
  issues: PipedriveVerifyIssue[];
}

/** Built-in fields compared when the mapping sets them. Links are checked separately. */
const COMPARED = ["name", "title", "value", "currency", "pipeline_id", "stage_id", "status", "lost_reason"];

/** Empty, null and absent all mean "no value"; numbers compare by value. */
function same(expected: unknown, actual: unknown): boolean {
  const blank = (v: unknown) => v === null || v === undefined || v === "";
  if (blank(expected) || blank(actual)) return blank(expected) && blank(actual);
  if (typeof expected === "number" || typeof actual === "number") return Number(expected) === Number(actual);
  return String(expected) === String(actual);
}

const show = (v: unknown) => (v === null || v === undefined || v === "" ? "(empty)" : JSON.stringify(v));

/** Records of one type grouped by their `demo_world_id`. */
async function groupByDemoWorldId(
  client: PipedriveClient,
  entity: PipedriveEntity,
  keys: PipedriveFieldKeys,
): Promise<Map<string, PipedriveRecord[]>> {
  const idKey = keys[entity].get(ID_FIELD)!;
  const groups = new Map<string, PipedriveRecord[]>();
  for (const record of await client.records(entity)) {
    const value = record.custom_fields?.[idKey];
    if (typeof value !== "string" || !value) continue;
    groups.set(value, [...(groups.get(value) ?? []), record]);
  }
  return groups;
}

/** The single record for a ledger id, or undefined after logging why not. */
function pick(
  groups: Map<string, PipedriveRecord[]>,
  entity: PipedriveEntity,
  sourceId: string,
  issues: PipedriveVerifyIssue[],
): PipedriveRecord | undefined {
  const found = groups.get(sourceId) ?? [];
  if (found.length === 0) {
    issues.push({
      kind: "missing",
      entity: sourceId,
      message: `no ${entity} with demo_world_id=${sourceId}`,
    });
    return undefined;
  }
  if (found.length > 1) {
    issues.push({
      kind: "duplicate",
      entity: sourceId,
      message: `${found.length} ${entity} records share demo_world_id=${sourceId} (ids ${found.map((r) => r.id).join(", ")})`,
    });
  }
  return found[0];
}

function compare(
  record: PipedriveRecord,
  mapped: MappedRecord,
  entity: PipedriveEntity,
  sourceId: string,
  keys: PipedriveFieldKeys,
  issues: PipedriveVerifyIssue[],
): void {
  const actual = record as unknown as Record<string, unknown>;
  for (const field of COMPARED) {
    if (!(field in mapped.body)) continue;
    if (!same(mapped.body[field], actual[field])) {
      issues.push({
        kind: "mismatch",
        entity: sourceId,
        message: `${entity}.${field}: expected ${show(mapped.body[field])}, found ${show(actual[field])}`,
      });
    }
  }
  for (const [name, value] of Object.entries(mapped.custom)) {
    const found = record.custom_fields?.[keys[entity].get(name)!];
    if (!same(value, found)) {
      issues.push({
        kind: "mismatch",
        entity: sourceId,
        message: `${entity}.${name}: expected ${show(value)}, found ${show(found)}`,
      });
    }
  }
}

function checkLink(
  record: PipedriveRecord,
  field: "org_id" | "person_id",
  expected: number | undefined,
  sourceId: string,
  issues: PipedriveVerifyIssue[],
): void {
  if (expected === undefined) return;
  const actual = (record as unknown as Record<string, unknown>)[field];
  if (!same(expected, actual)) {
    issues.push({
      kind: "link",
      entity: sourceId,
      message: `${field}: expected ${expected}, found ${show(actual)}`,
    });
  }
}

export async function verifyPipedriveDataset(
  client: PipedriveClient,
  world: World,
  dataset: PipedriveDataset,
  options: PipedriveImportOptions,
  onProgress: (message: string) => void = () => undefined,
): Promise<PipedriveVerifyReport> {
  const report: PipedriveVerifyReport = { checked: { organizations: 0, persons: 0, deals: 0 }, issues: [] };
  const { issues } = report;
  const ledger = new Ledger(world);
  const keys = await resolvePipedriveFieldKeys(client);
  const pipeline = selectPipeline(await client.pipelines(), options.pipeline);
  const stages = await client.stages(pipeline.id);

  onProgress(`organizations: checking ${dataset.accounts.length}...`);
  const orgs = await groupByDemoWorldId(client, "organization", keys);
  const orgIds = new Map<string, number>();
  for (const account of dataset.accounts) {
    report.checked.organizations++;
    const record = pick(orgs, "organization", account.id, issues);
    if (!record) continue;
    orgIds.set(account.id, record.id);
    compare(record, organizationRecord(account), "organization", account.id, keys, issues);
  }

  onProgress(`persons: checking ${dataset.contacts.length}...`);
  const persons = await groupByDemoWorldId(client, "person", keys);
  const personIds = new Map<string, number>();
  for (const contact of dataset.contacts) {
    report.checked.persons++;
    const record = pick(persons, "person", contact.id, issues);
    if (!record) continue;
    personIds.set(contact.id, record.id);
    compare(record, personRecord(contact, undefined), "person", contact.id, keys, issues);
    checkLink(record, "org_id", orgIds.get(contact.accountId), contact.id, issues);
  }

  onProgress(`deals: checking ${dataset.opportunities.length}...`);
  const deals = await groupByDemoWorldId(client, "deal", keys);
  for (const opportunity of dataset.opportunities) {
    report.checked.deals++;
    const record = pick(deals, "deal", opportunity.id, issues);
    if (!record) continue;
    const owner = ledger.rep(opportunity.ownerRepId);
    const manager = owner.managerId ? ledger.rep(owner.managerId) : undefined;
    const primary = opportunity.primaryContactId ?? opportunity.contactIds[0];
    const mapped = dealRecord(
      opportunity,
      { pipelineId: pipeline.id, stages },
      owner,
      manager,
      options.currency,
    );
    compare(record, mapped, "deal", opportunity.id, keys, issues);
    checkLink(record, "org_id", orgIds.get(opportunity.accountId), opportunity.id, issues);
    checkLink(record, "person_id", primary ? personIds.get(primary) : undefined, opportunity.id, issues);
  }

  return report;
}
