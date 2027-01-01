# Pipedrive connector

Pipedrive is a structure-only CRM destination: organizations, persons and deals. No activities, notes or files. It talks to Pipedrive's REST API v2 with a personal API token, not the OAuth-based MCP server, because it runs headless inside `npm run apply -- --reconcile` and the [weekly workflow](../automation.md).

> **Dedicated test company only.** Use a Pipedrive company that exists solely for this (a trial works). Never point the token at a production company.

## Mapping

| Ledger | Pipedrive | Idempotency key |
| --- | --- | --- |
| account | Organization | custom field `demo_world_id` |
| contact | Person, linked to its Organization | custom field `demo_world_id` |
| opportunity | Deal in one pipeline, linked to its Organization and primary Person | custom field `demo_world_id` |

- **Open deals** land on the stage whose name matches the engine stage (Discovery, Evaluation, Proposal, Negotiation). If no stage matches, the deal lands on the stage at the same relative position in the pipeline's order, so Pipedrive's default five-stage pipeline works unchanged.
- **Closed deals** use Pipedrive's own `status` (`won` or `lost`), stamped with the simulated close date, and `lost_reason` carries the ledger's win/loss reason. A closed deal sits on the last open stage it reached.
- **Names** mirror the ledger: organization name, person name and deal title, as in Salesforce and HubSpot. The "synthetic" signal lives in the `demo_world_notice` field, and person emails are rewritten to `<contact-id>@example.com`.
- The rest of the ledger detail (firmographics, buying role, competitors, AE loss reason, feedback, original created date) goes into `demo_world_*` custom fields, the same set HubSpot carries. Organization domain and person job title are custom fields too, because Pipedrive's built-in ones need contact sync.

## 1. Token and company domain

1. In the test company, open **Settings → Personal preferences → API** and copy your API token.
2. Note the company subdomain: `acme` for `acme.pipedrive.com`.
3. Add both to `.env`:

```bash
PIPEDRIVE_API_TOKEN=...
PIPEDRIVE_COMPANY_DOMAIN=acme
```

The token acts as your user, so that user needs permission to add custom fields (an admin, for the setup step).

## 2. Create the custom fields

```bash
npm run pipedrive:setup -- --dry-run   # list the fields, no credentials needed
npm run pipedrive:setup
```

Idempotent: fields that already exist (matched by name) are kept. The connector refuses to run until every field exists, and names the missing ones.

## 3. Turn it on

In `config/connectors.yaml`:

```yaml
pipedrive:
  enabled: true
  # pipeline: Demoverse   # optional; the first pipeline by order otherwise
  currency: USD
```

Then preflight and push one deal before the rest:

```bash
npm run apply -- --reconcile --dry-run              # counts only, no API calls
npm run apply -- --ingest --reconcile --opp=<id>    # one deal end to end
npm run apply -- --reconcile                        # the cohort
```

Pipedrive follows the same [cohort gate](../operations.md#the-cohort) and `--opp=` scoping as every destination. Each run lists the existing records once, matches them by `demo_world_id`, and updates instead of creating duplicates. Without both env vars it is skipped with "credentials absent".

## 4. Check it: `pipedrive:verify`

```bash
npm run pipedrive:verify                 # everything the cohort gate pushes
npm run pipedrive:verify -- --opp=<id>   # one deal, its organization and its persons
```

`pipedrive:verify` re-derives the records the connector writes for the same scope, lists what the company holds, and reports each record that is missing, shares its `demo_world_id` with another record, carries a different value (name, stage, status, amount, any `demo_world_*` field), or lacks its organization or person link. It only reads, and exits non-zero on any issue, so it is safe to script. Run it after your first push: a clean result confirms the field keys `pipedrive:setup` created are the ones the import writes.

## 5. Undo: `pipedrive:purge`

```bash
npm run pipedrive:purge               # dry-run: list + count what would go
npm run pipedrive:purge -- --confirm  # delete (Pipedrive keeps them restorable for 30 days)
```

Only records with a `demo_world_id` value are ever touched.

Back to [getting started](../getting-started.md) · other connectors: [Salesforce](salesforce.md) · [HubSpot](hubspot.md) · [Drive](google-drive.md) · [Slack](slack.md)
