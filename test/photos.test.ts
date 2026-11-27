import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/audit.js", () => ({ audit: vi.fn(), shapeOf: (b: unknown) => (b && typeof b === "object" ? Object.keys(b) : typeof b) }));

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SessionAuth } from "../src/auth.js";
import { SingleOpsClient } from "../src/client.js";
import { encodeMultipart } from "../src/rails.js";
import { registerAll } from "../src/tools.js";
import {
  MAX_FILE_BYTES,
  findClientName,
  findLineItem,
  md5Base64,
  patchBody,
  photoCount,
  prepareImage,
  prepareImages,
  previewPhotoUpload,
  runPhotoUpload,
} from "../src/photos.js";
import type { Config } from "../src/config.js";
import type { ApiMap, Route } from "../src/map.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n: number) => path.join(here, "fixtures", `zz-test-${n}.png`);

// ---- mock SingleOps --------------------------------------------------------
interface Hit {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
let hits: Hit[] = [];
let visitJson: unknown;
let port = 0;
let server: http.Server;
let blobN = 0;
let jobClientId: unknown = 4242;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      hits.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      const json = (o: unknown, s = 200) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(o));
      if (req.method === "GET" && req.url === "/visits/555.json") return json(visitJson);
      if (req.method === "GET" && req.url === "/jobs/77.json") return json({ id: 77, client_id: jobClientId });
      if (req.method === "POST" && req.url === "/rails/active_storage/direct_uploads") {
        const n = ++blobN;
        const blob = JSON.parse(body.toString()).blob;
        return json({
          signed_id: `signed-${n}`,
          direct_upload: { url: `http://127.0.0.1:${port}/storage/${n}`, headers: { "Content-Type": blob.content_type, "Content-MD5": blob.checksum } },
        });
      }
      if (req.method === "PUT" && req.url!.startsWith("/storage/")) return res.writeHead(204).end();
      if (req.method === "PATCH" && req.url === "/visits/555") return res.writeHead(302, { location: "/visits/555" }).end();
      res.writeHead(404).end("nope");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  hits = [];
  blobN = 0;
  jobClientId = 4242;
  visitJson = { visit: { id: 555, client_name: "ZZ-TEST-MCP", photos: [] } };
});

const cfg = (over: Partial<Config> = {}): Config => ({
  enableWrite: true,
  enableDelete: false,
  maxWrites: 5,
  maxRps: 1000,
  baseUrl: `http://127.0.0.1:${port}`,
  ...over,
});
const patchVisit: Route = {
  id: "patch_visits_id",
  method: "PATCH",
  path: "/visits/{id}",
  pathParams: ["id"],
  queryParams: [],
  bodyKind: "multipart",
  body: null,
  response: null,
  statuses: [],
  seen: 1,
  verified: false,
  auth: "session",
  source: "form",
  remote: false,
};
const routes = [patchVisit];
function mkClient(c: Config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "so-photos-"));
  const f = path.join(dir, "session.json");
  fs.writeFileSync(f, JSON.stringify({ cookies: [], origins: [] }));
  return new SingleOpsClient(c, new SessionAuth({ scheme: "cookie", cookieNames: [], extraHeaders: {} }, c.baseUrl, f));
}
async function formOf(h: Hit): Promise<[string, string][]> {
  const fd = await new Response(h.body, { headers: { "content-type": String(h.headers["content-type"]) } }).formData();
  return [...fd.entries()].map(([k, v]) => [k, String(v)]);
}

