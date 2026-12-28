/**
 * Pipedrive CRM import: organizations, persons and deals, structure only.
 *
 *   account     → Organization
 *   contact     → Person, linked to its Organization
 *   opportunity → Deal in one pipeline, linked to its Organization and
 *                 primary Person
 *
 * Every record carries the ledger id in the `demo_world_id` custom field. The
 * import lists the existing records once, indexes them by that field, then
 * updates a match or creates a new record, so re-runs never duplicate. Open
 * deals land on the stage whose name matches the engine stage, else on the
 * stage at the same relative position in the pipeline. Closed deals use
 * Pipedrive's own `status` (won / lost) and `lost_reason`.
 *
 * As with HubSpot, company names and domains mirror the ledger (real target
 * accounts) while contacts and deals are synthetic: every record carries a
 * `demo_world_notice`, and person emails are rewritten to non-deliverable
 * addresses. Activities, notes and files are out of scope.
 */

import type { Account, Contact, Opportunity, Rep, World } from "../../ledger/schema.js";
import { Ledger } from "../../ledger/ledger.js";
import type { PipedriveClient, PipedriveEntity, PipedrivePipeline, PipedriveStage } from "./client.js";
import { ID_FIELD, resolvePipedriveFieldKeys, type PipedriveFieldKeys } from "./schema.js";

export type PipedriveScope = { kind: "opportunity"; oppId: string } | { kind: "all" };

export interface PipedriveDataset {
  accounts: Account[];
  contacts: Contact[];
  opportunities: Opportunity[];
}

export interface PipedriveImportOptions {
  /** Pipeline name to import into; the first pipeline by order when omitted. */
  pipeline?: string;
  currency: string;
}

type Counter = { created: number; updated: number };

export interface PipedriveImportStats {
  organizations: Counter;
  persons: Counter;
  deals: Counter;
  errors: { entity: string; message: string }[];
}

/** Custom field values by field name; `null` clears a field. */
type CustomValues = Record<string, string | null>;

export interface MappedRecord {
  body: Record<string, unknown>;
  custom: CustomValues;
}

const OPEN_STAGES = ["Discovery", "Evaluation", "Proposal", "Negotiation"];

const companyNotice =
  "Real target account tracked by the Demo-World pipeline generator. The deal and contact data on this record is synthetic, generated for CRM-connector testing.";
const fabricatedNotice = "Clearly-fabricated demo data, generated for isolated CRM-connector testing.";

function sortedById<T extends { id: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.id.localeCompare(b.id));
}

/** Select the dataset to import for a given scope. Never mutates the ledger. */
export function selectPipedriveDataset(world: World, scope: PipedriveScope): PipedriveDataset {
  if (scope.kind === "all") {
    return {
      accounts: sortedById(world.accounts),
      contacts: sortedById(world.contacts),
      opportunities: sortedById(world.opportunities),
    };
  }
  const opportunity = world.opportunities.find((o) => o.id === scope.oppId);
  if (!opportunity) throw new Error(`--opp: opportunity ${scope.oppId} not found in the ledger`);
  const account = world.accounts.find((a) => a.id === opportunity.accountId);
  if (!account) throw new Error(`--opp: account ${opportunity.accountId} for ${opportunity.id} not found`);
  const contactIds = new Set(opportunity.contactIds);
  return {
    accounts: [account],
    contacts: sortedById(world.contacts.filter((c) => contactIds.has(c.id))),
    opportunities: [opportunity],
  };
}

const orNull = (value: string | undefined): string | null => (value ? value : null);

export function organizationRecord(account: Account): MappedRecord {
  return {
    body: { name: account.name },
    custom: {
      demo_world_notice: companyNotice,
      demo_world_domain: orNull(account.domain),
      demo_world_source: account.source ?? "synthetic",
      demo_world_industry: orNull(account.industry),
      demo_world_company_size: orNull(account.size),
      demo_world_employee_band: orNull(account.employeeBand),
      demo_world_revenue_band: orNull(account.revenueBand),
      demo_world_funding_stage: orNull(account.fundingStage),
      demo_world_region: orNull(account.region),
      demo_world_triggers: orNull(account.triggers.join("; ")),
      demo_world_tech_stack: orNull(account.techStack.join("; ")),
    },
  };
}

export function personRecord(contact: Contact, orgId: number | undefined): MappedRecord {
  return {
    body: {
      name: contact.name,
      ...(orgId !== undefined ? { org_id: orgId } : {}),
      // Synthetic people, even on a real-account organization. Never emit a
      // source-lookalike or deliverable address (see DISCLAIMER.md).
      emails: [{ value: `${contact.id}@example.com`, primary: true, label: "work" }],
    },
    custom: {
      demo_world_notice: fabricatedNotice,
      demo_world_job_title: orNull(contact.title),
      demo_world_buying_role: orNull(contact.buyingRole),
      demo_world_seniority: orNull(contact.seniority),
    },
  };
}

