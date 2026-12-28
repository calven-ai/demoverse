/**
 * Pipedrive REST client for seeding a dedicated test company.
 *
 * Authentication uses a personal API token (`x-api-token` header), not OAuth:
 * the connector runs headless inside `apply -- --reconcile` and the weekly
 * workflow, so it needs plain HTTP with no browser grant. Records and field
 * definitions go through API v2 (`/api/v2/...`); v2 list endpoints paginate by
 * cursor (`additional_data.next_cursor`).
 *
 * Retries 429 (rate limit) and 5xx responses with backoff, honoring
 * `Retry-After` when present.
 */

import { env } from "../../util/env.js";

export type PipedriveEntity = "organization" | "person" | "deal";

const RECORD_PATH: Record<PipedriveEntity, string> = {
  organization: "organizations",
  person: "persons",
  deal: "deals",
};

const FIELD_PATH: Record<PipedriveEntity, string> = {
  organization: "organizationFields",
  person: "personFields",
  deal: "dealFields",
};

/** Pipedrive's maximum page size for v2 list endpoints. */
const PAGE_LIMIT = 500;

export type PipedriveFieldType = "varchar" | "text" | "date";

export interface PipedriveField {
  /** The generated key records use in `custom_fields`. */
  field_code: string;
  field_name: string;
  field_type: string;
}

export interface PipedriveRecord {
  id: number;
  name?: string;
  title?: string;
  status?: string;
  custom_fields?: Record<string, unknown>;
}

export interface PipedrivePipeline {
  id: number;
  name: string;
  order_nr: number;
  is_deleted?: boolean;
}

export interface PipedriveStage {
  id: number;
  name: string;
  order_nr: number;
  pipeline_id: number;
  is_deleted?: boolean;
}

interface Envelope<T> {
  success?: boolean;
  data?: T;
  error?: string;
  error_info?: string;
  additional_data?: { next_cursor?: string | null };
}

export class PipedriveHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PipedriveHttpError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Accept the company domain as `acme`, `acme.pipedrive.com`, or a full
 * `https://acme.pipedrive.com` URL, and return the API origin.
 */
export function pipedriveOrigin(companyDomain: string): string {
  const host = companyDomain
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  if (!host) throw new Error("PIPEDRIVE_COMPANY_DOMAIN is empty");
  return `https://${host.includes(".") ? host : `${host}.pipedrive.com`}`;
}

/** v2 returns `field_code`; tolerate the v1 shape (`key` / `name`) too. */
function normalizeField(raw: Record<string, unknown>): PipedriveField {
  return {
    field_code: String(raw.field_code ?? raw.key ?? ""),
    field_name: String(raw.field_name ?? raw.name ?? ""),
    field_type: String(raw.field_type ?? ""),
  };
}

export class PipedriveClient {
  constructor(
    private readonly apiToken: string,
    readonly origin: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly maxRetries = 5,
  ) {}

  static fromEnv(): PipedriveClient {
    return new PipedriveClient(
      env("PIPEDRIVE_API_TOKEN", true)!,
      pipedriveOrigin(env("PIPEDRIVE_COMPANY_DOMAIN", true)!),
    );
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<Envelope<T>> {
    let attempt = 0;
    for (;;) {
      const response = await this.fetchImpl(`${this.origin}${path}`, {
        method,
        headers: {
          "x-api-token": this.apiToken,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < this.maxRetries) {
        const retryAfter = response.headers.get("Retry-After");
        const delayMs = retryAfter ? Number(retryAfter) * 1000 : Math.min(2 ** attempt * 500, 8000);
        await sleep(Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 500);
        attempt++;
        continue;
      }

      const text = await response.text();
      let payload: Envelope<T> | undefined;
      try {
        payload = text ? (JSON.parse(text) as Envelope<T>) : {};
      } catch {
        payload = undefined;
      }
      if (!response.ok || payload?.success === false) {
        const detail = payload
          ? [payload.error, payload.error_info].filter(Boolean).join(": ")
          : text.slice(0, 500);
        throw new PipedriveHttpError(
          response.status,
          `Pipedrive ${method} ${path} failed (${response.status}): ${detail || response.statusText}`,
        );
      }
      return payload ?? {};
    }
  }

  /** Follow cursor pagination to the end of a v2 list endpoint. */
  async listAll<T>(path: string, params: Record<string, string> = {}): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (;;) {
      const query = new URLSearchParams({ ...params, limit: String(PAGE_LIMIT) });
      if (cursor) query.set("cursor", cursor);
      const page = await this.request<T[]>("GET", `${path}?${query.toString()}`);
      out.push(...(page.data ?? []));
      cursor = page.additional_data?.next_cursor ?? undefined;
      if (!cursor) return out;
    }
  }

  async fields(entity: PipedriveEntity): Promise<PipedriveField[]> {
    const raw = await this.listAll<Record<string, unknown>>(`/api/v2/${FIELD_PATH[entity]}`);
    return raw.map(normalizeField);
  }

  async createField(
    entity: PipedriveEntity,
    fieldName: string,
    fieldType: PipedriveFieldType,
  ): Promise<PipedriveField> {
    const response = await this.request<Record<string, unknown>>("POST", `/api/v2/${FIELD_PATH[entity]}`, {
      field_name: fieldName,
      field_type: fieldType,
    });
    return normalizeField(response.data ?? {});
  }

  async pipelines(): Promise<PipedrivePipeline[]> {
    return await this.listAll<PipedrivePipeline>("/api/v2/pipelines");
  }

  async stages(pipelineId: number): Promise<PipedriveStage[]> {
    return await this.listAll<PipedriveStage>("/api/v2/stages", { pipeline_id: String(pipelineId) });
  }

  /** Every record of a type. Deals are listed across all statuses (open, won and lost). */
  async records(entity: PipedriveEntity): Promise<PipedriveRecord[]> {
    const params: Record<string, string> = entity === "deal" ? { status: "open,won,lost" } : {};
    return await this.listAll<PipedriveRecord>(`/api/v2/${RECORD_PATH[entity]}`, params);
  }

  async create(entity: PipedriveEntity, body: Record<string, unknown>): Promise<PipedriveRecord> {
    const response = await this.request<PipedriveRecord>("POST", `/api/v2/${RECORD_PATH[entity]}`, body);
    if (!response.data?.id) throw new Error(`Pipedrive created a ${entity} without returning an id`);
    return response.data;
  }

  async update(entity: PipedriveEntity, id: number, body: Record<string, unknown>): Promise<PipedriveRecord> {
    const response = await this.request<PipedriveRecord>(
      "PATCH",
      `/api/v2/${RECORD_PATH[entity]}/${id}`,
      body,
    );
    return response.data ?? { id };
  }

  /** Soft delete: Pipedrive keeps the record restorable for 30 days. */
  async remove(entity: PipedriveEntity, id: number): Promise<void> {
    await this.request("DELETE", `/api/v2/${RECORD_PATH[entity]}/${id}`);
  }
}
