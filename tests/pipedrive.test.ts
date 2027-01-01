/**
 * Pipedrive connector tests. No network: an in-memory fake answers the v2
 * endpoints the client calls, so the import, the schema setup and the
 * connector run end to end against it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { testConfig } from "./fixture.js";
import { emptyWorld } from "../src/ledger/ledger.js";
import type { Account, Contact, Opportunity, Rep, World } from "../src/ledger/schema.js";
import { CohortIndex } from "../src/cohort.js";
import type { Config } from "../src/config/schema.js";
import { PipedriveClient, pipedriveOrigin, type PipedriveStage } from "../src/connectors/pipedrive/client.js";
import { ensurePipedriveSchema, PIPEDRIVE_FIELDS } from "../src/connectors/pipedrive/schema.js";
import {
  dealRecord,
  importPipedriveDataset,
  organizationRecord,
  personRecord,
  pipedriveStageFor,
  selectPipedriveDataset,
  selectPipeline,
} from "../src/connectors/pipedrive/import.js";
import { pipedriveDataset, reconcilePipedrive } from "../src/connectors/pipedrive/connector.js";
import { verifyPipedriveDataset } from "../src/connectors/pipedrive/verify.js";

// --- fixtures ---------------------------------------------------------------

const account = (id: string, overrides: Partial<Account> = {}): Account => ({
  id,
  name: `Real Logo ${id}`,
  domain: `${id}.example.com`,
  industry: "DevTools",
  size: "SMB",
  employeeBand: "51-200",
  revenueBand: "<$10M",
  fundingStage: "Seed",
  region: "NA",
  triggers: ["New CMO"],
  techStack: ["Salesforce"],
  icpScore: 50,
  icpTier: "Tier 2",
  external: {},
  ...overrides,
});

const opportunity = (
  id: string,
  accountId: string,
  status: Opportunity["status"],
  overrides: Partial<Opportunity> = {},
): Opportunity => ({
  id,
  name: `${id} deal`,
  accountId,
  ownerRepId: "rep-1",
  amount: 24000,
  tier: "professional",
  billingTerm: "annual",
  stage: status === "open" ? "Evaluation" : "Closed",
  status,
  complexity: "Medium",
  createdDate: "2026-01-05",
  closeDate: status === "open" ? undefined : "2026-02-20",
  stageHistory:
    status === "open"
      ? [{ stage: "Discovery", date: "2026-01-05" }]
      : [
          { stage: "Discovery", date: "2026-01-05" },
          { stage: "Proposal", date: "2026-01-30" },
          { stage: "Closed", date: "2026-02-20" },
        ],
  competitors: ["Vantage IQ"],
  winLossReason: status === "lost" ? "Price" : undefined,
  productFeedback: [],
  techStackRequirements: [],
  winLossMode: "none",
  contactIds: [`contact-${id}`],
  primaryContactId: `contact-${id}`,
  external: {},
  ...overrides,
});

const contact = (id: string, accountId: string): Contact => ({
  id,
  accountId,
  name: `Demo ${id}`,
  title: "VP Marketing",
  buyingRole: "Champion",
  email: `real-looking@${accountId}.test`,
  external: {},
});

const rep: Rep = {
  id: "rep-1",
  name: "Jordan Rep",
  email: "jordan@example.com",
  region: "NA",
  role: "ic",
  external: {},
};

function world(): World {
  const w = emptyWorld("pipedrive-test");
  w.reps = [rep];
  w.accounts = [account("acc-1"), account("acc-2")];
  w.opportunities = [
    opportunity("opp-1", "acc-1", "open"),
    opportunity("opp-2", "acc-1", "won"),
    opportunity("opp-3", "acc-2", "lost"),
  ];
  w.contacts = w.opportunities.map((o) => contact(`contact-${o.id}`, o.accountId));
  return w;
}

/** Pipedrive's out-of-the-box pipeline: no stage shares an engine stage name. */
const defaultStages: PipedriveStage[] = [
  "Qualified",
  "Contact Made",
  "Demo Scheduled",
  "Proposal Made",
  "Negotiations Started",
].map((name, i) => ({ id: 10 + i, name, order_nr: i + 1, pipeline_id: 1 }));