// ---- image preparation ------------------------------------------------------
describe("prepareImage", () => {
  it("loads a PNG fixture: filename, type, size, base64 MD5", () => {
    const im = prepareImage({ path: fx(1) });
    expect(im.filename).toBe("zz-test-1.png");
    expect(im.contentType).toBe("image/png");
    expect(im.byteSize).toBe(fs.statSync(fx(1)).size);
    expect(im.checksum).toBe(md5Base64(fs.readFileSync(fx(1))));
    expect(Buffer.from(im.checksum, "base64")).toHaveLength(16);
  });
  it("accepts base64 input with a filename", () => {
    const im = prepareImage({ base64: fs.readFileSync(fx(2)).toString("base64"), filename: "x.png" });
    expect(im.contentType).toBe("image/png");
    expect(im.byteSize).toBe(fs.statSync(fx(2)).size);
  });
  it("refuses oversize files", () => {
    const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(MAX_FILE_BYTES)]);
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "so-big-")), "big.png");
    fs.writeFileSync(f, big);
    expect(() => prepareImage({ path: f })).toThrow(/10 MB|limit/);
  });
  it("refuses disallowed types and content that lies about its type", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "so-t-"));
    const exe = path.join(d, "a.exe");
    fs.writeFileSync(exe, "MZ");
    expect(() => prepareImage({ path: exe })).toThrow(/not allowed/);
    const fake = path.join(d, "fake.png");
    fs.writeFileSync(fake, "this is text");
    expect(() => prepareImage({ path: fake })).toThrow(/not a recognised|not image\/png/);
  });
  it("needs exactly one source, and caps the count at 20", () => {
    expect(() => prepareImage({})).toThrow(/exactly one/);
    expect(() => prepareImage({ path: fx(1), base64: "AA", filename: "a.png" })).toThrow(/exactly one/);
    expect(() => prepareImages(Array.from({ length: 21 }, () => ({ path: fx(1) })))).toThrow(/At most 20/);
    expect(() => prepareImages([])).toThrow(/at least one/);
  });
});

// ---- encoder -----------------------------------------------------------------
describe("encodeMultipart with signed ids", () => {
  it("emits photo_blobs[] arrays, nested line-item keys and plain text together", () => {
    const fd = encodeMultipart({ visit: { name: "P", ...patchBody({ kind: "proposal" }, ["a", "b"]).visit as object } });
    expect([...fd.entries()]).toEqual([
      ["visit[name]", "P"],
      ["visit[photo_blobs][]", "a"],
      ["visit[photo_blobs][]", "b"],
    ]);
    const li = encodeMultipart(patchBody({ kind: "line_item", lineItemId: "9" }, ["x", "y"]));
    expect([...li.entries()]).toEqual([
      ["visit[line_items_attributes][9][id]", "9"],
      ["visit[line_items_attributes][9][photo_blobs][]", "x"],
      ["visit[line_items_attributes][9][photo_blobs][]", "y"],
    ]);
  });
});

// ---- visit JSON readers ---------------------------------------------------------
describe("visit readers", () => {
  it("finds the client name in several shapes", () => {
    expect(findClientName({ visit: { client_name: "ZZ-TEST-MCP" } })).toBe("ZZ-TEST-MCP");
    expect(findClientName({ job: { client: { name: "Acme" } } })).toBe("Acme");
    expect(findClientName({ job: { client: { first_name: "A", last_name: "B" } } })).toBe("A B");
    expect(findClientName({ nothing: 1 })).toBeUndefined();
  });
  it("photoCount handles arrays, JSON strings like \"[]\", and unknown", () => {
    expect(photoCount([1, 2, 3])).toBe(3);
    expect(photoCount("[]")).toBe(0);
    expect(photoCount('["a","b"]')).toBe(2);
    expect(photoCount("garbage")).toBeUndefined();
    expect(photoCount(undefined)).toBeUndefined();
  });
  it("finds a line item by id", () => {
    expect(findLineItem({ visit: { line_items: [{ id: 7, photos: [] }] } }, "7")).toMatchObject({ id: 7 });
    expect(findLineItem({ visit: { line_items: [] } }, "7")).toBeUndefined();
  });
});

