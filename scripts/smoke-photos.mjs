// Offline MCP stdio smoke: starts dist/index.js, lists tools, calls both photo tools in DRY RUN only.
// No network: dry-run reads local fixtures and never opens a SingleOps connection.
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "so-smoke-"));
const fx = (n) => path.join(root, "test", "fixtures", `zz-test-${n}.png`);
const transport = new StdioClientTransport({
  command: "node",
  args: [path.join(root, "dist", "index.js")],
  env: { ...process.env, SINGLEOPS_ENABLE_WRITE: "true", SINGLEOPS_STATE_DIR: tmp, SINGLEOPS_AUDIT_DIR: tmp },
});
const c = new Client({ name: "smoke", version: "0" });
await c.connect(transport);
const names = (await c.listTools()).tools.map((t) => t.name);
const want = ["singleops_write_upload_proposal_photos", "singleops_write_upload_line_item_photos"];
let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? "PASS" : "FAIL"} ${msg}`); if (!ok) fail++; };
check(want.every((n) => names.includes(n)), `tools/list shows ${want.join(", ")} (of ${names.length} tools)`);
const run = async (name, args) => JSON.parse((await c.callTool({ name, arguments: args })).content[0].text);
const one = await run(want[0], { visit_id: 555, images: [{ path: fx(1) }] });
check(one.dry_run === true && one.requests.length === 3, "proposal dry-run, 1 image => 3 requests, nothing sent");
const three = await run(want[0], { visit_id: 555, images: [1, 2, 3].map((n) => ({ path: fx(n) })) });
check(three.dry_run === true && three.requests.length === 5, "proposal dry-run, 3 images => 5 requests");
const li = await run(want[1], { visit_id: 555, line_item_id: 170783849, images: [{ path: fx(2) }] });
check(li.dry_run === true && JSON.stringify(li.requests.at(-1)).includes("line_items_attributes][170783849][photo_blobs][]"), "line-item dry-run carries nested line_items_attributes");
console.log(JSON.stringify(li.requests.at(-1), null, 1));
await c.close();
console.log(fail ? "SMOKE: FAIL" : "SMOKE: PASS");
process.exit(fail ? 1 : 0);