// --- in-memory Pipedrive ----------------------------------------------------

type Rec = { id: number; custom_fields: Record<string, unknown>; [key: string]: unknown };

class FakePipedrive {
  fields: Record<string, { field_code: string; field_name: string; field_type: string }[]> = {
    organizationFields: [],
    personFields: [],
    dealFields: [],
  };
  records: Record<string, Rec[]> = { organizations: [], persons: [], deals: [] };
  pipelines = [{ id: 1, name: "Sales", order_nr: 1 }];
  stages = defaultStages;
  calls: string[] = [];
  private nextId = 100;

  /** Provision every connector field, as `pipedrive:setup` would. */
  provision(): this {
    for (const [entity, specs] of Object.entries(PIPEDRIVE_FIELDS)) {
      for (const spec of specs) {
        this.fields[`${entity}Fields`]!.push({
          field_code: `${entity}_${spec.name}`,
          field_name: spec.name,
          field_type: spec.type,
        });
      }
    }
    return this;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    assert.equal(new Headers(init?.headers).get("x-api-token"), "test-token");
    this.calls.push(`${method} ${url.pathname}`);
    const [, , version, collection, id] = url.pathname.split("/");
    assert.equal(version, "v2");
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const ok = (data: unknown) =>
      new Response(JSON.stringify({ success: true, data, additional_data: { next_cursor: null } }), {
        status: 200,
      });

    if (collection!.endsWith("Fields")) {
      if (method === "GET") return ok(this.fields[collection!]);
      const field = {
        field_code: `${collection!.replace("Fields", "")}_${String(body.field_name)}`,
        field_name: String(body.field_name),
        field_type: String(body.field_type),
      };
      this.fields[collection!]!.push(field);
      return ok(field);
    }
    if (collection === "pipelines") return ok(this.pipelines);
    if (collection === "stages") {
      return ok(this.stages.filter((s) => String(s.pipeline_id) === url.searchParams.get("pipeline_id")));
    }
    const list = this.records[collection!]!;
    if (method === "GET") return ok(list);
    if (method === "POST") {
      const rec: Rec = { ...body, custom_fields: {}, id: this.nextId++ };
      Object.assign(rec.custom_fields, body.custom_fields);
      list.push(rec);
      return ok(rec);
    }
    const rec = list.find((r) => r.id === Number(id));
    if (!rec) return new Response(JSON.stringify({ success: false, error: "not found" }), { status: 404 });
    if (method === "DELETE") {
      list.splice(list.indexOf(rec), 1);
      return ok({ id: rec.id });
    }
    Object.assign(rec, {
      ...body,
      custom_fields: { ...rec.custom_fields, ...(body.custom_fields as object) },
    });
    return ok(rec);
  };

  client(): PipedriveClient {
    return new PipedriveClient("test-token", "https://acme.pipedrive.com", this.fetch, 0);
  }
}

function enabledConfig(): Config {
  const cfg = testConfig();
  return { ...cfg, connectors: { ...cfg.connectors, pipedrive: { enabled: true, currency: "EUR" } } };
}

