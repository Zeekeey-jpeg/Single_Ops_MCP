/**
 * Proposal / line-item photo upload.
 *
 * SingleOps photos are Rails ActiveStorage DIRECT UPLOADS, not multipart files:
 *   1. POST /rails/active_storage/direct_uploads  {blob:{filename, byte_size, checksum, content_type}}
 *      -> {signed_id, direct_upload:{url, headers}}
 *   2. PUT the raw bytes to direct_upload.url with direct_upload.headers
 *   3. PATCH /visits/{visit_id} with visit[photo_blobs][]=<signed_id>            (whole proposal)
 *      or visit[line_items_attributes][<line_item_id>][id|photo_blobs][]         (one line item)
 *
 * The target is the VISIT id (a proposal is a job's visit). Catalog items
 * (/items) are never touched. SingleOps APPENDS natively (live-proven 11/25): a PATCH
 * carrying only the new signed ids adds them. Existing ids are never resent (that would
 * duplicate). Photos are added, never replaced; removal is not supported.
 *
 * Guard: while photoTestOnly (default ON), the visit's client name must start with ZZ-TEST,
 * decided from a live GET before any byte is uploaded. Unreadable name = refuse.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import type { Route } from "./map.js";
import type { SingleOpsClient } from "./client.js";
import { previewRoute } from "./client.js";

export const MAX_PHOTOS = 20;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const TEST_CLIENT_PREFIX = "ZZ-TEST";

const TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".pdf": "application/pdf" };
const ALLOWED = new Set(Object.values(TYPES));

export const DIRECT_UPLOAD_ROUTE: Route = {
  id: "post_rails_active_storage_direct_uploads",
  method: "POST",
  path: "/rails/active_storage/direct_uploads",
  pathParams: [],
  queryParams: [],
  bodyKind: "json",
  body: null,
  response: null,
  statuses: [200],
  seen: 0,
  verified: false,
  auth: "session",
  summary: "ActiveStorage direct upload: register a blob and get its signed upload URL. Write-gated; only called by the photo tools.",
};

export const VISIT_JSON_ROUTE: Route = {
  id: "get_visits_id",
  method: "GET",
  path: "/visits/{id}.json",
  pathParams: ["id"],
  queryParams: [],
  bodyKind: null,
  body: null,
  response: null,
  statuses: [200],
  seen: 0,
  verified: false,
  auth: "session",
  readOnly: true,
};

export const JOB_JSON_ROUTE: Route = {
  id: "get_jobs_id",
  method: "GET",
  path: "/jobs/{id}.json",
  pathParams: ["id"],
  queryParams: [],
  bodyKind: null,
  body: null,
  response: null,
  statuses: [200],
  seen: 0,
  verified: false,
  auth: "session",
  readOnly: true,
};

export interface ImageSpec {
  path?: string;
  base64?: string;
  filename?: string;
  contentType?: string;
}

export interface PreparedImage {
  filename: string;
  contentType: string;
  bytes: Buffer;
  byteSize: number;
  checksum: string;
}

export const md5Base64 = (bytes: Uint8Array) => crypto.createHash("md5").update(bytes).digest("base64");

function sniff(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  return undefined;
}

/** Loads and validates one image: size cap, allowed type, and the bytes must really be that type. */
export function prepareImage(spec: ImageSpec): PreparedImage {
  if (!spec.path === !spec.base64) throw new Error("Each image needs exactly one of {path} or {base64, filename}.");
  let bytes: Buffer;
  let filename: string;
  if (spec.path) {
    const st = fs.statSync(spec.path); // throws a clear ENOENT
    if (!st.isFile()) throw new Error(`Not a file: ${spec.path}`);
    if (st.size > MAX_FILE_BYTES) throw new Error(`${path.basename(spec.path)} is ${st.size} bytes; the limit is ${MAX_FILE_BYTES} (10 MB).`);
    bytes = fs.readFileSync(spec.path);
    filename = spec.filename ?? path.basename(spec.path);
  } else {
    if (!spec.filename) throw new Error("base64 images need a filename.");
    if (Math.floor((spec.base64!.length * 3) / 4) > MAX_FILE_BYTES + 3) throw new Error(`${spec.filename} exceeds the 10 MB limit.`);
    bytes = Buffer.from(spec.base64!, "base64");
    filename = spec.filename;
  }
  if (bytes.length === 0) throw new Error(`${filename} is empty.`);
  if (bytes.length > MAX_FILE_BYTES) throw new Error(`${filename} is ${bytes.length} bytes; the limit is ${MAX_FILE_BYTES} (10 MB).`);
  filename = path.basename(filename);
  const declared = spec.contentType ?? TYPES[path.extname(filename).toLowerCase()];
  if (!declared || !ALLOWED.has(declared)) {
    throw new Error(`${filename}: type ${declared ?? "unknown"} not allowed. SingleOps accepts image/jpeg, image/png, image/gif, application/pdf.`);
  }
  const real = sniff(bytes);
  if (real !== declared) throw new Error(`${filename}: content is ${real ?? "not a recognised image/PDF"}, not ${declared}.`);
  return { filename, contentType: declared, bytes, byteSize: bytes.length, checksum: md5Base64(bytes) };
}

