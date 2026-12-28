/**
 * Pipedrive as a registered CRM connector, structure only (organizations,
 * persons, deals; no activities, notes or files). Wraps the deterministic
 * importer in ./import.ts.
 *
 * Disabled by default in `config/connectors.yaml`: most operators run one CRM.
 */

import type { World } from "../../ledger/schema.js";
import type { Config } from "../../config/schema.js";
import { hasEnv } from "../../util/env.js";
import {
  type Connector,
  type ReconcileOptions,
  type ReconcileStats,
  emptyStats,
  disabledStats,
} from "../types.js";
import { CohortIndex } from "../../cohort.js";
import { PipedriveClient } from "./client.js";
import { importPipedriveDataset, selectPipedriveDataset, type PipedriveDataset } from "./import.js";

export const PIPEDRIVE_ENV = ["PIPEDRIVE_API_TOKEN", "PIPEDRIVE_COMPANY_DOMAIN"] as const;

/** The dataset this run pushes: `--opp=` scope first, then the cohort gate, exactly as HubSpot does. */
export function pipedriveDataset(world: World, opts: ReconcileOptions): PipedriveDataset {
  const cohort = opts.cohort ?? new CohortIndex();
  const scope = opts.oppId
    ? ({ kind: "opportunity", oppId: opts.oppId } as const)
    : ({ kind: "all" } as const);
  const full = selectPipedriveDataset(world, scope);
  if (!cohort.active) return full;
  const opportunities = full.opportunities.filter((o) => cohort.has(o.id));
  const acctIds = new Set(opportunities.map((o) => o.accountId));
  const keepContacts = new Set(opportunities.flatMap((o) => o.contactIds));
  return {
    accounts: full.accounts.filter((a) => acctIds.has(a.id)),
    contacts: full.contacts.filter((c) => keepContacts.has(c.id)),
    opportunities,
  };
}

export async function reconcilePipedrive(
  world: World,
  cfg: Config,
  opts: ReconcileOptions,
  makeClient: () => PipedriveClient = () => PipedriveClient.fromEnv(),
): Promise<ReconcileStats> {
  const settings = cfg.connectors.pipedrive;
  if (!settings.enabled) return disabledStats("pipedrive");
  const stats = emptyStats("pipedrive");

  const dataset = pipedriveDataset(world, opts);
  const total = dataset.accounts.length + dataset.contacts.length + dataset.opportunities.length;
  if (opts.oppId && dataset.opportunities.length === 0) {
    stats.note = `opportunity ${opts.oppId} not found or not in the cohort, skipped`;
    return stats;
  }

  if (!hasEnv(...PIPEDRIVE_ENV)) {
    stats.disabled = true;
    stats.note = "Pipedrive credentials absent (.env), skipped";
    stats.skipped = total;
    return stats;
  }

  if (opts.dryRun) {
    stats.note = `dry-run (${dataset.accounts.length} organizations / ${dataset.contacts.length} persons / ${dataset.opportunities.length} deals)`;
    stats.skipped = total;
    return stats;
  }

  const result = await importPipedriveDataset(makeClient(), world, dataset, {
    pipeline: settings.pipeline,
    currency: settings.currency,
  });
  for (const bucket of [result.organizations, result.persons, result.deals]) {
    stats.created += bucket.created;
    stats.updated += bucket.updated;
  }
  stats.errors.push(...result.errors);
  stats.note = "structure only (organizations/persons/deals)";
  return stats;
}

export const pipedriveConnector: Connector = {
  name: "pipedrive",
  reconcile: (world, cfg, opts) => reconcilePipedrive(world, cfg, opts),
};