function withEnv<T>(vars: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return run().finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const CREDS = { PIPEDRIVE_API_TOKEN: "test-token", PIPEDRIVE_COMPANY_DOMAIN: "acme" };
const NO_CREDS = { PIPEDRIVE_API_TOKEN: undefined, PIPEDRIVE_COMPANY_DOMAIN: undefined };
const noCohort = new CohortIndex({ version: 1, targetSize: 0, members: [] });

// --- mapping ----------------------------------------------------------------

test("pipedriveOrigin accepts a subdomain, a host or a URL", () => {
  assert.equal(pipedriveOrigin("acme"), "https://acme.pipedrive.com");
  assert.equal(pipedriveOrigin("acme.pipedrive.com"), "https://acme.pipedrive.com");
  assert.equal(pipedriveOrigin("https://acme.pipedrive.com/"), "https://acme.pipedrive.com");
});

test("organization mapping keeps the real name and records provenance", () => {
  const org = organizationRecord(account("acc-1", { name: "Acme Robotics", domain: "acmerobotics.com" }));
  assert.deepEqual(org.body, { name: "Acme Robotics" });
  assert.equal(org.custom.demo_world_domain, "acmerobotics.com");
  assert.equal(org.custom.demo_world_source, "synthetic");
  assert.equal(org.custom.demo_world_triggers, "New CMO");
});

test("person mapping links the organization and forces a non-deliverable email", () => {
  const person = personRecord(contact("con-1", "acc-1"), 7);
  assert.equal(person.body.name, "Demo con-1");
  assert.equal(person.body.org_id, 7);
  assert.deepEqual(person.body.emails, [{ value: "con-1@example.com", primary: true, label: "work" }]);
  assert.equal(person.custom.demo_world_job_title, "VP Marketing");
  assert.ok(person.custom.demo_world_notice?.includes("fabricated"));
});

test("open stages map by name first, then by position in the pipeline", () => {
  const named: PipedriveStage[] = ["Discovery", "Evaluation", "Proposal", "Negotiation"].map((name, i) => ({
    id: i + 1,
    name,
    order_nr: 4 - i, // order deliberately reversed: the name match wins
    pipeline_id: 1,
  }));
  assert.equal(pipedriveStageFor(opportunity("o", "a", "open", { stage: "Proposal" }), named), 3);

  const at = (stage: string) => pipedriveStageFor(opportunity("o", "a", "open", { stage }), defaultStages);
  assert.equal(at("Discovery"), 10);
  assert.equal(at("Evaluation"), 11);
  assert.equal(at("Proposal"), 13);
  assert.equal(at("Negotiation"), 14);
});

test("a closed deal sits on the last open stage it reached", () => {
  // History: Discovery → Proposal → Closed, so Proposal ("Proposal Made").
  assert.equal(pipedriveStageFor(opportunity("o", "a", "lost"), defaultStages), 13);
});

test("closed deals use Pipedrive's status and lost_reason; open deals carry neither", () => {
  const refs = { orgId: 1, personId: 2, pipelineId: 1, stages: defaultStages };
  const lost = dealRecord(opportunity("opp-3", "acc-2", "lost"), refs, rep, undefined, "USD").body;
  assert.equal(lost.status, "lost");
  assert.equal(lost.lost_reason, "Price");
  assert.equal(lost.lost_time, "2026-02-20T12:00:00Z");
  assert.equal(lost.won_time, undefined);

  const won = dealRecord(opportunity("opp-2", "acc-1", "won"), refs, rep, undefined, "USD").body;
  assert.equal(won.status, "won");
  assert.equal(won.lost_reason, undefined);
  assert.equal(won.won_time, "2026-02-20T12:00:00Z");

  const open = dealRecord(opportunity("opp-1", "acc-1", "open"), refs, rep, undefined, "USD");
  assert.equal(open.body.status, "open");
  assert.equal(open.body.title, "opp-1 deal");
  assert.equal(open.body.value, 24000);
  assert.equal(open.body.close_time, undefined);
  assert.equal(open.custom.demo_world_original_created_at, "2026-01-05");
});

test("pipeline selection honors the configured name and rejects an unknown one", () => {
  const pipelines = [
    { id: 2, name: "Renewals", order_nr: 2 },
    { id: 1, name: "Sales", order_nr: 1 },
  ];
  assert.equal(selectPipeline(pipelines).id, 1);
  assert.equal(selectPipeline(pipelines, "renewals").id, 2);
  assert.throws(() => selectPipeline(pipelines, "Missing"), /not found/);
});

// --- schema -------------------------------------------------------------------

test("pipedrive:setup creates every field once, then finds them all", async () => {
  const fake = new FakePipedrive();
  const total = Object.values(PIPEDRIVE_FIELDS).flat().length;
  assert.deepEqual(await ensurePipedriveSchema(fake.client()), { created: total, existing: 0 });
  assert.deepEqual(await ensurePipedriveSchema(fake.client()), { created: 0, existing: total });
});

test("the import refuses to run before pipedrive:setup", async () => {
  const fake = new FakePipedrive();
  const w = world();
  await assert.rejects(
    importPipedriveDataset(fake.client(), w, selectPipedriveDataset(w, { kind: "all" }), { currency: "USD" }),
    /pipedrive:setup/,
  );
});

// --- import -------------------------------------------------------------------

test("the import creates linked records, and a re-run updates instead of duplicating", async () => {
  const fake = new FakePipedrive().provision();
  const w = world();
  const dataset = selectPipedriveDataset(w, { kind: "all" });

  const first = await importPipedriveDataset(fake.client(), w, dataset, { currency: "EUR" });
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.organizations, { created: 2, updated: 0 });
  assert.deepEqual(first.persons, { created: 3, updated: 0 });
  assert.deepEqual(first.deals, { created: 3, updated: 0 });

  const org = fake.records.organizations!.find(
    (r) => r.custom_fields.organization_demo_world_id === "acc-2",
  )!;
  const person = fake.records.persons!.find((r) => r.custom_fields.person_demo_world_id === "contact-opp-3")!;
  const lost = fake.records.deals!.find((r) => r.custom_fields.deal_demo_world_id === "opp-3")!;
  assert.equal(person.org_id, org.id);
  assert.equal(lost.org_id, org.id);
  assert.equal(lost.person_id, person.id);
  assert.equal(lost.status, "lost");
  assert.equal(lost.lost_reason, "Price");
  assert.equal(lost.currency, "EUR");
  assert.equal(lost.pipeline_id, 1);

  const second = await importPipedriveDataset(fake.client(), w, dataset, { currency: "EUR" });
  assert.deepEqual(second.organizations, { created: 0, updated: 2 });
  assert.deepEqual(second.persons, { created: 0, updated: 3 });
  assert.deepEqual(second.deals, { created: 0, updated: 3 });
  assert.equal(fake.records.organizations!.length, 2);
  assert.equal(fake.records.persons!.length, 3);
  assert.equal(fake.records.deals!.length, 3);
});