export function prepareImages(specs: ImageSpec[]): PreparedImage[] {
  if (!specs.length) throw new Error("Pass at least one image.");
  if (specs.length > MAX_PHOTOS) throw new Error(`At most ${MAX_PHOTOS} photos per upload (SingleOps gallery limit).`);
  return specs.map(prepareImage);
}

// ---- reading the visit ---------------------------------------------------

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/** Client name from a visit/job JSON, tolerant of shape. undefined = could not tell (guard fails closed). */
export function findClientName(data: unknown, depth = 0): string | undefined {
  if (depth > 5 || data === null || typeof data !== "object") return undefined;
  if (Array.isArray(data)) {
    for (const v of data) {
      const r = findClientName(v, depth + 1);
      if (r) return r;
    }
    return undefined;
  }
  const o = data as Json;
  for (const k of ["client_name", "clientName"]) if (typeof o[k] === "string" && o[k]) return o[k] as string;
  if (isObj(o.client)) {
    const c = o.client;
    for (const k of ["name", "display_name", "company_name", "full_name"]) if (typeof c[k] === "string" && c[k]) return c[k] as string;
    const person = [c.first_name, c.last_name].filter((x) => typeof x === "string" && x).join(" ");
    if (person) return person;
  }
  for (const v of Object.values(o)) {
    if (v && typeof v === "object") {
      const r = findClientName(v, depth + 1);
      if (r) return r;
    }
  }
  return undefined;
}

