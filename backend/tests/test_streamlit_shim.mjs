import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";

// Build a real, valid, non-corrupt ZIP buffer using Node's zlib (supports > 5 MiB incompressible payloads!)
function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const crc = zlib.crc32(raw) >>> 0;
    // Store uncompressed (method 0) so incompressible random bytes stay exact size > 5 MiB
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(raw.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, raw);
    centralParts.push(central);
    offset += local.length + raw.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function createHarness() {
  const storageObjects = new Map(); // "bucket/path" -> Uint8Array
  let failNextStorageUpload = false;
  let failNextTaskFileInsert = false;

  const authTokens = new Map(); // token -> { id, email }
  const users = [
    { id: 1, auth_user_id: "auth-admin", name: "Admin", email: "admin@test.local", role: "admin", is_active: true, lead_id: null },
    { id: 2, auth_user_id: "auth-dlead", name: "Data Lead", email: "dlead@test.local", role: "data_team_lead", is_active: true, lead_id: null },
    { id: 3, auth_user_id: "auth-dmem", name: "Data Member", email: "dmem@test.local", role: "data_team", is_active: true, lead_id: 2 },
    { id: 4, auth_user_id: "auth-qlead", name: "QA Lead", email: "qlead@test.local", role: "qa_team_lead", is_active: true, lead_id: null },
    { id: 5, auth_user_id: "auth-qmem", name: "QA Member", email: "qmem@test.local", role: "team_lead_qa", is_active: true, lead_id: 4 },
    { id: 6, auth_user_id: "auth-blead", name: "DB Lead", email: "blead@test.local", role: "db_team_lead", is_active: true, lead_id: null },
    { id: 7, auth_user_id: "auth-bmem", name: "DB Member", email: "bmem@test.local", role: "db_team", is_active: true, lead_id: 6 },
    { id: 8, auth_user_id: "auth-other", name: "Other Data", email: "other@test.local", role: "data_team", is_active: true, lead_id: 2 },
  ];
  const cities = [
    { city_id: "101", city_name: "Dallas", county: "Dallas", state: "TX", overlay_status: "No/NA" },
    { city_id: "102", city_name: "Austin", county: "Travis", state: "TX", overlay_status: "No/NA" },
  ];
  const tables = {
    users,
    cities,
    update_tasks: [],
    task_files: [],
    task_events: [],
    task_errors: [],
    qa_reviews: [],
    monthly_imports: [],
    exception_logs: [],
    task_dismissals: [],
    sheet_sync_logs: [],
    app_settings: [],
  };
  let seq = 1;

  function applyFilters(rows, searchParams) {
    let out = [...rows];
    for (const [k, v] of searchParams.entries()) {
      if (["select", "order", "limit"].includes(k)) continue;
      if (v.startsWith("eq.")) {
        const val = v.slice(3);
        out = out.filter((r) => String(r[k]) === val);
      } else if (v.startsWith("neq.")) {
        const val = v.slice(4);
        out = out.filter((r) => String(r[k]) !== val);
      } else if (v.startsWith("in.(") && v.endsWith(")")) {
        const vals = v.slice(4, -1).split(",").map((x) => x.replace(/^"|"$/g, ""));
        out = out.filter((r) => vals.includes(String(r[k])));
      } else if (v.startsWith("ilike.")) {
        const needle = v.slice(6).replace(/\*/g, "").toLowerCase();
        out = out.filter((r) => String(r[k] ?? "").toLowerCase().includes(needle));
      } else if (v.startsWith("or.(") || k === "or") {
        // Basic support for city_id/city_name search or lead filters
        continue;
      }
    }
    const orderParam = searchParams.get("order");
    if (orderParam) {
      const [col, dir] = orderParam.split(".");
      const mult = dir === "desc" ? -1 : 1;
      out.sort((a, b) => {
        if (a[col] === b[col]) return 0;
        return a[col] > b[col] ? mult : -mult;
      });
    }
    const limitParam = searchParams.get("limit");
    if (limitParam) out = out.slice(0, Number(limitParam));
    return out;
  }

  function makeResponse(status, body, headers = {}) {
    const isBytes = body instanceof Uint8Array || Buffer.isBuffer(body);
    const buf = isBytes ? Buffer.from(body) : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      headers: {
        get: (h) => headers[h.toLowerCase()] ?? headers[h] ?? (isBytes ? "application/zip" : "application/json"),
      },
      json: async () => (isBytes ? JSON.parse(buf.toString("utf8")) : JSON.parse(buf.toString("utf8") || "null")),
      text: async () => buf.toString("utf8"),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      blob: async () => new Blob([buf], { type: isBytes ? "application/zip" : "application/json" }),
    };
  }

  async function mockFetch(rawUrl, opts = {}) {
    const url = new URL(String(rawUrl));
    const method = (opts.method || "GET").toUpperCase();
    const authHeader = opts.headers?.Authorization || opts.headers?.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";

    // Auth endpoints
    if (url.pathname === "/auth/v1/token") {
      const body = JSON.parse(opts.body || "{}");
      const u = users.find((x) => x.email === body.email);
      if (!u || body.password !== "ValidTestPass#2026") {
        return makeResponse(400, { error_description: "Invalid login credentials" });
      }
      const token = `jwt_${u.auth_user_id}_${crypto.randomUUID()}`;
      authTokens.set(token, { id: u.auth_user_id, email: u.email });
      return makeResponse(200, { access_token: token, user: { id: u.auth_user_id, email: u.email } });
    }
    if (url.pathname === "/auth/v1/user") {
      const au = authTokens.get(bearer);
      if (!au) return makeResponse(401, { msg: "Invalid JWT" });
      return makeResponse(200, au);
    }
    if (url.pathname === "/auth/v1/logout") {
      authTokens.delete(bearer);
      return makeResponse(204, "");
    }

    // Storage endpoints
    if (url.pathname.startsWith("/storage/v1/object/")) {
      let rest = url.pathname.slice("/storage/v1/object/".length);
      if (rest.startsWith("authenticated/")) rest = rest.slice("authenticated/".length);
      const slashIdx = rest.indexOf("/");
      const bucket = rest.slice(0, slashIdx);
      const objPath = decodeURIComponent(rest.slice(slashIdx + 1));
      const key = `${bucket}/${objPath}`;

      if (method === "POST") {
        if (failNextStorageUpload) {
          failNextStorageUpload = false;
          return makeResponse(500, { error: "Simulated storage upload failure" });
        }
        const bytes = opts.body instanceof ArrayBuffer
          ? new Uint8Array(opts.body)
          : opts.body instanceof Uint8Array
            ? new Uint8Array(opts.body)
            : typeof opts.body?.arrayBuffer === "function"
              ? new Uint8Array(await opts.body.arrayBuffer())
              : Buffer.from(opts.body || "");
        storageObjects.set(key, Buffer.from(bytes));
        return makeResponse(200, { Key: key });
      }
      if (method === "GET") {
        if (!storageObjects.has(key)) return makeResponse(404, { error: "Object not found" });
        return makeResponse(200, storageObjects.get(key), { "content-type": "application/zip" });
      }
      if (method === "DELETE") {
        storageObjects.delete(key);
        return makeResponse(200, { deleted: true });
      }
    }

    // PostgREST endpoints
    if (url.pathname.startsWith("/rest/v1/")) {
      const table = url.pathname.slice("/rest/v1/".length);
      if (!tables[table]) return makeResponse(404, { message: `Unknown table ${table}` });
      if (method === "GET") {
        const filtered = applyFilters(tables[table], url.searchParams);
        return makeResponse(200, filtered);
      }
      if (method === "POST") {
        if (table === "task_files" && failNextTaskFileInsert) {
          failNextTaskFileInsert = false;
          return makeResponse(500, { message: "Simulated DB insert failure" });
        }
        const payload = JSON.parse(opts.body || "{}");
        const arr = Array.isArray(payload) ? payload : [payload];
        const inserted = arr.map((item) => {
          const row = { ...item };
          if (row.id === undefined && table !== "cities") row.id = seq++;
          if (!row.created_at) row.created_at = new Date().toISOString();
          if (!row.updated_at) row.updated_at = new Date().toISOString();
          if (table === "update_tasks" && row.db_updated === undefined) row.db_updated = false;
          tables[table].push(row);
          return row;
        });
        return makeResponse(201, Array.isArray(payload) ? inserted : inserted);
      }
      if (method === "PATCH") {
        const patch = JSON.parse(opts.body || "{}");
        const matched = applyFilters(tables[table], url.searchParams);
        for (const r of matched) Object.assign(r, patch, { updated_at: new Date().toISOString() });
        return makeResponse(200, matched);
      }
      if (method === "DELETE") {
        const matched = applyFilters(tables[table], url.searchParams);
        const set = new Set(matched);
        tables[table] = tables[table].filter((r) => !set.has(r));
        return makeResponse(200, matched);
      }
    }

    return makeResponse(404, { detail: `Unhandled mock URL: ${url.pathname}` });
  }

  const memStore = new Map();
  const makeStorage = () => ({
    getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
    setItem: (k, v) => memStore.set(k, String(v)),
    removeItem: (k) => memStore.delete(k),
  });

  const sandbox = {
    window: null,
    globalThis: null,
    console,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Blob,
    File,
    FormData,
    URL,
    URLSearchParams,
    Headers,
    Response,
    DataView,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    RegExp,
    Error,
    Number,
    String,
    Boolean,
    Promise,
    parseInt,
    parseFloat,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    localStorage: makeStorage(),
    sessionStorage: makeStorage(),
    fetch: mockFetch,
    __SB_CFG__: {
      url: "https://mock.supabase.co",
      anonKey: "sb_publishable_mock_key",
      bucket: "zoning-task-files",
      maxUploadMb: 10, // Keep small in test so oversize test is fast
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const shimPath = path.resolve(process.cwd(), "streamlit_shim.js");
  const code = fs.readFileSync(shimPath, "utf8");
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "streamlit_shim.js" });

  return {
    sandbox,
    storageObjects,
    tables,
    setFailNextStorageUpload: (v) => { failNextStorageUpload = v; },
    setFailNextTaskFileInsert: (v) => { failNextTaskFileInsert = v; },
  };
}