// ---- direct-upload helper against the mock ----------------------------------
describe("live flow against a local mock", () => {
  it("proposal: guard read, direct upload (checksum, headers), PUT bytes, PATCH carries signed ids", async () => {
    const c = cfg();
    const out = await runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }, { path: fx(2) }] }, routes, c);
    expect(out.ok).toBe(true);
    expect(hits.map((h) => `${h.method} ${h.url.replace(/\d+$/, "N")}`)).toEqual([
      "GET /visits/555.json",
      "POST /rails/active_storage/direct_uploads",
      "PUT /storage/N",
      "POST /rails/active_storage/direct_uploads",
      "PUT /storage/N",
      "PATCH /visits/N",
    ]);
    const reg = JSON.parse(hits[1].body.toString()).blob;
    expect(reg).toEqual({ filename: "zz-test-1.png", byte_size: fs.statSync(fx(1)).size, checksum: md5Base64(fs.readFileSync(fx(1))), content_type: "image/png" });
    const put = hits[2];
    expect(put.headers["content-md5"]).toBe(reg.checksum);
    expect(put.headers["content-type"]).toBe("image/png");
    expect(put.body.equals(fs.readFileSync(fx(1)))).toBe(true);
    expect(await formOf(hits[5])).toEqual([
      ["visit[photo_blobs][]", "signed-1"],
      ["visit[photo_blobs][]", "signed-2"],
    ]);
  });
  it("append: existing photos are never resent, only the new signed ids go out", async () => {
    visitJson = { visit: { client_name: "ZZ-TEST-MCP", photos: "[]", photo_paths: ["/a.png", "/b.png"] } };
    const c = cfg();
    const out = await runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(3) }, { path: fx(1) }] }, routes, c);
    expect(out.warnings).toEqual([]);
    expect((await formOf(hits.at(-1)!)).map(([, v]) => v)).toEqual(["signed-1", "signed-2"]);
  });
  it("there is no replace mode: a mode argument is ignored by the tool schema", async () => {
    const s = new McpServer({ name: "t", version: "0" });
    const c = cfg();
    registerAll(s, { generatedAt: null, host: "x", captures: [], auth: { scheme: "cookie", cookieNames: [], extraHeaders: {} }, routes }, routes, c, new SessionAuth({ scheme: "cookie", cookieNames: [], extraHeaders: {} }, c.baseUrl, path.join(os.tmpdir(), "none.json")), { writesUsed: 0 });
    const cl = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([s.connect(a), cl.connect(b)]);
    for (const t of (await cl.listTools()).tools.filter((x) => x.name.includes("upload_") && x.name.includes("photos"))) {
      expect(Object.keys((t.inputSchema as { properties: object }).properties)).not.toContain("mode");
      expect(t.description).toMatch(/never replaced/);
      expect(t.description).toMatch(/Removing photos is not supported/);
    }
  });
  it("line item: nested attributes on the same visit PATCH", async () => {
    visitJson = { visit: { client_name: "ZZ-TEST-MCP", line_items: [{ id: 170783849, photos: [] }] } };
    const c = cfg();
    await runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "line_item", lineItemId: "170783849" }, images: [{ path: fx(1) }] }, routes, c);
    expect(await formOf(hits.at(-1)!)).toEqual([
      ["visit[line_items_attributes][170783849][id]", "170783849"],
      ["visit[line_items_attributes][170783849][photo_blobs][]", "signed-1"],
    ]);
  });
  it("guard: a non-ZZ-TEST client is refused BEFORE any upload", async () => {
    visitJson = { visit: { client_name: "Real Customer LLC", photos: [] } };
    const c = cfg();
    await expect(runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, c)).rejects.toThrow(/Refused.*ZZ-TEST/);
    expect(hits.map((h) => h.method)).toEqual(["GET"]);
  });
  it("guard by client_id: live visit shape (no name), job_id -> job client_id in the env list passes", async () => {
    visitJson = { id: 555, job_id: 77, visit_stage_id: 6, photos: [], line_items: [{ id: 9, name: "x", photos: [] }] };
    const c = cfg({ photoTestClientIds: ["4242"] });
    const out = await runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, c);
    expect(out.guard).toBe("client_id");
    expect(hits.slice(0, 2).map((h) => `${h.method} ${h.url}`)).toEqual(["GET /visits/555.json", "GET /jobs/77.json"]);
    expect(hits.at(-1)!.method).toBe("PATCH");
  });
  it("guard by name reports guard:name and does not fetch the job", async () => {
    const c = cfg({ photoTestClientIds: ["4242"] });
    const out = await runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, c);
    expect(out.guard).toBe("name");
    expect(hits.some((h) => h.url.startsWith("/jobs/"))).toBe(false);
  });
  it("refuses when the job client_id is not listed, before any upload", async () => {
    visitJson = { id: 555, job_id: 77, photos: [] };
    jobClientId = 9999;
    const c = cfg({ photoTestClientIds: ["4242"] });
    await expect(runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, c)).rejects.toThrow(/not provably a test client/);
    expect(hits.map((h) => h.method)).toEqual(["GET", "GET"]);
  });
  it("refuses with an empty id list (default) without even reading the job", async () => {
    visitJson = { id: 555, job_id: 77, photos: [] };
    const c = cfg();
    await expect(runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, c)).rejects.toThrow(/Refused/);
    expect(hits).toHaveLength(1);
  });
  it("line item on the live shape (photos is a string): sends only the new id, warns the count is unknown", async () => {
    visitJson = { id: 555, job_id: 77, photos: "[]", line_items: [{ id: 9, name: "x", photos: "[]" }] };
    const c = cfg({ photoTestClientIds: ["4242"] });
    const out = await runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "line_item", lineItemId: "9" }, images: [{ path: fx(1) }] }, routes, c);
    expect(out.warnings.join(" ")).toMatch(/count is unknown/);
    expect((await formOf(hits.at(-1)!)).map(([, v]) => v)).toEqual(["9", "signed-1"]);
  });
  it("guard fails closed when the name is unreadable", async () => {
    visitJson = { visit: { id: 555 } };
    const c = cfg();
    await expect(runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, c)).rejects.toThrow(/unreadable/);
    expect(hits).toHaveLength(1);
  });
  it("guard off lets a real client through (append needs no existing-photo read)", async () => {
    visitJson = { visit: { client_name: "Real Customer LLC", photo_paths: [] } };
    const c = cfg({ photoTestOnly: false });
    const out = await runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, c);
    expect(out.guard).toBe("off");
  });
  it("refuses when photo_paths count + new would exceed 20, before any upload", async () => {
    visitJson = { visit: { client_name: "ZZ-TEST-MCP", photo_paths: Array.from({ length: 19 }, (_, i) => `/o${i}.png`) } };
    const c = cfg();
    await expect(runPhotoUpload(mkClient(c), { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }, { path: fx(2) }] }, routes, c)).rejects.toThrow(/20-photo/);
    expect(hits).toHaveLength(1);
  });
  it("a bad direct_uploads reply is an error, not a silent attach", async () => {
    const c = cfg();
    const client = mkClient(c);
    const orig = server.listeners("request")[0] as (...a: unknown[]) => void;
    server.removeAllListeners("request");
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.url === "/visits/555.json") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(visitJson));
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      req.resume();
    });
    try {
      await expect(runPhotoUpload(client, { visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, c)).rejects.toThrow(/unexpected shape/);
    } finally {
      server.removeAllListeners("request");
      server.on("request", orig);
    }
  });
});