/** The last open stage a deal reached: its current stage, or for a closed deal the stage before Closed. */
function lastOpenStage(opportunity: Opportunity): string {
  if (opportunity.status === "open") return opportunity.stage;
  const before = [...opportunity.stageHistory].reverse().find((entry) => entry.stage !== "Closed");
  return before?.stage ?? "Negotiation";
}

export function pipedriveStageFor(opportunity: Opportunity, stages: PipedriveStage[]): number {
  const ordered = stages.filter((s) => !s.is_deleted).sort((a, b) => a.order_nr - b.order_nr);
  if (ordered.length === 0) throw new Error("Pipedrive pipeline has no stages");
  const source = lastOpenStage(opportunity);
  const byName = ordered.find((s) => s.name.trim().toLowerCase() === source.toLowerCase());
  if (byName) return byName.id;
  const ratio = Math.max(0, OPEN_STAGES.indexOf(source)) / (OPEN_STAGES.length - 1);
  return ordered[Math.round(ratio * (ordered.length - 1))]!.id;
}

/** Noon UTC on the deal's close date: the simulated close, not the reconcile time. */
function closeTime(opportunity: Opportunity): string {
  return `${opportunity.closeDate ?? opportunity.createdDate}T12:00:00Z`;
}

function originalCreatedDate(opportunity: Opportunity): string {
  return (opportunity.createdAt ?? opportunity.createdDate).slice(0, 10);
}

export function dealRecord(
  opportunity: Opportunity,
  refs: { orgId?: number; personId?: number; pipelineId: number; stages: PipedriveStage[] },
  owner: Rep,
  manager: Rep | undefined,
  currency: string,
): MappedRecord {
  const outcome: Record<string, unknown> =
    opportunity.status === "won"
      ? { won_time: closeTime(opportunity), close_time: closeTime(opportunity) }
      : opportunity.status === "lost"
        ? {
            lost_time: closeTime(opportunity),
            close_time: closeTime(opportunity),
            ...(opportunity.winLossReason ? { lost_reason: opportunity.winLossReason } : {}),
          }
        : opportunity.closeDate
          ? { expected_close_date: opportunity.closeDate }
          : {};
  return {
    body: {
      // The title mirrors the ledger exactly, as in Salesforce and HubSpot; the
      // "synthetic" signal lives in `demo_world_notice` instead.
      title: opportunity.name,
      value: opportunity.amount,
      currency,
      pipeline_id: refs.pipelineId,
      stage_id: pipedriveStageFor(opportunity, refs.stages),
      status: opportunity.status,
      ...(refs.orgId !== undefined ? { org_id: refs.orgId } : {}),
      ...(refs.personId !== undefined ? { person_id: refs.personId } : {}),
      ...outcome,
    },
    custom: {
      demo_world_notice: fabricatedNotice,
      demo_world_source_stage: orNull(opportunity.stage),
      demo_world_source_status: opportunity.status,
      demo_world_tier: orNull(opportunity.tier),
      demo_world_billing_term: orNull(opportunity.billingTerm),
      demo_world_complexity: orNull(opportunity.complexity),
      demo_world_competitors: orNull(opportunity.competitors.join("; ")),
      demo_world_win_loss_reason: orNull(opportunity.winLossReason),
      demo_world_ae_loss_reason: orNull(opportunity.repLossReason),
      demo_world_price_feedback: orNull(opportunity.priceFeedback),
      demo_world_product_feedback: orNull(opportunity.productFeedback.join("; ")),
      demo_world_tech_requirements: orNull(opportunity.techStackRequirements.join("; ")),
      demo_world_win_loss_mode: orNull(opportunity.winLossMode),
      demo_world_account_executive: owner.name,
      demo_world_ae_email: orNull(owner.email),
      demo_world_sales_manager: orNull(manager?.name),
      demo_world_original_created_at: originalCreatedDate(opportunity),
    },
  };
}