/** Photo count from a JSON field that may be an array, or a string such as "[]" holding JSON. undefined = unknown. */
export function photoCount(v: unknown): number | undefined {
  if (Array.isArray(v)) return v.length;
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p.length : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The proposal's own record: unwrap {visit: {...}} if present. */
export const visitRecord = (data: unknown): unknown => (isObj(data) && isObj(data.visit) ? data.visit : data);

export function findLineItem(data: unknown, lineItemId: string, depth = 0): Json | undefined {
  if (depth > 6 || data === null || typeof data !== "object") return undefined;
  if (Array.isArray(data)) {
    for (const v of data) {
      const r = findLineItem(v, lineItemId, depth + 1);
      if (r) return r;
    }
    return undefined;
  }
  const o = data as Json;
  for (const [k, v] of Object.entries(o)) {
    if (/line_items?$/i.test(k) && Array.isArray(v)) {
      const hit = v.find((x) => isObj(x) && String(x.id) === lineItemId);
      if (hit) return hit as Json;
    }
    if (v && typeof v === "object") {
      const r = findLineItem(v, lineItemId, depth + 1);
      if (r) return r;
    }
  }
  return undefined;
}

// ---- the plan -------------------------------------------------------------

export type PhotoTarget = { kind: "proposal" } | { kind: "line_item"; lineItemId: string };

export interface PhotoInput {
  visitId: string | number;
  target: PhotoTarget;
  images: ImageSpec[];
}

/** The PATCH body for a set of signed ids (placeholders in a dry run). */
export function patchBody(target: PhotoTarget, signedIds: string[]): Json {
  if (target.kind === "proposal") return { visit: { photo_blobs: signedIds } };
  return { visit: { line_items_attributes: { [target.lineItemId]: { id: target.lineItemId, photo_blobs: signedIds } } } };
}

export function patchRoute(routes: Route[], cfg: Config): Route {
  const r = routes.find((x) => x.id === "patch_visits_id");
  if (!r) throw new Error("patch_visits_id is not in the route map; re-run `npm run map`.");
  if (r.policy === "deny") throw new Error("PATCH /visits/{id} is denied by policy.");
  if (!cfg.enableWrite) throw new Error("Writes are disabled (SINGLEOPS_ENABLE_WRITE is not true).");
  return r;
}

/** Dry run: every request the live call would make. Reads local files only; no network. */
export function previewPhotoUpload(input: PhotoInput, routes: Route[], cfg: Config) {
  const imgs = prepareImages(input.images);
  const patch = patchRoute(routes, cfg);
  const testOnly = cfg.photoTestOnly !== false;
  const placeholders = imgs.map((im) => `<signed_id of ${im.filename}>`);
  const requests: unknown[] = [
    {
      step: "1. read visit (guard + photo count)",
      ...previewRoute(VISIT_JSON_ROUTE, { pathParams: { id: input.visitId } }, cfg.baseUrl),
      note: testOnly
        ? `GUARD ON: passes only if the client name starts with ${TEST_CLIENT_PREFIX}, OR the visit's job (GET /jobs/{job_id}.json) has a client_id listed in SINGLEOPS_PHOTO_TEST_CLIENT_IDS (${(cfg.photoTestClientIds ?? []).length} configured). Otherwise refuses before uploading.`
        : "Guard off (SINGLEOPS_PHOTO_TEST_ONLY=false).",
    },
    ...imgs.map((im, i) => ({
      step: `2.${i + 1} register blob`,
      ...previewRoute(DIRECT_UPLOAD_ROUTE, { body: { blob: { filename: im.filename, byte_size: im.byteSize, content_type: im.contentType, checksum: im.checksum } } }, cfg.baseUrl),
      then: "PUT the raw bytes to the returned direct_upload.url with the returned headers",
    })),
    {
      step: "3. attach",
      ...previewRoute(patch, { pathParams: { id: input.visitId }, body: patchBody(input.target, placeholders) }, cfg.baseUrl),
      note: "SingleOps appends: only the new signed ids are sent; existing photos are untouched. Removing photos is not supported.",
    },
  ];
  return {
    dry_run: true,
    note: "Nothing was sent. Re-call with dry_run:false to send. A live call counts as ONE write against the budget.",
    target: input.target,
    visit_id: input.visitId,
    file_count: imgs.length,
    requests,
  };
}

// ---- the live run ---------------------------------------------------------

export interface DirectUploadResponse {
  signed_id: string;
  direct_upload: { url: string; headers?: Record<string, string> };
}

export async function directUpload(client: SingleOpsClient, im: PreparedImage): Promise<string> {
  const res = await client.callRoute(DIRECT_UPLOAD_ROUTE, {
    body: { blob: { filename: im.filename, byte_size: im.byteSize, checksum: im.checksum, content_type: im.contentType } },
  });
  const d = res.data as Partial<DirectUploadResponse> | null;
  if (!d || typeof d.signed_id !== "string" || !d.direct_upload || typeof d.direct_upload.url !== "string") {
    throw new Error(`direct_uploads returned an unexpected shape for ${im.filename} (need signed_id + direct_upload.url).`);
  }
  await client.putBlob(d.direct_upload.url, d.direct_upload.headers ?? {}, im.bytes);
  return d.signed_id;
}

export async function runPhotoUpload(client: SingleOpsClient, input: PhotoInput, routes: Route[], cfg: Config) {
  const imgs = prepareImages(input.images);
  const patch = patchRoute(routes, cfg);
  const testOnly = cfg.photoTestOnly !== false;

  // 1. Read the visit: guard first, nothing uploaded until it passes.
  const visit = (await client.callRoute(VISIT_JSON_ROUTE, { pathParams: { id: input.visitId } })).data;
  const clientName = findClientName(visit);
  let guard: "name" | "client_id" | "off" = "off";
  let clientId: string | undefined;
  if (testOnly) {
    if (clientName && clientName.toUpperCase().startsWith(TEST_CLIENT_PREFIX)) {
      guard = "name";
    } else {
      const rec = visitRecord(visit);
      const jobId = isObj(rec) && rec.job_id != null ? String(rec.job_id) : undefined;
      const allowed = cfg.photoTestClientIds ?? [];
      if (jobId && allowed.length) {
        const job = (await client.callRoute(JOB_JSON_ROUTE, { pathParams: { id: jobId } })).data;
        const jrec = isObj(job) && isObj(job.job) ? job.job : job;
        clientId = isObj(jrec) && jrec.client_id != null ? String(jrec.client_id) : undefined;
        if (clientId && allowed.includes(clientId)) guard = "client_id";
      }
    }
    if (guard === "off") {
      throw new Error(
        `Refused: visit ${input.visitId} is not provably a test client (name ${clientName ? `"${clientName}"` : "unreadable"}, not ${TEST_CLIENT_PREFIX}*; job client_id ${clientId ?? "not checked/unreadable"} not in SINGLEOPS_PHOTO_TEST_CLIENT_IDS) and SINGLEOPS_PHOTO_TEST_ONLY is on. Nothing was uploaded.`,
      );
    }
  }

  const warnings: string[] = [];
  if (input.target.kind === "proposal") {
    const rec = visitRecord(visit);
    const count = isObj(rec) ? photoCount(rec.photo_paths) : undefined;
    if (count === undefined) warnings.push("Could not read photo_paths from the visit JSON; the 20-photo limit was not pre-checked.");
    else if (count + imgs.length > MAX_PHOTOS) {
      throw new Error(`Refused: ${count} existing + ${imgs.length} new exceeds the ${MAX_PHOTOS}-photo gallery limit. Nothing was uploaded.`);
    }
  } else {
    const li = findLineItem(visit, input.target.lineItemId);
    if (!li) warnings.push(`Line item ${input.target.lineItemId} not found in the visit JSON; sent anyway (test client only).`);
    warnings.push("Line-item photo count is unknown; the 20-photo limit was not pre-checked.");
  }

  // 2. Direct-upload each file.
  const fresh: string[] = [];
  for (const im of imgs) fresh.push(await directUpload(client, im));

  // 3. Attach.
  const res = await client.callRoute(patch, { pathParams: { id: input.visitId }, body: patchBody(input.target, fresh) });
  return {
    ok: true,
    visit_id: input.visitId,
    target: input.target,
    client: clientName,
    guard,
    uploaded: imgs.map((i) => ({ filename: i.filename, bytes: i.byteSize })),
    result: res.data,
    warnings,
    next: "GET the visit again and confirm the photo count and filenames.",
  };
}