// ---- tools over MCP (in-memory) ----------------------------------------------
describe("MCP tools, dry run", () => {
  const map: ApiMap = { generatedAt: null, host: "x", captures: [], auth: { scheme: "cookie", cookieNames: [], extraHeaders: {} }, routes };
  async function connect(c: Config, state = { writesUsed: 0 }) {
    const s = new McpServer({ name: "t", version: "0" });
    registerAll(s, map, routes, c, new SessionAuth(map.auth, c.baseUrl, path.join(os.tmpdir(), "none.json")), state);
    const cl = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([s.connect(a), cl.connect(b)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await cl.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content[0].text, isError: !!r.isError };
    };
    return { cl, call, state };
  }

  it("tools/list shows both new tools when writes are on, none when off", async () => {
    const on = await connect(cfg());
    const names = (await on.cl.listTools()).tools.map((t) => t.name);
    expect(names).toContain("singleops_write_upload_proposal_photos");
    expect(names).toContain("singleops_write_upload_line_item_photos");
    const off = await connect(cfg({ enableWrite: false }));
    expect((await off.cl.listTools()).tools.map((t) => t.name)).not.toContain("singleops_write_upload_proposal_photos");
  });
  it("dry run, 1 image: lists requests, sends nothing, spends no budget", async () => {
    const { call, state } = await connect(cfg());
    const r = await call("singleops_write_upload_proposal_photos", { visit_id: 555, images: [{ path: fx(1) }] });
    const j = JSON.parse(r.text);
    expect(j.dry_run).toBe(true);
    expect(j.file_count).toBe(1);
    expect(j.requests).toHaveLength(3); // read visit, 1 blob, attach
    expect(JSON.stringify(j.requests[2])).toContain("visit[photo_blobs][]");
    expect(hits).toHaveLength(0);
    expect(state.writesUsed).toBe(0);
  });
  it("dry run, 3 images: 1 read + 3 blobs + 1 attach", async () => {
    const { call } = await connect(cfg());
    const j = JSON.parse((await call("singleops_write_upload_proposal_photos", { visit_id: 555, images: [1, 2, 3].map((n) => ({ path: fx(n) })) })).text);
    expect(j.requests).toHaveLength(5);
    expect(j.requests.filter((q: { step: string }) => q.step.includes("register blob"))).toHaveLength(3);
    expect(hits).toHaveLength(0);
  });
  it("dry run, line item: nested attributes in the attach request", async () => {
    const { call } = await connect(cfg());
    const j = JSON.parse((await call("singleops_write_upload_line_item_photos", { visit_id: 555, line_item_id: 170783849, images: [{ path: fx(2) }] })).text);
    const attach = JSON.stringify(j.requests.at(-1));
    expect(attach).toContain("line_items_attributes][170783849][photo_blobs][]");
    expect(attach).toContain("zz-test-2.png");
    expect(hits).toHaveLength(0);
  });
  it("dry run refuses oversize and bad types with a clear error", async () => {
    const { call } = await connect(cfg());
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "so-o-")), "big.png");
    fs.writeFileSync(f, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(MAX_FILE_BYTES)]));
    const big = await call("singleops_write_upload_proposal_photos", { visit_id: 555, images: [{ path: f }] });
    expect(big.isError).toBe(true);
    expect(big.text).toMatch(/limit/);
  });
  it("live call through the tool: guard refuses a non-ZZ client and still spent one write", async () => {
    visitJson = { visit: { client_name: "Real Customer LLC" } };
    const c = cfg();
    const s = new McpServer({ name: "t", version: "0" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "so-s-"));
    const sf = path.join(dir, "session.json");
    fs.writeFileSync(sf, JSON.stringify({ cookies: [], origins: [] }));
    const state = { writesUsed: 0 };
    registerAll(s, { generatedAt: null, host: "x", captures: [], auth: { scheme: "cookie", cookieNames: [], extraHeaders: {} }, routes }, routes, c, new SessionAuth({ scheme: "cookie", cookieNames: [], extraHeaders: {} }, c.baseUrl, sf), state);
    const cl = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([s.connect(a), cl.connect(b)]);
    const r = (await cl.callTool({ name: "singleops_write_upload_proposal_photos", arguments: { visit_id: 555, images: [{ path: fx(1) }], dry_run: false } })) as { content: { text: string }[]; isError?: boolean };
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/ZZ-TEST/);
    expect(hits.map((h) => h.method)).toEqual(["GET"]);
    expect(state.writesUsed).toBe(1);
  });
  it("write budget is enforced", async () => {
    const { call } = await connect(cfg({ maxWrites: 1 }), { writesUsed: 1 });
    const r = await call("singleops_write_upload_proposal_photos", { visit_id: 555, images: [{ path: fx(1) }], dry_run: false });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/budget/i);
    expect(hits).toHaveLength(0);
  });
});

describe("preview", () => {
  it("never touches the network and names the guard", () => {
    const p = previewPhotoUpload({ visitId: 555, target: { kind: "proposal" }, images: [{ path: fx(1) }] }, routes, cfg());
    expect(JSON.stringify(p)).toContain("GUARD ON");
    expect(JSON.stringify(p)).toContain("SINGLEOPS_PHOTO_TEST_CLIENT_IDS");
    expect(hits).toHaveLength(0);
  });
});