export function selectPipeline(pipelines: PipedrivePipeline[], name?: string): PipedrivePipeline {
  const active = pipelines.filter((p) => !p.is_deleted).sort((a, b) => a.order_nr - b.order_nr);
  if (name) {
    const match = active.find((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase());
    if (!match) {
      throw new Error(
        `Pipedrive pipeline "${name}" not found (have: ${active.map((p) => p.name).join(", ") || "none"})`,
      );
    }
    return match;
  }
  if (!active[0]) throw new Error("Pipedrive has no active pipeline");
  return active[0];
}

/** Existing records of one type, keyed by their `demo_world_id`. */
async function indexByDemoWorldId(
  client: PipedriveClient,
  entity: PipedriveEntity,
  idKey: string,
): Promise<Map<string, number>> {
  const index = new Map<string, number>();
  for (const record of await client.records(entity)) {
    const value = record.custom_fields?.[idKey];
    if (typeof value === "string" && value && !index.has(value)) index.set(value, record.id);
  }
  return index;
}

async function upsert(
  client: PipedriveClient,
  entity: PipedriveEntity,
  sourceId: string,
  mapped: MappedRecord,
  keys: PipedriveFieldKeys,
  index: Map<string, number>,
  counter: Counter,
): Promise<number> {
  const custom: Record<string, string | null> = {};
  for (const [name, value] of Object.entries({ ...mapped.custom, [ID_FIELD]: sourceId })) {
    custom[keys[entity].get(name)!] = value;
  }
  const body = { ...mapped.body, custom_fields: custom };
  const existing = index.get(sourceId);
  if (existing !== undefined) {
    await client.update(entity, existing, body);
    counter.updated++;
    return existing;
  }
  const created = await client.create(entity, body);
  index.set(sourceId, created.id);
  counter.created++;
  return created.id;
}

/**
 * Import in dependency order (organizations, persons, deals), so a link is
 * never written before its target exists. A record that fails is logged and
 * its dependents go without the link; if every organization fails the run
 * aborts, since that points at credentials or schema rather than data.
 */
export async function importPipedriveDataset(
  client: PipedriveClient,
  world: World,
  dataset: PipedriveDataset,
  options: PipedriveImportOptions,
  onProgress: (message: string) => void = () => undefined,
): Promise<PipedriveImportStats> {
  const stats: PipedriveImportStats = {
    organizations: { created: 0, updated: 0 },
    persons: { created: 0, updated: 0 },
    deals: { created: 0, updated: 0 },
    errors: [],
  };
  const ledger = new Ledger(world);
  const keys = await resolvePipedriveFieldKeys(client);
  const pipeline = selectPipeline(await client.pipelines(), options.pipeline);
  const stages = await client.stages(pipeline.id);

  const orgIds = new Map<string, number>();
  if (dataset.accounts.length > 0) {
    onProgress(`organizations: upserting ${dataset.accounts.length}...`);
    const index = await indexByDemoWorldId(client, "organization", keys.organization.get(ID_FIELD)!);
    for (const account of dataset.accounts) {
      try {
        const id = await upsert(
          client,
          "organization",
          account.id,
          organizationRecord(account),
          keys,
          index,
          stats.organizations,
        );
        orgIds.set(account.id, id);
      } catch (error) {
        stats.errors.push({ entity: account.id, message: (error as Error).message });
      }
    }
    if (orgIds.size === 0) {
      throw new Error(
        `Pipedrive rejected every organization (${stats.errors.length} error(s), first: ${stats.errors[0]?.message}). ` +
          "Aborting before persons and deals. Check the API token, company domain, and that `pipedrive:setup` has run.",
      );
    }
  }

  const personIds = new Map<string, number>();
  if (dataset.contacts.length > 0) {
    onProgress(`persons: upserting ${dataset.contacts.length}...`);
    const index = await indexByDemoWorldId(client, "person", keys.person.get(ID_FIELD)!);
    for (const contact of dataset.contacts) {
      try {
        const id = await upsert(
          client,
          "person",
          contact.id,
          personRecord(contact, orgIds.get(contact.accountId)),
          keys,
          index,
          stats.persons,
        );
        personIds.set(contact.id, id);
      } catch (error) {
        stats.errors.push({ entity: contact.id, message: (error as Error).message });
      }
    }
  }

  if (dataset.opportunities.length > 0) {
    onProgress(`deals: upserting ${dataset.opportunities.length}...`);
    const index = await indexByDemoWorldId(client, "deal", keys.deal.get(ID_FIELD)!);
    for (const opportunity of dataset.opportunities) {
      try {
        const owner = ledger.rep(opportunity.ownerRepId);
        const manager = owner.managerId ? ledger.rep(owner.managerId) : undefined;
        const primary = opportunity.primaryContactId ?? opportunity.contactIds[0];
        const mapped = dealRecord(
          opportunity,
          {
            orgId: orgIds.get(opportunity.accountId),
            personId: primary ? personIds.get(primary) : undefined,
            pipelineId: pipeline.id,
            stages,
          },
          owner,
          manager,
          options.currency,
        );
        await upsert(client, "deal", opportunity.id, mapped, keys, index, stats.deals);
      } catch (error) {
        stats.errors.push({ entity: opportunity.id, message: (error as Error).message });
      }
    }
  }

  onProgress(
    `done: organizations +${stats.organizations.created}/~${stats.organizations.updated}, ` +
      `persons +${stats.persons.created}/~${stats.persons.updated}, ` +
      `deals +${stats.deals.created}/~${stats.deals.updated}, errors=${stats.errors.length}`,
  );
  return stats;
}