test("records without demo_world_id are left alone", async () => {
  const fake = new FakePipedrive().provision();
  fake.records.organizations!.push({ id: 1, name: "Someone else's org", custom_fields: {} });
  const w = world();
  await importPipedriveDataset(fake.client(), w, selectPipedriveDataset(w, { kind: "all" }), {
    currency: "USD",
  });
  assert.ok(!fake.calls.includes("PATCH /api/v2/organizations/1"));
  assert.equal(fake.records.organizations!.length, 3);
});

// --- connector contract -------------------------------------------------------

test("the connector is a no-op when disabled in config", async () => {
  const stats = await reconcilePipedrive(world(), testConfig(), { dryRun: false, cohort: noCohort });
  assert.equal(stats.disabled, true);
  assert.match(stats.note ?? "", /disabled in config/);
});

test("the connector skips cleanly when credentials are absent", async () => {
  await withEnv(NO_CREDS, async () => {
    const stats = await reconcilePipedrive(
      world(),
      enabledConfig(),
      { dryRun: false, cohort: noCohort },
      () => assert.fail("no client without credentials"),
    );
    assert.equal(stats.disabled, true);
    assert.match(stats.note ?? "", /credentials absent/);
    assert.equal(stats.skipped, 2 + 3 + 3);
  });
});

test("--dry-run reports counts and makes no call", async () => {
  await withEnv(CREDS, async () => {
    const stats = await reconcilePipedrive(world(), enabledConfig(), { dryRun: true, cohort: noCohort }, () =>
      assert.fail("dry-run must not build a client"),
    );
    assert.equal(stats.created + stats.updated, 0);
    assert.match(stats.note ?? "", /2 organizations \/ 3 persons \/ 3 deals/);
  });
});