async function api(h, url, { method = "GET", token = "", json = null, form = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let body;
  if (json !== null) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else if (form !== null) {
    body = form;
  }
  return h.sandbox.fetch(url, { method, headers, body });
}

async function loginAs(h, email) {
  const res = await api(h, "/api/auth/login", {
    method: "POST",
    json: { email, password: "ValidTestPass#2026" },
  });
  const text = await res.text();
  assert.equal(res.status, 200, `Login failed for ${email}: ${text}`);
  return JSON.parse(text).access_token;
}

async function run() {
  const h = createHarness();

  // 1. Forged token sb_user_1 MUST be rejected with 401
  const forged = await api(h, "/api/tasks", { token: "sb_user_1" });
  assert.equal(forged.status, 401, "Forged sb_user_1 token must be denied");
  console.log("PASS forged sb_user_1 -> 401");

  // 2. Unknown route MUST return 404 (not fake ok:true)
  const adminTok = await loginAs(h, "admin@test.local");
  const unknown = await api(h, "/api/does-not-exist", { token: adminTok });
  assert.equal(unknown.status, 404);
  console.log("PASS unknown route -> 404");

  // 3. Google Sheets sync/save returns 501 (not fake success)
  const syncRes = await api(h, "/api/dashboard/sheets/sync-now", { method: "POST", token: adminTok });
  assert.equal(syncRes.status, 501);
  console.log("PASS Google Sheets sync-now -> 501");

  // 4. cities?no_active_task=true works (Austin has no task yet)
  const dleadTok = await loginAs(h, "dlead@test.local");
  const dmemTok = await loginAs(h, "dmem@test.local");
  const qleadTok = await loginAs(h, "qlead@test.local");
  const qmemTok = await loginAs(h, "qmem@test.local");
  const bleadTok = await loginAs(h, "blead@test.local");
  const bmemTok = await loginAs(h, "bmem@test.local");
  const otherTok = await loginAs(h, "other@test.local");

  // 5. Monthly CSV import creates task for Dallas (101); duplicate row skipped
  const csvText = "City ID,City Name,State\n101,Dallas,TX\n101,Dallas,TX\n";
  const csvForm = new FormData();
  csvForm.append("reporting_month", "2026-12");
  csvForm.append("file", new File([csvText], "dec.csv", { type: "text/csv" }));
  const impRes = await api(h, "/api/imports/monthly-csv", { method: "POST", token: adminTok, form: csvForm });
  assert.equal(impRes.status, 200);
  const impJson = await impRes.json();
  assert.equal(impJson.tasks_created, 1);
  assert.equal(impJson.skipped_duplicates, 1);
  const taskId = h.tables.update_tasks[0].id;
  console.log(`PASS monthly CSV import created task #${taskId}, skipped 1 duplicate`);

  // Check cities?no_active_task=true returns only Austin (102)
  const noTaskRes = await api(h, "/api/cities?no_active_task=true", { token: adminTok });
  const noTaskCities = await noTaskRes.json();
  assert.deepEqual(noTaskCities.map((c) => c.city_id), ["102"]);
  console.log("PASS cities?no_active_task=true returns only Austin");

  // 6. Original SHP ZIP upload (real > 0 bytes) & Data Member download hash match
  const origZip = makeZip([
    { name: "tx_dallas/zoning.shp", data: crypto.randomBytes(64 * 1024) },
    { name: "tx_dallas/zoning.shx", data: crypto.randomBytes(1024) },
    { name: "tx_dallas/zoning.dbf", data: crypto.randomBytes(1024) },
    { name: "tx_dallas/zoning.prj", data: Buffer.from('GEOGCS["WGS 84"]') },
  ]);
  const origHash = sha256Hex(origZip);
  const shpForm = new FormData();
  shpForm.append("file", new File([origZip], "Shapefiles.zip", { type: "application/zip" }));
  const shpRes = await api(h, "/api/imports/shp-package", { method: "POST", token: adminTok, form: shpForm });
  const shpText = await shpRes.text();
  assert.equal(shpRes.status, 200, shpText);
  const shpJson = JSON.parse(shpText);
  assert.equal(shpJson.matched.length, 1);
  const origFileRec = h.tables.task_files.find((f) => f.task_id === taskId && f.stage_type === "original_shp" && f.is_latest);
  assert.ok(origFileRec, "original_shp record must exist");
  assert.equal(origFileRec.storage_bucket, "zoning-task-files");
  assert.ok(!origFileRec.storage_path.startsWith("data:"), "Must not store base64 in storage_path");
  assert.equal(origFileRec.file_size_bytes > 0, true);

  // Assign Admin -> Data Lead -> Data Member
  assert.equal((await api(h, `/api/tasks/${taskId}/assign-data-lead`, { method: "POST", token: adminTok, json: { lead_id: 2 } })).status, 200);
  assert.equal((await api(h, `/api/tasks/${taskId}/assign-data`, { method: "POST", token: dleadTok, json: { data_assignee_id: 3 } })).status, 200);

  // Authorized Data Member downloads original SHP
  const origDl = await api(h, `/api/tasks/${taskId}/files/${origFileRec.id}/download`, { token: dmemTok });
  assert.equal(origDl.status, 200);
  const origDlBytes = Buffer.from(await origDl.arrayBuffer());
  const origDlHash = sha256Hex(origDlBytes);
  assert.equal(origDlHash, origFileRec.sha256_hash, "Downloaded original SHP must match stored SHA-256");
  assert.equal(origDlBytes.includes("Task_1_README"), false, "Must never be dummy README");
  console.log(`PASS original_shp upload/download hash=${origDlHash} (input parent sha256=${origHash})`);

  // Unauthorized Data Member download -> 403
  const unauthDl = await api(h, `/api/tasks/${taskId}/files/${origFileRec.id}/download`, { token: otherTok });
  assert.equal(unauthDl.status, 403);
  console.log("PASS unauthorized user download -> 403");

  // 7. Data submission < 5 MiB (2 MiB) -> QA downloads exact bytes
  const smallSubZip = makeZip([{ name: "tx_dallas/updated.shp", data: crypto.randomBytes(2 * 1024 * 1024) }]);
  const smallSubHash = sha256Hex(smallSubZip);
  const sub1Form = new FormData();
  sub1Form.append("file", new File([smallSubZip], "dallas_small.zip", { type: "application/zip" }));
  const sub1Res = await api(h, `/api/tasks/${taskId}/submit-updated`, { method: "POST", token: dmemTok, form: sub1Form });
  const sub1Text = await sub1Res.text();
  assert.equal(sub1Res.status, 200, sub1Text);
  const sub1File = JSON.parse(sub1Text).file;
  assert.equal(sub1File.sha256_hash, smallSubHash);
  console.log(`PASS data_team_submission <5 MiB hash=${smallSubHash}`);

  // 8. Data submission > 5 MiB (6 MiB) -> QA downloads exact bytes (creates v2, marks v1 not latest)
  const bigSubZip = makeZip([{ name: "tx_dallas/updated_big.shp", data: crypto.randomBytes(6 * 1024 * 1024) }]);
  const bigSubHash = sha256Hex(bigSubZip);
  const sub2Form = new FormData();
  sub2Form.append("file", new File([bigSubZip], "dallas_6mb.zip", { type: "application/zip" }));
  const sub2Res = await api(h, `/api/tasks/${taskId}/submit-updated`, { method: "POST", token: dmemTok, form: sub2Form });
  const sub2Text = await sub2Res.text();
  assert.equal(sub2Res.status, 200, sub2Text);
  const sub2File = JSON.parse(sub2Text).file;
  assert.equal(sub2File.version_no, 2);
  assert.equal(sub2File.sha256_hash, bigSubHash);

  const subVersions = h.tables.task_files.filter((f) => f.task_id === taskId && f.stage_type === "data_team_submission");
  assert.equal(subVersions.filter((f) => f.is_latest).length, 1, "Only one latest file per stage");

  // Data Lead -> Admin -> QA Lead -> QA Member
  assert.equal((await api(h, `/api/tasks/${taskId}/data-lead-send-admin`, { method: "POST", token: dleadTok })).status, 200);
  assert.equal((await api(h, `/api/tasks/${taskId}/assign-qa-lead`, { method: "POST", token: adminTok, json: { lead_id: 4 } })).status, 200);
  assert.equal((await api(h, `/api/tasks/${taskId}/assign-qa`, { method: "POST", token: qleadTok, json: { qa_assignee_id: 5 } })).status, 200);

  const qaDl = await api(h, `/api/tasks/${taskId}/files/${sub2File.id}/download`, { token: qmemTok });
  assert.equal(qaDl.status, 200);
  const qaDlHash = sha256Hex(Buffer.from(await qaDl.arrayBuffer()));
  assert.equal(qaDlHash, bigSubHash);
  console.log(`PASS data_team_submission >5 MiB (6 MiB) QA download hash=${qaDlHash}`);

  // 9. Oversize file rejection (> 10 MiB test limit)
  const overZip = makeZip([{ name: "tx_dallas/huge.shp", data: Buffer.alloc(11 * 1024 * 1024, 0x41) }]);
  const overForm = new FormData();
  overForm.append("file", new File([overZip], "too_big.zip", { type: "application/zip" }));
  const beforeCount = h.tables.task_files.length;
  const overRes = await api(h, `/api/tasks/${taskId}/qa-approve`, { method: "POST", token: qmemTok, form: overForm });
  assert.equal(overRes.status >= 400, true, "Oversize upload must be rejected with 4xx/5xx");
  const overErr = await overRes.text();
  assert.match(overErr, /exceeds maximum upload limit/i);
  assert.equal(h.tables.task_files.length, beforeCount, "No fake DB record on oversize upload");
  console.log(`PASS oversize upload rejected (${overRes.status}), no DB row created`);

  // 10. Simulated Storage upload failure -> workflow does NOT advance
  const qaZip = makeZip([{ name: "tx_dallas/qa_approved_6mb.shp", data: crypto.randomBytes(6 * 1024 * 1024) }]);
  const qaHash = sha256Hex(qaZip);
  const qaFailForm = new FormData();
  qaFailForm.append("file", new File([qaZip], "qa_fail.zip", { type: "application/zip" }));
  h.setFailNextStorageUpload(true);
  const qaFailRes = await api(h, `/api/tasks/${taskId}/qa-approve`, { method: "POST", token: qmemTok, form: qaFailForm });
  assert.equal(qaFailRes.status >= 400, true);
  assert.equal(h.tables.update_tasks[0].qa_completed_at, undefined);
  console.log("PASS simulated storage upload failure blocked workflow");

  // 11. Simulated DB insert failure -> uploaded storage object is rolled back/deleted
  const objCountBefore = h.storageObjects.size;
  const qaDbFailForm = new FormData();
  qaDbFailForm.append("file", new File([qaZip], "qa_dbfail.zip", { type: "application/zip" }));
  h.setFailNextTaskFileInsert(true);
  const qaDbFailRes = await api(h, `/api/tasks/${taskId}/qa-approve`, { method: "POST", token: qmemTok, form: qaDbFailForm });
  assert.equal(qaDbFailRes.status >= 400, true);
  assert.equal(h.storageObjects.size, objCountBefore, "Orphan storage object must be deleted on DB insert failure");
  console.log("PASS simulated DB insert failure rolled back storage object");

  // 12. Real QA Approved ZIP > 5 MiB (6 MiB) -> DB & Admin download exact bytes
  const qaOkForm = new FormData();
  qaOkForm.append("file", new File([qaZip], "qa_approved_6mb.zip", { type: "application/zip" }));
  const qaOkRes = await api(h, `/api/tasks/${taskId}/qa-approve`, { method: "POST", token: qmemTok, form: qaOkForm });
  const qaOkText = await qaOkRes.text();
  assert.equal(qaOkRes.status, 200, qaOkText);
  const qaFile = JSON.parse(qaOkText).file;
  assert.equal(qaFile.sha256_hash, qaHash);

  assert.equal((await api(h, `/api/tasks/${taskId}/qa-lead-send-admin`, { method: "POST", token: qleadTok })).status, 200);
  assert.equal((await api(h, `/api/tasks/${taskId}/assign-db-lead`, { method: "POST", token: adminTok, json: { lead_id: 6 } })).status, 200);
  assert.equal((await api(h, `/api/tasks/${taskId}/assign-db`, { method: "POST", token: bleadTok, json: { db_assignee_id: 7 } })).status, 200);

  const dbDl = await api(h, `/api/tasks/${taskId}/files/${qaFile.id}/download`, { token: bmemTok });
  assert.equal(dbDl.status, 200);
  const dbDlHash = sha256Hex(Buffer.from(await dbDl.arrayBuffer()));
  assert.equal(dbDlHash, qaHash);
  console.log(`PASS qa_approved >5 MiB (6 MiB) DB download hash=${dbDlHash}`);

  // 13. FAIL/RETURN FLOW: DB Member returns to QA -> QA returns to Data -> Data uploads NEW changed ZIP ->
  //     Data Lead -> Admin -> QA Lead -> QA downloads NEW changed ZIP (hash matches!) -> QA uploads NEW approved ZIP ->
  //     QA Lead -> Admin -> DB Lead -> DB Member downloads NEW approved ZIP (hash matches!)
  assert.equal((await api(h, `/api/tasks/${taskId}/db-return-qa`, { method: "POST", token: bmemTok, json: { comments: "Fix boundary", qa_accuracy_pct: 60 } })).status, 200);
  assert.equal(h.tables.update_tasks[0].status, "ready_for_qa");
  assert.equal(h.tables.update_tasks[0].handoff_holder, "team_lead_qa");
  assert.equal(h.tables.update_tasks[0].db_is_qa_mistake, true);

  // QA Member returns to Data Member
  assert.equal((await api(h, `/api/tasks/${taskId}/qa-return`, { method: "POST", token: qmemTok, json: { comments: "Missing zone", data_accuracy_pct: 50 } })).status, 200);
  assert.equal(h.tables.update_tasks[0].status, "in_process");
  assert.equal(h.tables.update_tasks[0].handoff_holder, "data_team");

  // Data Member uploads a NEW changed ZIP (v3)
  const fixedDataZip = makeZip([{ name: "tx_dallas/fixed_v3.shp", data: crypto.randomBytes(128 * 1024) }]);
  const fixedDataHash = sha256Hex(fixedDataZip);
  assert.notEqual(fixedDataHash, bigSubHash);
  const sub3Form = new FormData();
  sub3Form.append("file", new File([fixedDataZip], "dallas_fixed_v3.zip", { type: "application/zip" }));
  const sub3Res = await api(h, `/api/tasks/${taskId}/submit-updated`, { method: "POST", token: dmemTok, form: sub3Form });
  const sub3Text = await sub3Res.text();
  assert.equal(sub3Res.status, 200, sub3Text);
  const sub3File = JSON.parse(sub3Text).file;
  assert.equal(sub3File.version_no, 3);
  assert.equal(sub3File.sha256_hash, fixedDataHash);

  // Data Lead -> Admin -> QA Lead -> QA Member downloads NEW changed ZIP
  assert.equal((await api(h, `/api/tasks/${taskId}/data-lead-send-admin`, { method: "POST", token: dleadTok })).status, 200);
  const qaDlFixed = await api(h, `/api/tasks/${taskId}/files/${sub3File.id}/download`, { token: qmemTok });
  assert.equal(qaDlFixed.status, 200);
  assert.equal(sha256Hex(Buffer.from(await qaDlFixed.arrayBuffer())), fixedDataHash);
  console.log(`PASS return->reupload flow: QA got NEW changed Data ZIP hash=${fixedDataHash}`);

  // QA Member uploads NEW approved ZIP (v2)
  const fixedQaZip = makeZip([{ name: "tx_dallas/qa_approved_v2.shp", data: crypto.randomBytes(128 * 1024) }]);
  const fixedQaHash = sha256Hex(fixedQaZip);
  const qa2Form = new FormData();
  qa2Form.append("file", new File([fixedQaZip], "qa_approved_v2.zip", { type: "application/zip" }));
  const qa2Res = await api(h, `/api/tasks/${taskId}/qa-approve`, { method: "POST", token: qmemTok, form: qa2Form });
  const qa2Text = await qa2Res.text();
  assert.equal(qa2Res.status, 200, qa2Text);
  const qa2File = JSON.parse(qa2Text).file;
  assert.equal(qa2File.version_no, 2);

  // QA Lead -> Admin -> DB Member downloads NEW approved ZIP
  assert.equal((await api(h, `/api/tasks/${taskId}/qa-lead-send-admin`, { method: "POST", token: qleadTok })).status, 200);
  const dbDlFixed = await api(h, `/api/tasks/${taskId}/files/${qa2File.id}/download`, { token: bmemTok });
  assert.equal(dbDlFixed.status, 200);
  assert.equal(sha256Hex(Buffer.from(await dbDlFixed.arrayBuffer())), fixedQaHash);
  console.log(`PASS return->reapprove flow: DB got NEW QA ZIP hash=${fixedQaHash}`);

  // Confirm DB -> DB Lead -> Admin
  assert.equal((await api(h, `/api/tasks/${taskId}/db-confirm`, { method: "POST", token: bmemTok, json: { notes: "Verified live" } })).status, 200);
  assert.equal((await api(h, `/api/tasks/${taskId}/db-lead-send-admin`, { method: "POST", token: bleadTok })).status, 200);
  const adminDl = await api(h, `/api/tasks/${taskId}/files/${qa2File.id}/download`, { token: adminTok });
  assert.equal(adminDl.status, 200);
  assert.equal(sha256Hex(Buffer.from(await adminDl.arrayBuffer())), fixedQaHash);
  console.log("PASS full end-to-end 3-Lead demo flow (pass + return + re-upload + confirm) completed with exact SHA-256 hashes");
}

run().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