test("the cohort gate and --opp scope filter the dataset like HubSpot's", () => {
  const w = world();
  const cohort = new CohortIndex({
    version: 1,
    targetSize: 1,
    members: [{ oppId: "opp-3", accountName: "Real Logo acc-2", source: "seed", addedOn: "2026-01-01" }],
  });
  const gated = pipedriveDataset(w, { dryRun: true, cohort });
  assert.deepEqual(
    gated.opportunities.map((o) => o.id),
    ["opp-3"],
  );
  assert.deepEqual(
    gated.accounts.map((a) => a.id),
    ["acc-2"],
  );
  assert.deepEqual(
    gated.contacts.map((c) => c.id),
    ["contact-opp-3"],
  );

  const scoped = pipedriveDataset(w, { dryRun: true, cohort: noCohort, oppId: "opp-2" });
  assert.deepEqual(
    scoped.opportunities.map((o) => o.id),
    ["opp-2"],
  );
  assert.deepEqual(
    scoped.accounts.map((a) => a.id),
    ["acc-1"],
  );
});

test("an --opp outside the cohort is skipped before any credential check", async () => {
  const cohort = new CohortIndex({
    version: 1,
    targetSize: 1,
    members: [{ oppId: "opp-3", accountName: "x", source: "seed", addedOn: "2026-01-01" }],
  });
  const stats = await reconcilePipedrive(world(), enabledConfig(), { dryRun: false, cohort, oppId: "opp-1" });
  assert.match(stats.note ?? "", /not in the cohort/);
});

test("an enabled connector with credentials pushes through the client", async () => {
  const fake = new FakePipedrive().provision();
  await withEnv(CREDS, async () => {
    const stats = await reconcilePipedrive(
      world(),
      enabledConfig(),
      { dryRun: false, cohort: noCohort },
      () => fake.client(),
    );
    assert.deepEqual(stats.errors, []);
    assert.equal(stats.created, 8);
    assert.equal(
      fake.records.deals!.every((d) => d.currency === "EUR"),
      true,
    );
  });
});

// --- verify -------------------------------------------------------------------

test("pipedrive:verify finds nothing wrong right after an import", async () => {
  const fake = new FakePipedrive().provision();
  const w = world();
  const dataset = selectPipedriveDataset(w, { kind: "all" });
  await importPipedriveDataset(fake.client(), w, dataset, { currency: "EUR" });
  const writes = fake.calls.length;

  const report = await verifyPipedriveDataset(fake.client(), w, dataset, { currency: "EUR" });
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.checked, { organizations: 2, persons: 3, deals: 3 });
  assert.ok(
    fake.calls.slice(writes).every((call) => call.startsWith("GET ")),
    "verify only reads",
  );
});

test("pipedrive:verify reports missing, duplicated, changed and unlinked records", async () => {
  const fake = new FakePipedrive().provision();
  const w = world();
  const dataset = selectPipedriveDataset(w, { kind: "all" });
  await importPipedriveDataset(fake.client(), w, dataset, { currency: "EUR" });

  const deals = fake.records.deals!;
  const persons = fake.records.persons!;
  deals.splice(
    deals.findIndex((r) => r.custom_fields.deal_demo_world_id === "opp-1"),
    1,
  );
  const lost = deals.find((r) => r.custom_fields.deal_demo_world_id === "opp-3")!;
  lost.status = "open";
  lost.custom_fields.deal_demo_world_tier = "enterprise";
  const person = persons.find((r) => r.custom_fields.person_demo_world_id === "contact-opp-2")!;
  person.org_id = 9999;
  persons.push({ ...person, id: 555, custom_fields: { ...person.custom_fields } });

  const report = await verifyPipedriveDataset(fake.client(), w, dataset, { currency: "EUR" });
  const seen = report.issues.map((i) => `${i.kind} ${i.entity} ${i.message.split(":")[0]}`);
  assert.deepEqual(seen.sort(), [
    `duplicate contact-opp-2 2 person records share demo_world_id=contact-opp-2 (ids ${person.id}, 555)`,
    "link contact-opp-2 org_id",
    "mismatch opp-3 deal.demo_world_tier",
    "mismatch opp-3 deal.status",
    "missing opp-1 no deal with demo_world_id=opp-1",
  ]);
});
