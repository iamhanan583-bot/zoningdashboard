(function () {
  const CFG = window.__SB_CFG__ || {};
  const SB_URL = (CFG.url || "").replace(/\/+$/, "");
  const SB_ANON_KEY = CFG.anonKey || CFG.key || "";
  const SB_BUCKET = CFG.bucket || "zoning-task-files";
  const MAX_UPLOAD_MB = Math.max(1, Number(CFG.maxUploadMb || 50));
  const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
  const ZIP_MAX_ENTRIES = 5000;
  const ZIP_MAX_SINGLE_BYTES = 200 * 1024 * 1024;
  const ZIP_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
  const ZIP_MAX_RATIO = 500;
  const origFetch = window.fetch.bind(window);

  const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  const STATE_ABBR = {
    ALABAMA: "AL", ALASKA: "AK", ARIZONA: "AZ", ARKANSAS: "AR", CALIFORNIA: "CA",
    COLORADO: "CO", CONNECTICUT: "CT", DELAWARE: "DE", "DISTRICT OF COLUMBIA": "DC",
    FLORIDA: "FL", GEORGIA: "GA", HAWAII: "HI", IDAHO: "ID", ILLINOIS: "IL",
    INDIANA: "IN", IOWA: "IA", KANSAS: "KS", KENTUCKY: "KY", LOUISIANA: "LA",
    MAINE: "ME", MARYLAND: "MD", MASSACHUSETTS: "MA", MICHIGAN: "MI", MINNESOTA: "MN",
    MISSISSIPPI: "MS", MISSOURI: "MO", MONTANA: "MT", NEBRASKA: "NE", NEVADA: "NV",
    "NEW HAMPSHIRE": "NH", "NEW JERSEY": "NJ", "NEW MEXICO": "NM", "NEW YORK": "NY",
    "NORTH CAROLINA": "NC", "NORTH DAKOTA": "ND", OHIO: "OH", OKLAHOMA: "OK", OREGON: "OR",
    PENNSYLVANIA: "PA", "RHODE ISLAND": "RI", "SOUTH CAROLINA": "SC", "SOUTH DAKOTA": "SD",
    TENNESSEE: "TN", TEXAS: "TX", UTAH: "UT", VERMONT: "VT", VIRGINIA: "VA",
    WASHINGTON: "WA", "WEST VIRGINIA": "WV", WISCONSIN: "WI", WYOMING: "WY",
  };
  const toStateCode = (val) => {
    const s = String(val || "").trim().toUpperCase();
    return STATE_ABBR[s] || s.slice(0, 10);
  };
  const normName = (v) => String(v || "").toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  const sanitizeFilename = (name, fallback = "package.zip") => {
    const cleaned = String(name || "").trim().replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
    return (cleaned || fallback).slice(0, 120);
  };
  const csvSafe = (v) => {
    const s = String(v ?? "");
    return s && ["=", "+", "-", "@", "\t", "\r"].includes(s[0]) ? "'" + s : s;
  };
  const makeNonce = () => {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID().slice(0, 8);
    return Math.random().toString(16).slice(2, 10);
  };

  function jsonRes(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  }
  function errRes(detail, status = 400) {
    return jsonRes({ detail }, status);
  }

  function extractBearer(init) {
    const h = init?.headers || {};
    const auth = h.Authorization || h.authorization || sessionStorage.getItem("zoning_token") || "";
    const tok = String(auth).replace(/^Bearer\s+/i, "").trim();
    // Explicitly reject legacy forged tokens
    if (!tok || tok.startsWith("sb_user_")) return "";
    return tok;
  }

  async function sb(path, opts = {}, accessToken = "") {
    const headers = {
      apikey: SB_ANON_KEY,
      Authorization: `Bearer ${accessToken || SB_ANON_KEY}`,
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    };
    const r = await origFetch(`${SB_URL}/rest/v1/${path}`, { ...opts, headers });
    const txt = await r.text();
    let parsed = null;
    try {
      parsed = txt ? JSON.parse(txt) : null;
    } catch {
      parsed = txt;
    }
    if (!r.ok) {
      const msg = (parsed && (parsed.message || parsed.hint || parsed.details || parsed.error_description)) || `Supabase error ${r.status}`;
      const e = new Error(msg);
      e.status = r.status;
      throw e;
    }
    return parsed;
  }

  async function getAuthProfile(accessToken) {
    if (!accessToken) return null;
    const ar = await origFetch(`${SB_URL}/auth/v1/user`, {
      method: "GET",
      headers: { apikey: SB_ANON_KEY, Authorization: `Bearer ${accessToken}` },
    });
    if (!ar.ok) return null;
    const authUser = await ar.json();
    if (!authUser || !authUser.id) return null;
    const rows = await sb(
      `users?auth_user_id=eq.${encodeURIComponent(authUser.id)}&select=id,name,email,role,lead_id,is_active,auth_user_id`,
      {},
      accessToken
    );
    const usr = rows && rows[0];
    if (!usr || !usr.is_active) return null;
    return usr;
  }

  async function sha256Hex(arrayBuffer) {
    const digest = await crypto.subtle.digest("SHA-256", arrayBuffer);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  function isUnsafeZipPath(name) {
    const norm = String(name || "").replace(/\\/g, "/");
    if (norm.startsWith("/") || /^[a-zA-Z]:/.test(norm)) return true;
    return norm.split("/").includes("..");
  }

  async function validateZipBlob(blob) {
    if (!blob || typeof blob.arrayBuffer !== "function") throw new Error("No ZIP file selected");
    if (blob.size <= 0) throw new Error("Uploaded file is empty");
    if (blob.size > MAX_UPLOAD_BYTES) {
      throw new Error(`File exceeds maximum upload limit of ${MAX_UPLOAD_MB} MB`);
    }
    const buf = await blob.arrayBuffer();
    const view = new DataView(buf);
    const dec = new TextDecoder("utf-8");

    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd === -1) throw new Error("Uploaded file is not a valid ZIP archive");

    const totalEntries = view.getUint16(eocd + 10, true);
    if (totalEntries === 0) throw new Error("ZIP archive contains no files");
    if (totalEntries > ZIP_MAX_ENTRIES) {
      throw new Error(`ZIP archive has too many entries (limit ${ZIP_MAX_ENTRIES})`);
    }

    let off = view.getUint32(eocd + 16, true);
    let totalUncompressed = 0;
    const manifest = [];
    for (let i = 0; i < totalEntries; i++) {
      if (off + 46 > buf.byteLength || view.getUint32(off, true) !== 0x02014b50) {
        throw new Error("ZIP archive central directory is corrupted");
      }
      const gpbf = view.getUint16(off + 8, true);
      if (gpbf & 0x1) throw new Error("Encrypted ZIP entries are not allowed");
      const compSize = view.getUint32(off + 20, true);
      const uncompSize = view.getUint32(off + 24, true);
      const nLen = view.getUint16(off + 28, true);
      const eLen = view.getUint16(off + 30, true);
      const cLen = view.getUint16(off + 32, true);
      const extAttr = view.getUint32(off + 38, true);
      const entryName = dec.decode(new Uint8Array(buf, off + 46, nLen)).replace(/\\/g, "/");
      off += 46 + nLen + eLen + cLen;

      if (((extAttr >>> 16) & 0o170000) === 0o120000) {
        throw new Error(`Symlink entry in ZIP archive is not allowed: ${entryName}`);
      }
      if (isUnsafeZipPath(entryName)) {
        throw new Error(`Unsafe path in ZIP archive: ${entryName}`);
      }
      if (entryName.endsWith("/")) continue;
      if (uncompSize > ZIP_MAX_SINGLE_BYTES) {
        throw new Error(`File inside ZIP exceeds max uncompressed size: ${entryName}`);
      }
      totalUncompressed += uncompSize;
      if (totalUncompressed > ZIP_MAX_TOTAL_BYTES) {
        throw new Error("ZIP archive exceeds maximum total uncompressed size (ZIP bomb protection)");
      }
      if (compSize > 0 && uncompSize / compSize > ZIP_MAX_RATIO) {
        throw new Error(`Suspicious compression ratio detected in ZIP entry: ${entryName}`);
      }
      manifest.push(entryName);
    }
    if (!manifest.length) throw new Error("ZIP archive contains no files");

    const hash = await sha256Hex(buf);
    return { buf, manifest, sha256: hash, size: buf.byteLength };
  }

  // Zero-recompress per-city ZIP splitter: extracts ONLY one city folder's raw compressed bytes into a valid standalone .zip Blob
  function buildCitySubZipBlob(parentBuf, entryNameSet) {
    const view = new DataView(parentBuf);
    const enc = new TextEncoder();
    const dec = new TextDecoder("utf-8");

    let eocd = -1;
    for (let i = parentBuf.byteLength - 22; i >= Math.max(0, parentBuf.byteLength - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd === -1) throw new Error("Parent ZIP EOCD not found");

    const totalEntries = view.getUint16(eocd + 10, true);
    let cdOff = view.getUint32(eocd + 16, true);
    const localParts = [];
    const centralParts = [];
    let outOffset = 0;
    let outCount = 0;

    for (let i = 0; i < totalEntries; i++) {
      if (cdOff + 46 > parentBuf.byteLength || view.getUint32(cdOff, true) !== 0x02014b50) break;
      const versionMade = view.getUint16(cdOff + 4, true);
      const versionNeed = view.getUint16(cdOff + 6, true);
      const method = view.getUint16(cdOff + 10, true);
      const modTime = view.getUint16(cdOff + 12, true);
      const modDate = view.getUint16(cdOff + 14, true);
      const crc = view.getUint32(cdOff + 16, true);
      const compSize = view.getUint32(cdOff + 20, true);
      const uncompSize = view.getUint32(cdOff + 24, true);
      const nLen = view.getUint16(cdOff + 28, true);
      const eLen = view.getUint16(cdOff + 30, true);
      const cLen = view.getUint16(cdOff + 32, true);
      const extAttr = view.getUint32(cdOff + 38, true);
      const lhOff = view.getUint32(cdOff + 42, true);
      const entryName = dec.decode(new Uint8Array(parentBuf, cdOff + 46, nLen)).replace(/\\/g, "/");
      cdOff += 46 + nLen + eLen + cLen;

      if (!entryNameSet.has(entryName)) continue;
      if (lhOff + 30 > parentBuf.byteLength || view.getUint32(lhOff, true) !== 0x04034b50) {
        throw new Error(`Corrupt local header for entry: ${entryName}`);
      }
      const lfNameLen = view.getUint16(lhOff + 26, true);
      const lfExtraLen = view.getUint16(lhOff + 28, true);
      const dataStart = lhOff + 30 + lfNameLen + lfExtraLen;
      if (dataStart + compSize > parentBuf.byteLength) {
        throw new Error(`Truncated compressed data for entry: ${entryName}`);
      }
      const rawComp = new Uint8Array(parentBuf, dataStart, compSize);
      const nameBytes = enc.encode(entryName);

      // Local File Header (flag 0x0800 = UTF-8 filenames; no data descriptor needed since sizes/crc are written directly)
      const lh = new Uint8Array(30 + nameBytes.length);
      const lhv = new DataView(lh.buffer);
      lhv.setUint32(0, 0x04034b50, true);
      lhv.setUint16(4, versionNeed, true);
      lhv.setUint16(6, 0x0800, true);
      lhv.setUint16(8, method, true);
      lhv.setUint16(10, modTime, true);
      lhv.setUint16(12, modDate, true);
      lhv.setUint32(14, crc, true);
      lhv.setUint32(18, compSize, true);
      lhv.setUint32(22, uncompSize, true);
      lhv.setUint16(26, nameBytes.length, true);
      lhv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      // Central Directory Header
      const ch = new Uint8Array(46 + nameBytes.length);
      const chv = new DataView(ch.buffer);
      chv.setUint32(0, 0x02014b50, true);
      chv.setUint16(4, versionMade, true);
      chv.setUint16(6, versionNeed, true);
      chv.setUint16(8, 0x0800, true);
      chv.setUint16(10, method, true);
      chv.setUint16(12, modTime, true);
      chv.setUint16(14, modDate, true);
      chv.setUint32(16, crc, true);
      chv.setUint32(20, compSize, true);
      chv.setUint32(24, uncompSize, true);
      chv.setUint16(28, nameBytes.length, true);
      chv.setUint16(30, 0, true);
      chv.setUint16(32, 0, true);
      chv.setUint16(34, 0, true);
      chv.setUint16(36, 0, true);
      chv.setUint32(38, extAttr, true);
      chv.setUint32(42, outOffset, true);
      ch.set(nameBytes, 46);

      localParts.push(lh, rawComp);
      centralParts.push(ch);
      outOffset += lh.byteLength + rawComp.byteLength;
      outCount++;
    }

    if (!outCount) throw new Error("No entries matched city folder inside parent ZIP");
    const cdSize = centralParts.reduce((s, p) => s + p.byteLength, 0);
    const eocdBuf = new Uint8Array(22);
    const ev = new DataView(eocdBuf.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, outCount, true);
    ev.setUint16(10, outCount, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, outOffset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, eocdBuf], { type: "application/zip" });
  }

  function encodeObjectPath(objectPath) {
    return objectPath.split("/").map(encodeURIComponent).join("/");
  }

  async function storageUpload(objectPath, arrayBuffer, accessToken) {
    const url = `${SB_URL}/storage/v1/object/${encodeURIComponent(SB_BUCKET)}/${encodeObjectPath(objectPath)}`;
    const total = arrayBuffer.byteLength || 0;
    if (typeof XMLHttpRequest === "function") {
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", url);
        xhr.setRequestHeader("apikey", SB_ANON_KEY);
        xhr.setRequestHeader("Authorization", `Bearer ${accessToken}`);
        xhr.setRequestHeader("Content-Type", "application/zip");
        xhr.setRequestHeader("x-upsert", "false");
        xhr.upload.onprogress = (ev) => {
          const tot = ev.lengthComputable ? ev.total : total;
          const pct = tot > 0 ? Math.round((ev.loaded / tot) * 100) : 50;
          if (typeof window.__onUploadProgress === "function") {
            window.__onUploadProgress(pct, ev.loaded, tot);
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            if (typeof window.__onUploadProgress === "function") {
              window.__onUploadProgress(100, total, total);
            }
            resolve();
          } else {
            reject(new Error(`Storage upload failed (${xhr.status}): ${xhr.responseText || xhr.statusText}`));
          }
        };
        xhr.onerror = () => reject(new Error("Storage upload failed: Network error"));
        xhr.send(arrayBuffer);
      });
      return;
    }
    const r = await origFetch(url, {
      method: "POST",
      headers: {
        apikey: SB_ANON_KEY,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/zip",
        "x-upsert": "false",
      },
      body: arrayBuffer,
    });
    if (!r.ok) {
      const msg = await r.text().catch(() => "");
      throw new Error(`Storage upload failed (${r.status}): ${msg || r.statusText}`);
    }
  }

  async function storageDelete(objectPath, accessToken) {
    await origFetch(`${SB_URL}/storage/v1/object/${encodeURIComponent(SB_BUCKET)}/${encodeObjectPath(objectPath)}`, {
      method: "DELETE",
      headers: { apikey: SB_ANON_KEY, Authorization: `Bearer ${accessToken}` },
    }).catch(() => {});
  }

  async function saveRealTaskZip({ taskId, stageType, originalName, zipBlob, uploadedBy, accessToken }) {
    const validated = await validateZipBlob(zipBlob);
    const existing = await sb(
      `task_files?task_id=eq.${taskId}&stage_type=eq.${encodeURIComponent(stageType)}&select=id,version_no&order=version_no.desc&limit=1`,
      {},
      accessToken
    );
    const nextVer = existing && existing[0] ? Number(existing[0].version_no) + 1 : 1;
    let safeName = sanitizeFilename(originalName, `task_${taskId}_${stageType}.zip`);
    if (!safeName.toLowerCase().endsWith(".zip")) safeName = `${safeName}.zip`;
    const objectPath = `task-${taskId}/${stageType}/v${nextVer}-${makeNonce()}/${safeName}`;

    await storageUpload(objectPath, validated.buf, accessToken);

    try {
      await sb(
        `task_files?task_id=eq.${taskId}&stage_type=eq.${encodeURIComponent(stageType)}&is_latest=eq.true`,
        { method: "PATCH", body: JSON.stringify({ is_latest: false }) },
        accessToken
      );
      const inserted = await sb(
        "task_files",
        {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            task_id: taskId,
            stage_type: stageType,
            version_no: nextVer,
            original_folder_name: safeName,
            storage_bucket: SB_BUCKET,
            storage_path: objectPath,
            file_size_bytes: validated.size,
            sha256_hash: validated.sha256,
            file_manifest: validated.manifest,
            is_latest: true,
            uploaded_by: uploadedBy,
          }),
        },
        accessToken
      );
      if (!inserted || !inserted[0]) throw new Error("Failed to record file metadata in database");
      return inserted[0];
    } catch (dbErr) {
      await storageDelete(objectPath, accessToken);
      throw dbErr;
    }
  }

  function parseCsv(text) {
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return [];
    const splitLine = (line) => {
      const res = [];
      let cur = "", inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
          else inQ = !inQ;
        } else if (ch === "," && !inQ) {
          res.push(cur.trim()); cur = "";
        } else cur += ch;
      }
      res.push(cur.trim());
      return res;
    };
    const headers = splitLine(lines[0]).map((h) => h.toLowerCase().trim());
    return lines.slice(1).map((ln) => {
      const vals = splitLine(ln);
      const obj = {};
      headers.forEach((h, idx) => { obj[h] = vals[idx] ?? ""; });
      return obj;
    });
  }

  function monthFilterBounds(period, reportingMonth) {
    const now = new Date();
    const ym = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    if (period === "current_month") return ym(now);
    if (period === "previous_month") return ym(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
    if (reportingMonth && MONTH_RE.test(reportingMonth)) return reportingMonth;
    return null;
  }

  async function loadEnrichedTasks(user, accessToken, q = new URLSearchParams()) {
    const [tasks, cities, users, files, reviews, errors, dismissals] = await Promise.all([
      sb("update_tasks?select=*&order=id.desc", {}, accessToken),
      sb("cities?select=*", {}, accessToken),
      sb("users?select=id,name,email,role,lead_id,is_active", {}, accessToken),
      sb("task_files?select=*&order=version_no.desc", {}, accessToken),
      sb("qa_reviews?select=*&order=created_at.desc", {}, accessToken),
      sb("task_errors?select=*&order=created_at.desc", {}, accessToken),
      sb(`task_dismissals?user_id=eq.${user.id}&select=task_id`, {}, accessToken),
    ]);

    const cityMap = Object.fromEntries(cities.map((c) => [c.city_id, c]));
    const userMap = Object.fromEntries(users.map((u) => [u.id, u]));
    const dismissedSet = new Set(dismissals.map((d) => d.task_id));

    const targetMonth = monthFilterBounds(q.get("period"), q.get("reporting_month"));
    const search = (q.get("search") || "").trim().toLowerCase();
    const state = (q.get("state") || "").trim().toUpperCase();
    const dataAssigneeId = q.get("data_assignee_id") ? Number(q.get("data_assignee_id")) : null;
    const qaAssigneeId = q.get("qa_assignee_id") ? Number(q.get("qa_assignee_id")) : null;
    const dbUpdatedParam = q.get("db_updated");
    const statusParam = q.get("status");
    const isOnHoldParam = q.get("is_on_hold");
    const staleDays = Number(q.get("stale_days") || 0);
    const staleCutoff = staleDays > 0 ? new Date(Date.now() - staleDays * 86400000).toISOString().slice(0, 10) : null;

    const out = [];
    for (const t of tasks) {
      if (dismissedSet.has(t.id)) continue;
      if (user.role === "data_team_lead") {
        const myTeam = users.filter((x) => x.role === "data_team" && x.lead_id === user.id).map((x) => x.id);
        if (t.data_lead_id !== user.id && !myTeam.includes(t.data_assignee_id)) continue;
      } else if (user.role === "data_team" && t.data_assignee_id !== user.id) continue;
      else if (user.role === "qa_team_lead") {
        const myTeam = users.filter((x) => x.role === "team_lead_qa" && x.lead_id === user.id).map((x) => x.id);
        if (t.qa_lead_id !== user.id && !myTeam.includes(t.qa_assignee_id)) continue;
      } else if (user.role === "team_lead_qa" && t.qa_assignee_id !== user.id) continue;
      else if (user.role === "db_team_lead") {
        const myTeam = users.filter((x) => x.role === "db_team" && x.lead_id === user.id).map((x) => x.id);
        if (t.db_lead_id !== user.id && !myTeam.includes(t.db_assignee_id)) continue;
      } else if (user.role === "db_team" && t.db_assignee_id !== user.id) continue;

      const c = cityMap[t.city_id] || {};
      if (targetMonth && t.reporting_month !== targetMonth) continue;
      if (search && !String(t.city_id).toLowerCase().includes(search) && !String(c.city_name || "").toLowerCase().includes(search)) continue;
      if (state && toStateCode(c.state) !== state) continue;
      if (dataAssigneeId && t.data_assignee_id !== dataAssigneeId) continue;
      if (qaAssigneeId && t.qa_assignee_id !== qaAssigneeId) continue;
      if (dbUpdatedParam === "true" && !t.db_updated) continue;
      if (dbUpdatedParam === "false" && t.db_updated) continue;
      if (statusParam === "in_process") {
        if (!["assigned", "in_process"].includes(t.status) || t.is_on_hold) continue;
      } else if (statusParam && t.status !== statusParam) continue;
      if (isOnHoldParam === "true" && !t.is_on_hold) continue;
      if (staleCutoff && c.latest_modified_date && String(c.latest_modified_date).slice(0, 10) >= staleCutoff) continue;

      const tFiles = files.filter((f) => f.task_id === t.id);
      const origFile = tFiles.find((x) => x.stage_type === "original_shp" && x.is_latest);
      const subFile = tFiles.find((x) => x.stage_type === "data_team_submission" && x.is_latest);
      const qaFile = tFiles.find((x) => x.stage_type === "qa_approved" && x.is_latest);

      const latestRev = reviews.find((r) => r.task_id === t.id) || null;
      const tErrs = errors.filter((e) => e.task_id === t.id);
      const openErrs = tErrs.filter((e) => !e.is_resolved);

      out.push({
        ...t,
        city_name: c.city_name || "",
        county: c.county || "",
        state: c.state || "",
        overlay_status: c.overlay_status || "No/NA",
        overlay_modified_date: c.overlay_modified_date || null,
        latest_modified_date: c.latest_modified_date || null,
        data_lead_name: userMap[t.data_lead_id]?.name || null,
        data_assignee_name: userMap[t.data_assignee_id]?.name || null,
        qa_lead_name: userMap[t.qa_lead_id]?.name || null,
        qa_assignee_name: userMap[t.qa_assignee_id]?.name || null,
        db_lead_name: userMap[t.db_lead_id]?.name || null,
        db_assignee_name: userMap[t.db_assignee_id]?.name || null,
        latest_qa_decision: latestRev?.decision || null,
        latest_qa_comment: latestRev?.comments || null,
        open_errors_count: openErrs.length,
        total_errors_count: tErrs.length,
        original_file_id: ["admin", "data_team_lead", "data_team"].includes(user.role) && origFile ? origFile.id : null,
        submission_file_id: ["admin", "data_team_lead", "qa_team_lead", "team_lead_qa"].includes(user.role) && subFile ? subFile.id : null,
        qa_file_id: ["admin", "qa_team_lead", "db_team_lead", "db_team"].includes(user.role) && qaFile ? qaFile.id : null,
        is_dismissed: false,
      });
    }
    return out;
  }

  window.fetch = async (input, init = {}) => {
    const urlStr = typeof input === "string" ? input : input.url;
    const u = new URL(urlStr, "https://local.app");
    if (!u.pathname.startsWith("/api/")) return origFetch(input, init);

    const method = (init.method || "GET").toUpperCase();
    const path = u.pathname;
    let m = null;

    try {
      // Real Supabase Auth login
      if (path === "/api/auth/login" && method === "POST") {
        const body = JSON.parse(init.body || "{}");
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const authRes = await origFetch(`${SB_URL}/auth/v1/token?grant_type=password`, {
          method: "POST",
          headers: { apikey: SB_ANON_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        const authData = await authRes.json().catch(() => ({}));
        if (!authRes.ok || !authData.access_token) {
          return errRes(authData.error_description || authData.msg || "Invalid email or password", 401);
        }
        const usr = await getAuthProfile(authData.access_token);
        if (!usr) return errRes("User profile is inactive", 403);
        return jsonRes({ access_token: authData.access_token, token_type: "bearer", user: usr });
      }

      const accessToken = extractBearer(init);
      if (!accessToken) return errRes("Not authenticated", 401);
      const user = await getAuthProfile(accessToken);
      if (!user) return errRes("Invalid or expired session", 401);

      const logHandoff = async (tid, cid, fromU, toU, label) => {
        await sb(
          "task_events",
          {
            method: "POST",
            body: JSON.stringify({
              task_id: tid,
              city_id: cid,
              actor_id: fromU.id,
              event_type: "handoff",
              old_value: `${fromU.name} (${fromU.role})`,
              new_value: `${toU.name} (${toU.role})`,
              metadata: { from_user_id: fromU.id, from_user_name: fromU.name, from_role: fromU.role, to_user_id: toU.id, to_user_name: toU.name, to_role: toU.role, label },
            }),
          },
          accessToken
        );
      };

      if (path === "/api/auth/logout" && method === "POST") {
        await origFetch(`${SB_URL}/auth/v1/logout`, {
          method: "POST",
          headers: { apikey: SB_ANON_KEY, Authorization: `Bearer ${accessToken}` },
        }).catch(() => {});
        return jsonRes({ ok: true });
      }
      if (path === "/api/auth/me" && method === "GET") return jsonRes(user);

      if (path === "/api/auth/users" && method === "GET") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        return jsonRes(await sb("users?select=id,name,email,role,lead_id,is_active,created_at&order=role.asc,name.asc", {}, accessToken));
      }
      if (path === "/api/auth/users" && method === "POST") {
        return errRes("Create new users via Supabase Auth / Dashboard (or FastAPI backend) so passwords are securely hashed server-side.", 501);
      }
      m = path.match(/^\/api\/auth\/users\/(\d+)$/);
      if (m && method === "PATCH") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const uid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        if (uid === user.id && (body.is_active === false || (body.role && body.role !== "admin"))) {
          return errRes("Admin cannot deactivate or demote their own account", 400);
        }
        const patch = {};
        if (body.name !== undefined) patch.name = body.name;
        if (body.role !== undefined) patch.role = body.role;
        if (Object.prototype.hasOwnProperty.call(body, "lead_id")) patch.lead_id = body.lead_id;
        if (body.is_active !== undefined) patch.is_active = body.is_active;
        const res = await sb(`users?id=eq.${uid}&select=id,name,email,role,lead_id,is_active,created_at`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, accessToken);
        return jsonRes(res[0]);
      }

      // Cities
      if (path === "/api/cities/states" && method === "GET") {
        const rows = await sb("cities?select=state", {}, accessToken);
        return jsonRes([...new Set(rows.map((r) => toStateCode(r.state)).filter(Boolean))].sort());
      }
      if (path === "/api/cities" && method === "GET") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const [cities, tasks] = await Promise.all([sb("cities?select=*&order=city_id.asc", {}, accessToken), sb("update_tasks?select=city_id,status,db_updated", {}, accessToken)]);
        const search = (u.searchParams.get("search") || "").trim().toLowerCase();
        const state = (u.searchParams.get("state") || "").trim().toUpperCase();
        const overlay = u.searchParams.get("overlay_status");
        const noActive = u.searchParams.get("no_active_task") === "true";
        const staleDays = Number(u.searchParams.get("stale_days") || 0);
        const staleCutoff = staleDays > 0 ? new Date(Date.now() - staleDays * 86400000).toISOString().slice(0, 10) : null;
        const out = cities.map((c) => {
          const ct = tasks.filter((t) => t.city_id === c.city_id);
          const latest = ct[ct.length - 1];
          return { ...c, total_tasks_count: ct.length, current_status: latest?.status || null, db_updated: latest?.db_updated || false };
        }).filter((c) => {
          if (search && !String(c.city_id).toLowerCase().includes(search) && !String(c.city_name || "").toLowerCase().includes(search)) return false;
          if (state && toStateCode(c.state) !== state) return false;
          if (overlay && c.overlay_status !== overlay) return false;
          if (noActive && c.total_tasks_count > 0) return false;
          if (staleCutoff && c.latest_modified_date && String(c.latest_modified_date).slice(0, 10) >= staleCutoff) return false;
          return true;
        });
        return jsonRes(out);
      }
      if (path === "/api/cities/import-master" && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const parsed = parseCsv(await init.body.get("file").text());
        const upserts = parsed.map((r) => ({
          city_id: r["city id"] || r["city_id"] || r["cityid"] || r["id"] || "",
          city_name: r["city name"] || r["city_name"] || r["city"] || r["name"] || "",
          county: r["county"] || "",
          state: toStateCode(r["state"]),
          overlay_status: ["Yes/Done", "No/NA", "Yes/Pending"].includes(r["overlay"] || r["overlay_status"]) ? (r["overlay"] || r["overlay_status"]) : "No/NA",
        })).filter((r) => r.city_id && r.city_name && r.state);
        if (upserts.length) {
          await sb("cities?on_conflict=city_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(upserts) }, accessToken);
        }
        return jsonRes({ imported_or_updated: upserts.length });
      }
      m = path.match(/^\/api\/cities\/([^/]+)\/overlay$/);
      if (m && method === "PATCH") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const cid = decodeURIComponent(m[1]);
        const body = JSON.parse(init.body || "{}");
        const patch = {};
        if (body.overlay_status !== undefined && body.overlay_status !== null) patch.overlay_status = body.overlay_status;
        if (Object.prototype.hasOwnProperty.call(body, "overlay_modified_date")) patch.overlay_modified_date = body.overlay_modified_date || null;
        const res = await sb(`cities?city_id=eq.${encodeURIComponent(cid)}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, accessToken);
        return jsonRes(res[0]);
      }
      m = path.match(/^\/api\/cities\/([^/]+)$/);
      if (m && method === "GET") {
        const cid = decodeURIComponent(m[1]);
        const [cities, tasks, events, files, reviews] = await Promise.all([
          sb(`cities?city_id=eq.${encodeURIComponent(cid)}`, {}, accessToken),
          sb(`update_tasks?city_id=eq.${encodeURIComponent(cid)}&order=id.desc`, {}, accessToken),
          sb(`task_events?city_id=eq.${encodeURIComponent(cid)}&order=created_at.desc`, {}, accessToken),
          sb("task_files?select=id,task_id,stage_type,version_no,original_folder_name,file_size_bytes,sha256_hash,is_latest", {}, accessToken),
          sb("qa_reviews?select=*", {}, accessToken),
        ]);
        if (!cities[0]) return errRes("City not found", 404);
        const enriched = tasks.map((t) => ({
          ...t,
          files: files.filter((f) => f.task_id === t.id),
          qa_reviews: reviews.filter((r) => r.task_id === t.id),
          timeline: events.filter((e) => e.task_id === t.id),
        }));
        return jsonRes({ city: cities[0], tasks: enriched });
      }

      // Tasks & Assignees
      if (path === "/api/tasks/assignees" && method === "GET") {
        if (!["admin", "data_team_lead", "qa_team_lead", "db_team_lead"].includes(user.role)) return errRes("Forbidden", 403);
        const users = await sb("users?is_active=eq.true&select=id,name,role,lead_id&order=name.asc", {}, accessToken);
        return jsonRes({
          data_team_lead: users.filter((x) => x.role === "data_team_lead"),
          qa_team_lead: users.filter((x) => x.role === "qa_team_lead"),
          db_team_lead: users.filter((x) => x.role === "db_team_lead"),
          data_team: users.filter((x) => x.role === "data_team" && (user.role !== "data_team_lead" || x.lead_id === user.id)),
          team_lead_qa: users.filter((x) => x.role === "team_lead_qa" && (user.role !== "qa_team_lead" || x.lead_id === user.id)),
          db_team: users.filter((x) => x.role === "db_team" && (user.role !== "db_team_lead" || x.lead_id === user.id)),
        });
      }
      if (path === "/api/tasks" && method === "GET") {
        return jsonRes(await loadEnrichedTasks(user, accessToken, u.searchParams));
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/change-type$/);
      if (m && method === "PATCH") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const res = await sb(`update_tasks?id=eq.${Number(m[1])}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ change_type: JSON.parse(init.body || "{}").change_type || null }) }, accessToken);
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-data-lead$/);
      if (m && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const lid = Number(JSON.parse(init.body || "{}").lead_id);
        const [tasks, leads] = await Promise.all([sb(`update_tasks?id=eq.${tid}`, {}, accessToken), sb(`users?id=eq.${lid}&is_active=eq.true&select=id,name,role,lead_id,is_active`, {}, accessToken)]);
        const cur = tasks[0], lead = leads[0];
        if (!cur || cur.db_updated) return errRes("Task not found or already completed", 400);
        if (!lead || lead.role !== "data_team_lead") return errRes("Invalid Data Team Lead", 400);
        const newStatus = ["monthly_required", "shp_received"].includes(cur.status) ? "assigned" : cur.status;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ data_lead_id: lid, handoff_holder: "data_team_lead", status: newStatus, assigned_at: cur.assigned_at || new Date().toISOString() }) }, accessToken);
        await logHandoff(tid, cur.city_id, user, lead, "Admin to Data Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-data$/);
      if (m && method === "POST") {
        if (user.role !== "data_team_lead") return errRes("Only Data Team Lead can assign Data Members", 403);
        const tid = Number(m[1]);
        const uid = Number(JSON.parse(init.body || "{}").data_assignee_id);
        const [tasks, mems] = await Promise.all([sb(`update_tasks?id=eq.${tid}`, {}, accessToken), sb(`users?id=eq.${uid}&is_active=eq.true&select=id,name,role,lead_id,is_active`, {}, accessToken)]);
        const cur = tasks[0], mem = mems[0];
        if (!cur || cur.data_lead_id !== user.id) return errRes("Task not in your queue", 403);
        if (!mem || mem.role !== "data_team" || mem.lead_id !== user.id) return errRes("Member does not belong to your team", 403);
        const newStatus = ["monthly_required", "shp_received"].includes(cur.status) ? "assigned" : cur.status;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ data_assignee_id: uid, handoff_holder: "data_team", status: newStatus, assigned_at: new Date().toISOString() }) }, accessToken);
        await logHandoff(tid, cur.city_id, user, mem, "Data Lead to Data Member");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/work-status$/);
      if (m && method === "POST") {
        if (!["admin", "data_team"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const patch = body.action === "start_process"
          ? { status: "in_process", is_on_hold: false, hold_reason: null, work_started_at: new Date().toISOString() }
          : body.action === "hold"
            ? { is_on_hold: true, hold_reason: body.hold_reason || "On Hold", hold_started_at: new Date().toISOString() }
            : { is_on_hold: false, hold_reason: null };
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, accessToken);
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/submit-updated$/);
      if (m && method === "POST") {
        if (!["admin", "data_team"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const rows = await sb(`update_tasks?id=eq.${tid}`, {}, accessToken);
        const cur = rows[0];
        if (!cur) return errRes("Task not found", 404);
        if (user.role === "data_team" && cur.data_assignee_id !== user.id) return errRes("Task not assigned to you", 403);
        if (!["assigned", "in_process"].includes(cur.status)) return errRes("Only Assigned/In Process tasks can be submitted", 400);

        const upFile = init.body.get("file");
        const savedFile = await saveRealTaskZip({
          taskId: tid,
          stageType: "data_team_submission",
          originalName: upFile?.name || `task_${tid}_submission.zip`,
          zipBlob: upFile,
          uploadedBy: user.id,
          accessToken,
        });

        const patch = { handoff_holder: "data_team_lead", is_on_hold: false, hold_reason: null, submitted_for_qa_at: new Date().toISOString() };
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, accessToken);
        const leadRow = cur.data_lead_id
          ? (await sb(`users?id=eq.${cur.data_lead_id}&select=id,name,role`, {}, accessToken))[0]
          : (await sb("users?role=eq.data_team_lead&is_active=eq.true&select=id,name,role&limit=1", {}, accessToken))[0];
        if (leadRow) await logHandoff(tid, cur.city_id, user, leadRow, "Data Member to Data Lead");
        return jsonRes({ task: res[0], file: savedFile });
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/data-lead-send-admin$/);
      if (m && method === "POST") {
        if (user.role !== "data_team_lead") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const [tasks, subFiles, admins] = await Promise.all([
          sb(`update_tasks?id=eq.${tid}`, {}, accessToken),
          sb(`task_files?task_id=eq.${tid}&stage_type=eq.data_team_submission&is_latest=eq.true&limit=1`, {}, accessToken),
          sb("users?role=eq.admin&is_active=eq.true&select=id,name,role&limit=1", {}, accessToken),
        ]);
        const cur = tasks[0];
        if (!cur || cur.data_lead_id !== user.id) return errRes("Task not in your Data queue", 403);
        if (!subFiles || !subFiles[0]) return errRes("Cannot send to Admin: no real Data Team submission ZIP uploaded", 400);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "ready_for_qa", handoff_holder: "admin", submitted_for_qa_at: new Date().toISOString() }) }, accessToken);
        if (admins[0]) await logHandoff(tid, cur.city_id, user, admins[0], "Data Lead to Admin");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-qa-lead$/);
      if (m && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const lid = Number(JSON.parse(init.body || "{}").lead_id);
        const [tasks, leads] = await Promise.all([sb(`update_tasks?id=eq.${tid}`, {}, accessToken), sb(`users?id=eq.${lid}&is_active=eq.true&select=id,name,role,lead_id,is_active`, {}, accessToken)]);
        const cur = tasks[0], lead = leads[0];
        if (!cur || cur.status !== "ready_for_qa") return errRes("Only Ready for QA tasks can be assigned to QA Lead", 400);
        if (!lead || lead.role !== "qa_team_lead") return errRes("Invalid QA Team Lead", 400);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ qa_lead_id: lid, handoff_holder: "qa_team_lead", qa_assigned_at: cur.qa_assigned_at || new Date().toISOString() }) }, accessToken);
        await logHandoff(tid, cur.city_id, user, lead, "Admin to QA Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-qa$/);
      if (m && method === "POST") {
        if (user.role !== "qa_team_lead") return errRes("Only QA Team Lead can assign QA Members", 403);
        const tid = Number(m[1]);
        const qid = Number(JSON.parse(init.body || "{}").qa_assignee_id);
        const [tasks, mems] = await Promise.all([sb(`update_tasks?id=eq.${tid}`, {}, accessToken), sb(`users?id=eq.${qid}&is_active=eq.true&select=id,name,role,lead_id,is_active`, {}, accessToken)]);
        const cur = tasks[0], mem = mems[0];
        if (!cur || cur.qa_lead_id !== user.id) return errRes("Task not in your QA queue", 403);
        if (!mem || mem.role !== "team_lead_qa" || mem.lead_id !== user.id) return errRes("Member does not belong to your QA team", 403);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ qa_assignee_id: qid, handoff_holder: "team_lead_qa", qa_assigned_at: new Date().toISOString() }) }, accessToken);
        await logHandoff(tid, cur.city_id, user, mem, "QA Lead to QA Member");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/qa-zones$/);
      if (m && method === "PATCH") {
        if (!["admin", "team_lead_qa"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const b = JSON.parse(init.body || "{}");
        const cz = Math.max(0, Number(b.city_zones || 0));
        const az = Math.max(0, Number(b.applied_zones || 0));
        const zc = b.zones_covered !== undefined && b.zones_covered !== null ? Math.max(0, Number(b.zones_covered)) : cz + az;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ city_zones: cz, applied_zones: az, zones_covered: zc }) }, accessToken);
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/accuracy$/);
      if (m && method === "PATCH") {
        if (!["admin", "team_lead_qa"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const b = JSON.parse(init.body || "{}");
        const patch = {};
        if (b.data_accuracy_pct !== undefined && b.data_accuracy_pct !== null) patch.data_accuracy_pct = Math.min(100, Math.max(0, Number(b.data_accuracy_pct)));
        if (b.qa_accuracy_pct !== undefined && b.qa_accuracy_pct !== null) patch.qa_accuracy_pct = Math.min(100, Math.max(0, Number(b.qa_accuracy_pct)));
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, accessToken);
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/qa-return$/);
      if (m && method === "POST") {
        if (!["admin", "team_lead_qa"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const t = (await sb(`update_tasks?id=eq.${tid}`, {}, accessToken))[0];
        if (!t || t.status !== "ready_for_qa") return errRes("Only Ready for QA tasks can be returned", 400);
        if (user.role === "team_lead_qa" && t.qa_assignee_id !== user.id) return errRes("Task not assigned to you", 403);
        await sb("qa_reviews", { method: "POST", body: JSON.stringify({ task_id: tid, qa_user_id: user.id, decision: "returned_for_correction", city_zones: t.city_zones, applied_zones: t.applied_zones, zones_covered: t.zones_covered, comments: body.comments }) }, accessToken);
        await sb("task_errors", { method: "POST", body: JSON.stringify({ task_id: tid, city_id: t.city_id, created_by: user.id, target_role: "data_team", comment: body.comments }) }, accessToken);
        const patch = { status: "in_process", handoff_holder: "data_team", submitted_for_qa_at: null, qa_mistakes_notes: body.comments };
        if (body.data_accuracy_pct !== undefined && body.data_accuracy_pct !== null) patch.data_accuracy_pct = Number(body.data_accuracy_pct);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, accessToken);
        const dMem = t.data_assignee_id ? (await sb(`users?id=eq.${t.data_assignee_id}&select=id,name,role`, {}, accessToken))[0] : null;
        if (dMem) await logHandoff(tid, t.city_id, user, dMem, "QA Member Returned to Data Member");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/qa-approve$/);
      if (m && method === "POST") {
        if (!["admin", "team_lead_qa"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const t = (await sb(`update_tasks?id=eq.${tid}`, {}, accessToken))[0];
        if (!t || t.status !== "ready_for_qa") return errRes("Task is not Ready for QA", 400);
        if (user.role === "team_lead_qa" && t.qa_assignee_id !== user.id) return errRes("Task not assigned to you", 403);

        const fd = init.body;
        const qaFile = fd.get("file");
        const savedQaFile = await saveRealTaskZip({
          taskId: tid,
          stageType: "qa_approved",
          originalName: qaFile?.name || `task_${tid}_qa_approved.zip`,
          zipBlob: qaFile,
          uploadedBy: user.id,
          accessToken,
        });

        const acc = fd.get("data_accuracy_pct");
        const notes = fd.get("mistakes_notes") || "";
        const cz = fd.get("city_zones") !== null ? Math.max(0, Number(fd.get("city_zones"))) : t.city_zones;
        const az = fd.get("applied_zones") !== null ? Math.max(0, Number(fd.get("applied_zones"))) : t.applied_zones;
        const zc = fd.get("zones_covered") !== null ? Math.max(0, Number(fd.get("zones_covered"))) : cz + az;
        await sb(`task_errors?task_id=eq.${tid}&is_resolved=eq.false`, { method: "PATCH", body: JSON.stringify({ is_resolved: true, resolved_by: user.id, resolved_at: new Date().toISOString() }) }, accessToken);
        await sb("qa_reviews", { method: "POST", body: JSON.stringify({ task_id: tid, task_file_id: savedQaFile.id, qa_user_id: user.id, decision: "approved", city_zones: cz, applied_zones: az, zones_covered: zc, comments: notes || "QA approved" }) }, accessToken);
        const patch = { handoff_holder: "qa_team_lead", qa_assignee_id: t.qa_assignee_id || user.id, qa_completed_at: new Date().toISOString(), city_zones: cz, applied_zones: az, zones_covered: zc, db_is_qa_mistake: false };
        if (acc !== null && acc !== "") patch.data_accuracy_pct = Math.min(100, Math.max(0, Number(acc)));
        if (notes.trim()) patch.qa_mistakes_notes = notes.trim();
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, accessToken);
        const qLead = t.qa_lead_id
          ? (await sb(`users?id=eq.${t.qa_lead_id}&select=id,name,role`, {}, accessToken))[0]
          : (await sb("users?role=eq.qa_team_lead&is_active=eq.true&select=id,name,role&limit=1", {}, accessToken))[0];
        if (qLead) await logHandoff(tid, t.city_id, user, qLead, "QA Member to QA Lead");
        return jsonRes({ task: res[0], file: savedQaFile });
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/qa-lead-send-admin$/);
      if (m && method === "POST") {
        if (user.role !== "qa_team_lead") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const [tasks, qaFiles, admins] = await Promise.all([
          sb(`update_tasks?id=eq.${tid}`, {}, accessToken),
          sb(`task_files?task_id=eq.${tid}&stage_type=eq.qa_approved&is_latest=eq.true&limit=1`, {}, accessToken),
          sb("users?role=eq.admin&is_active=eq.true&select=id,name,role&limit=1", {}, accessToken),
        ]);
        const cur = tasks[0];
        if (!cur || cur.qa_lead_id !== user.id) return errRes("Task not in your QA queue", 403);
        if (!qaFiles || !qaFiles[0] || !cur.qa_completed_at) return errRes("Cannot send to Admin: QA approval and real QA ZIP required", 400);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "qa_completed", handoff_holder: "admin", db_is_qa_mistake: false }) }, accessToken);
        if (admins[0]) await logHandoff(tid, cur.city_id, user, admins[0], "QA Lead to Admin");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-db-lead$/);
      if (m && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const lid = Number(JSON.parse(init.body || "{}").lead_id);
        const [tasks, leads] = await Promise.all([sb(`update_tasks?id=eq.${tid}`, {}, accessToken), sb(`users?id=eq.${lid}&is_active=eq.true&select=id,name,role,lead_id,is_active`, {}, accessToken)]);
        const cur = tasks[0], lead = leads[0];
        if (!cur || cur.status !== "qa_completed" || cur.db_updated) return errRes("Only pending QA-Completed tasks can be assigned to DB Lead", 400);
        if (!lead || lead.role !== "db_team_lead") return errRes("Invalid Database Team Lead", 400);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ db_lead_id: lid, handoff_holder: "db_team_lead" }) }, accessToken);
        await logHandoff(tid, cur.city_id, user, lead, "Admin to Database Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-db$/);
      if (m && method === "POST") {
        if (user.role !== "db_team_lead") return errRes("Only Database Team Lead can assign DB Members", 403);
        const tid = Number(m[1]);
        const mid = Number(JSON.parse(init.body || "{}").db_assignee_id);
        const [tasks, mems] = await Promise.all([sb(`update_tasks?id=eq.${tid}`, {}, accessToken), sb(`users?id=eq.${mid}&is_active=eq.true&select=id,name,role,lead_id,is_active`, {}, accessToken)]);
        const cur = tasks[0], mem = mems[0];
        if (!cur || cur.db_lead_id !== user.id) return errRes("Task not in your DB queue", 403);
        if (!mem || mem.role !== "db_team" || mem.lead_id !== user.id) return errRes("Member does not belong to your DB team", 403);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ db_assignee_id: mid, handoff_holder: "db_team" }) }, accessToken);
        await logHandoff(tid, cur.city_id, user, mem, "Database Lead to Database Member");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/db-return-qa$/);
      if (m && method === "POST") {
        if (!["admin", "db_team"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const t = (await sb(`update_tasks?id=eq.${tid}`, {}, accessToken))[0];
        if (!t || t.status !== "qa_completed" || t.db_updated) return errRes("Cannot return this task to QA", 400);
        if (user.role === "db_team" && t.db_assignee_id !== user.id) return errRes("Task not assigned to you", 403);
        await sb("task_errors", { method: "POST", body: JSON.stringify({ task_id: tid, city_id: t.city_id, created_by: user.id, target_role: "team_lead_qa", comment: body.comments }) }, accessToken);
        const nextHolder = t.qa_assignee_id ? "team_lead_qa" : "qa_team_lead";
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "ready_for_qa", handoff_holder: nextHolder, qa_completed_at: null, db_notes: body.comments, db_is_qa_mistake: true, qa_accuracy_pct: body.qa_accuracy_pct }) }, accessToken);
        const qTarget = t.qa_assignee_id ? (await sb(`users?id=eq.${t.qa_assignee_id}&select=id,name,role`, {}, accessToken))[0] : (t.qa_lead_id ? (await sb(`users?id=eq.${t.qa_lead_id}&select=id,name,role`, {}, accessToken))[0] : null);
        if (qTarget) await logHandoff(tid, t.city_id, user, qTarget, t.qa_assignee_id ? "Database Member Returned to QA Member" : "Database Member Returned to QA Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/db-confirm$/);
      if (m && method === "POST") {
        if (!["admin", "db_team"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const t = (await sb(`update_tasks?id=eq.${tid}`, {}, accessToken))[0];
        if (!t || t.status !== "qa_completed") return errRes("Only QA Completed tasks can be confirmed", 400);
        if (user.role === "db_team" && t.db_assignee_id !== user.id) return errRes("Task not assigned to you", 403);
        const patch = { db_updated: true, db_updated_by: user.id, db_updated_at: new Date().toISOString(), handoff_holder: "db_team_lead" };
        if (body.notes) patch.db_notes = body.notes;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) }, accessToken);
        const dLead = t.db_lead_id ? (await sb(`users?id=eq.${t.db_lead_id}&select=id,name,role`, {}, accessToken))[0] : (await sb("users?role=eq.db_team_lead&is_active=eq.true&select=id,name,role&limit=1", {}, accessToken))[0];
        if (dLead) await logHandoff(tid, t.city_id, user, dLead, "Database Member to Database Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/db-lead-send-admin$/);
      if (m && method === "POST") {
        if (user.role !== "db_team_lead") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const [tasks, admins] = await Promise.all([sb(`update_tasks?id=eq.${tid}`, {}, accessToken), sb("users?role=eq.admin&is_active=eq.true&select=id,name,role&limit=1", {}, accessToken)]);
        const cur = tasks[0];
        if (!cur || cur.db_lead_id !== user.id) return errRes("Task not in your DB queue", 403);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ handoff_holder: "admin" }) }, accessToken);
        if (admins[0]) await logHandoff(tid, cur.city_id, user, admins[0], "Database Lead to Admin");
        return jsonRes(res[0]);
      }

      // Real Private Storage Download (NO dummy ZIPs ever!)
      m = path.match(/^\/api\/tasks\/(\d+)\/files\/(\d+)\/download$/);
      if (m && method === "GET") {
        const tid = Number(m[1]);
        const fid = Number(m[2]);
        const rows = await sb(`task_files?id=eq.${fid}&task_id=eq.${tid}&select=id,task_id,stage_type,original_folder_name,storage_bucket,storage_path`, {}, accessToken);
        const rec = rows && rows[0];
        if (!rec) return errRes("File not found or access denied", 404);
        // Defense-in-depth authorization check (in addition to Supabase RLS & Storage policies)
        if (user.role !== "admin") {
          const tRows = await sb(`update_tasks?id=eq.${tid}&select=id,status,data_lead_id,data_assignee_id,qa_lead_id,qa_assignee_id,db_lead_id,db_assignee_id`, {}, accessToken);
          const task = tRows && tRows[0];
          if (!task) return errRes("Access denied: task not accessible", 403);
          const r = user.role;
          const uid = user.id;
          const st = rec.stage_type;
          const ok =
            (r === "data_team_lead" && task.data_lead_id === uid && (st === "original_shp" || st === "data_team_submission")) ||
            (r === "data_team" && task.data_assignee_id === uid && st === "original_shp") ||
            (r === "qa_team_lead" && task.qa_lead_id === uid && (st === "data_team_submission" || st === "qa_approved")) ||
            (r === "team_lead_qa" && task.qa_assignee_id === uid && st === "data_team_submission") ||
            (r === "db_team_lead" && task.db_lead_id === uid && task.status === "qa_completed" && st === "qa_approved") ||
            (r === "db_team" && task.db_assignee_id === uid && task.status === "qa_completed" && st === "qa_approved");
          if (!ok) return errRes("Access denied: you are not authorized to download this file", 403);
        }
        const bucket = rec.storage_bucket || SB_BUCKET;
        if (!rec.storage_path || rec.storage_path.startsWith("supabase/") || rec.storage_path.startsWith("data:")) {
          return errRes("Stored file object is unavailable in private Storage. Please re-upload a real ZIP.", 404);
        }
        const dlRes = await origFetch(`${SB_URL}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${encodeObjectPath(rec.storage_path)}`, {
          method: "GET",
          headers: { apikey: SB_ANON_KEY, Authorization: `Bearer ${accessToken}` },
        });
        if (!dlRes.ok) {
          return errRes(`Failed to download file from private Storage (${dlRes.status})`, dlRes.status === 403 ? 403 : 404);
        }
        const bytes = await dlRes.arrayBuffer();
        const fname = sanitizeFilename(rec.original_folder_name, `task_${tid}_package.zip`);
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Disposition": `attachment; filename="${fname.toLowerCase().endsWith(".zip") ? fname : fname + ".zip"}"`,
            "Content-Type": "application/zip",
          },
        });
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/dismiss$/);
      if (m && method === "POST") {
        await sb("task_dismissals", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ user_id: user.id, task_id: Number(m[1]) }) }, accessToken);
        return jsonRes({ ok: true });
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/errors$/);
      if (m && method === "GET") {
        const [errs, users] = await Promise.all([sb(`task_errors?task_id=eq.${Number(m[1])}&order=created_at.desc`, {}, accessToken), sb("users?select=id,name", {}, accessToken)]);
        const umap = Object.fromEntries(users.map((x) => [x.id, x.name]));
        return jsonRes(errs.map((e) => ({ ...e, created_by_name: umap[e.created_by] || "User", resolved_by_name: umap[e.resolved_by] || null })));
      }
      if (m && method === "POST") {
        if (!["admin", "team_lead_qa"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const t = (await sb(`update_tasks?id=eq.${tid}`, {}, accessToken))[0];
        if (!t) return errRes("Task not found", 404);
        const res = await sb("task_errors", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ task_id: tid, city_id: t.city_id, created_by: user.id, target_role: body.target_role || "data_team", comment: body.comment }) }, accessToken);
        return jsonRes(res[0]);
      }
      m = path.match(/^\/api\/tasks\/(\d+)\/errors\/(\d+)\/resolve$/);
      if (m && method === "POST") {
        if (!["admin", "team_lead_qa"].includes(user.role)) return errRes("Forbidden", 403);
        const res = await sb(`task_errors?id=eq.${Number(m[2])}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ is_resolved: true, resolved_by: user.id, resolved_at: new Date().toISOString() }) }, accessToken);
        return jsonRes(res[0]);
      }

      // Dashboard stats & CSV export (Admin only)
      if (path === "/api/dashboard/stats" && method === "GET") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const [allTasks, cities, users, syncLogs] = await Promise.all([
          sb("update_tasks?select=*", {}, accessToken),
          sb("cities?select=*", {}, accessToken),
          sb("users?is_active=eq.true&select=id,name,role", {}, accessToken),
          sb("google_sheet_sync_runs?select=*&order=synced_at.desc&limit=1", {}, accessToken),
        ]);
        const cityMap = Object.fromEntries(cities.map((c) => [c.city_id, c]));
        const targetMonth = monthFilterBounds(u.searchParams.get("period"), u.searchParams.get("reporting_month"));
        const state = (u.searchParams.get("state") || "").trim().toUpperCase();
        const dbUpd = u.searchParams.get("db_updated");
        const tasks = allTasks.filter((t) => {
          const c = cityMap[t.city_id] || {};
          if (targetMonth && t.reporting_month !== targetMonth) return false;
          if (state && toStateCode(c.state) !== state) return false;
          if (dbUpd === "true" && !t.db_updated) return false;
          if (dbUpd === "false" && t.db_updated) return false;
          return true;
        });
        const kpis = {
          total_tasks: tasks.length,
          distinct_cities: new Set(tasks.map((t) => t.city_id)).size,
          shp_received: tasks.filter((t) => t.status === "shp_received").length,
          waiting_for_shp: tasks.filter((t) => t.status === "monthly_required").length,
          in_process: tasks.filter((t) => ["assigned", "in_process"].includes(t.status) && !t.is_on_hold).length,
          at_hold: tasks.filter((t) => t.is_on_hold).length,
          in_qa: tasks.filter((t) => t.status === "ready_for_qa").length,
          ready_for_db: tasks.filter((t) => t.status === "qa_completed" && !t.db_updated).length,
          db_updated: tasks.filter((t) => t.db_updated).length,
          stage_monthly_required: tasks.filter((t) => t.status === "monthly_required").length,
          stage_shp_received: tasks.filter((t) => t.status === "shp_received").length,
          stage_assigned: tasks.filter((t) => t.status === "assigned" && !t.is_on_hold).length,
          stage_in_process: tasks.filter((t) => t.status === "in_process" && !t.is_on_hold).length,
          stage_at_hold: tasks.filter((t) => t.is_on_hold).length,
          stage_ready_for_qa: tasks.filter((t) => t.status === "ready_for_qa").length,
          stage_qa_completed_pending_db: tasks.filter((t) => t.status === "qa_completed" && !t.db_updated).length,
          stage_db_updated: tasks.filter((t) => t.db_updated).length,
        };
        const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null);
        return jsonRes({
          master_cities_count: cities.length,
          kpis,
          data_team_workload: users.filter((x) => x.role === "data_team").map((w) => {
            const wt = tasks.filter((t) => t.data_assignee_id === w.id);
            const done = wt.filter((t) => t.status === "qa_completed");
            const accs = wt.map((t) => t.data_accuracy_pct).filter((v) => v !== null && v !== undefined).map(Number);
            const sumCityZones = done.reduce((s, t) => s + Number(t.city_zones || 0), 0);
            const sumAppliedZones = done.reduce((s, t) => s + Number(t.applied_zones || 0), 0);
            const sumZonesCovered = done.reduce((s, t) => s + Number(t.zones_covered != null ? t.zones_covered : (Number(t.city_zones || 0) + Number(t.applied_zones || 0))), 0);
            return { user_id: w.id, name: w.name, total_assigned: wt.length, in_process: wt.filter((t) => ["assigned", "in_process"].includes(t.status) && !t.is_on_hold).length, at_hold: wt.filter((t) => t.is_on_hold).length, submitted_for_qa: wt.filter((t) => t.status === "ready_for_qa").length, completed: done.length, sum_city_zones: sumCityZones, sum_applied_zones: sumAppliedZones, sum_zones_covered: sumZonesCovered, avg_accuracy_pct: avg(accs), data_mistakes: 0 };
          }),
          qa_team_workload: users.filter((x) => x.role === "team_lead_qa").map((w) => {
            const wt = tasks.filter((t) => t.qa_assignee_id === w.id);
            const done = wt.filter((t) => t.status === "qa_completed");
            const accs = wt.map((t) => t.qa_accuracy_pct).filter((v) => v !== null && v !== undefined).map(Number);
            const sumCityZones = done.reduce((s, t) => s + Number(t.city_zones || 0), 0);
            const sumAppliedZones = done.reduce((s, t) => s + Number(t.applied_zones || 0), 0);
            const sumZonesCovered = done.reduce((s, t) => s + Number(t.zones_covered != null ? t.zones_covered : (Number(t.city_zones || 0) + Number(t.applied_zones || 0))), 0);
            return { user_id: w.id, name: w.name, assigned_for_qa: wt.filter((t) => t.status === "ready_for_qa").length, qa_completed: done.length, sum_city_zones: sumCityZones, sum_applied_zones: sumAppliedZones, sum_zones_covered: sumZonesCovered, qa_returned: 0, qa_mistakes: 0, avg_accuracy_pct: avg(accs) };
          }),
          db_team_workload: users.filter((x) => x.role === "db_team").map((w) => {
            const wt = tasks.filter((t) => t.db_updated_by === w.id || t.db_downloaded_by === w.id);
            return { user_id: w.id, name: w.name, packages_downloaded: wt.filter((t) => t.db_downloaded_by === w.id).length, db_confirmed: wt.filter((t) => t.db_updated && t.db_updated_by === w.id).length, qa_mistakes_flagged: wt.filter((t) => t.db_is_qa_mistake).length };
          }),
          available_months: [...new Set(allTasks.map((t) => t.reporting_month))].sort().reverse(),
          last_sheet_sync: syncLogs && syncLogs[0] ? syncLogs[0] : null,
        });
      }

      if (path === "/api/dashboard/monthly-progress/download" && method === "GET") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const [allTasks, users] = await Promise.all([sb("update_tasks?select=*", {}, accessToken), sb("users?is_active=eq.true&select=id,name,email,role", {}, accessToken)]);
        const headers = ["Role", "Name", "Email", "Total Assigned", "Done"];
        const rows = users.filter((x) => ["data_team", "team_lead_qa"].includes(x.role)).map((w) => {
          const wt = allTasks.filter((t) => (w.role === "data_team" ? t.data_assignee_id : t.qa_assignee_id) === w.id);
          return [w.role, w.name, w.email, wt.length, wt.filter((t) => t.status === "qa_completed").length];
        });
        const esc = (v) => `"${csvSafe(v).replace(/"/g, '""')}"`;
        const csv = "\uFEFF" + [headers, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
        return new Response(csv, { status: 200, headers: { "Content-Type": "text/csv;charset=utf-8;" } });
      }

      if (path === "/api/dashboard/exceptions" && method === "GET") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        return jsonRes(await sb("exceptions_log?resolved=eq.false&order=created_at.desc", {}, accessToken));
      }
      m = path.match(/^\/api\/dashboard\/exceptions\/(\d+)\/resolve$/);
      if (m && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        await sb(`exceptions_log?id=eq.${Number(m[1])}`, { method: "PATCH", body: JSON.stringify({ resolved: true, resolved_by: user.id, resolved_at: new Date().toISOString() }) }, accessToken);
        return jsonRes({ ok: true });
      }

      if (path === "/api/dashboard/sheets/settings") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        if (method === "GET") {
          const rows = await sb("app_settings?select=*", {}, accessToken);
          const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
          return jsonRes({ google_sheet_id: map.google_sheet_id || "", google_sheet_tab: map.google_sheet_tab || "Sheet1", google_sheet_sync_interval_minutes: Number(map.google_sheet_sync_interval_minutes || 30) });
        }
        return errRes("Google Sheets settings require the FastAPI backend with a Service Account JSON key.", 501);
      }
      if (path === "/api/dashboard/sheets/sync-now" && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        return errRes("Google Sheets sync requires the FastAPI backend with a Service Account JSON key.", 501);
      }

      // Monthly CSV import (duplicate-safe)
      if (path === "/api/imports/monthly-csv" && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const fd = init.body;
        const month = String(fd.get("reporting_month") || "").trim();
        if (!MONTH_RE.test(month)) return errRes("reporting_month must be a valid YYYY-MM value", 400);
        const parsed = parseCsv(await fd.get("file").text());
        const [cities, existingTasks] = await Promise.all([
          sb("cities?select=city_id", {}, accessToken),
          sb(`update_tasks?reporting_month=eq.${encodeURIComponent(month)}&select=city_id`, {}, accessToken),
        ]);
        const validCities = new Set(cities.map((c) => String(c.city_id)));
        const existingSet = new Set(existingTasks.map((t) => String(t.city_id)));
        const imp = (await sb("monthly_imports", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ reporting_month: month, source_filename: fd.get("file").name, uploaded_by: user.id, total_rows: parsed.length }) }, accessToken))[0];
        let created = 0, skipped = 0, flagged = 0;
        for (const r of parsed) {
          const cid = String(r["city id"] || r["city_id"] || r["cityid"] || r["id"] || "").trim();
          if (!cid) { flagged++; continue; }
          if (!validCities.has(cid)) {
            flagged++;
            await sb("exceptions_log", { method: "POST", body: JSON.stringify({ source_type: "monthly_csv", reference_id: String(imp.id), raw_identifier: cid, error_reason: "city_id_not_in_master" }) }, accessToken);
            continue;
          }
          if (existingSet.has(cid)) { skipped++; continue; }
          await sb("update_tasks", { method: "POST", body: JSON.stringify({ city_id: cid, import_id: imp.id, reporting_month: month, status: "monthly_required", handoff_holder: "admin" }) }, accessToken);
          existingSet.add(cid);
          created++;
        }
        return jsonRes({ tasks_created: created, valid_tasks_created: created, skipped_duplicates: skipped, flagged_count: flagged });
      }

      // Original SHP ZIP package upload — validates & stores REAL ZIP bytes in private Supabase Storage!
      if (path === "/api/imports/shp-package" && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const fd = init.body;
        const zipBlob = fd.get("file");
        const validated = await validateZipBlob(zipBlob);
        const byFolder = {};
        for (const entryPath of validated.manifest) {
          const parts = entryPath.split("/").filter(Boolean);
          const lowerParts = parts.map((p) => p.toLowerCase());
          const cityIdx = parts.findIndex((p) => /^[a-z]{2}_[a-z0-9_]+$/i.test(p));
          if (cityIdx === -1) continue;
          const folderKey = parts[cityIdx];
          if (!byFolder[folderKey]) byFolder[folderKey] = { hasShp: false, hasGeom: false, hasZones: false, entries: [] };
          byFolder[folderKey].entries.push(entryPath);
          if (lowerParts[lowerParts.length - 1].endsWith(".shp")) byFolder[folderKey].hasShp = true;
          if (lowerParts.some((p) => p.includes("geom"))) byFolder[folderKey].hasGeom = true;
          if (lowerParts.some((p) => p.includes("zone"))) byFolder[folderKey].hasZones = true;
        }
        if (!Object.keys(byFolder).length && validated.manifest.some((p) => p.toLowerCase().endsWith(".rar"))) {
          return errRes("This ZIP contains a .rar archive inside it. Extract the .rar first, then zip the extracted folders.", 400);
        }

        const [cities, tasks] = await Promise.all([
          sb("cities?select=city_id,city_name,state", {}, accessToken),
          sb("update_tasks?select=id,city_id,status,db_updated,change_type&order=id.desc", {}, accessToken),
        ]);
        const matched = [], flagged = [];
        const logExc = async (folderKey, reason, refId = null) => {
          flagged.push(folderKey);
          await sb("exceptions_log", { method: "POST", body: JSON.stringify({ source_type: "shp_folder_scan", reference_id: refId, raw_identifier: folderKey, error_reason: reason }) }, accessToken);
        };
        const entries = Object.entries(byFolder);
        let doneIdx = 0;
        for (const [folderKey, info] of entries) {
          doneIdx++;
          if (typeof window.__onUploadProgress === "function") {
            const pct = Math.round(((doneIdx - 1) / Math.max(1, entries.length)) * 100);
            window.__onUploadProgress(pct, doneIdx - 1, entries.length, `Uploading... ${pct}% (${folderKey} — ${doneIdx}/${entries.length})`);
          }
          if (!info.hasShp) { await logExc(folderKey, "missing_shp_file"); continue; }
          const segs = folderKey.split("_");
          const st = segs[0].toUpperCase();
          const cname = normName(segs.slice(1).join(" "));
          const matchingCities = cities.filter((c) => toStateCode(c.state) === st && normName(c.city_name) === cname);
          if (!matchingCities.length) { await logExc(folderKey, "unmatched_city_folder"); continue; }
          const openTask = tasks.find((t) => matchingCities.some((c) => c.city_id === t.city_id) && !t.db_updated);
          if (!openTask) { await logExc(folderKey, "no_open_task_for_city", matchingCities[0].city_id); continue; }

          const cityZipBlob = buildCitySubZipBlob(validated.buf, new Set(info.entries));
          const saved = await saveRealTaskZip({
            taskId: openTask.id,
            stageType: "original_shp",
            originalName: `${folderKey}.zip`,
            zipBlob: cityZipBlob,
            uploadedBy: user.id,
            accessToken,
          });
          const changeType = info.hasGeom && info.hasZones ? "Geom & Zones" : info.hasGeom ? "Geom" : info.hasZones ? "Zones" : openTask.change_type;
          const patch = { shp_received_at: new Date().toISOString() };
          if (openTask.status === "monthly_required") patch.status = "shp_received";
          if (changeType) patch.change_type = changeType;
          await sb(`update_tasks?id=eq.${openTask.id}`, { method: "PATCH", body: JSON.stringify(patch) }, accessToken);
          matched.push({ folder: folderKey, task_id: openTask.id, file_id: saved.id, sha256: saved.sha256_hash, change_type: changeType || null });
        }
        return jsonRes({ matched, flagged, skipped_duplicates: [] });
      }

      // Unknown API routes must return 404 — never fake { ok: true }
      return errRes(`API endpoint not found: ${method} ${path}`, 404);
    } catch (e) {
      return errRes(e.message || "Request failed", e.status || 500);
    }
  };
})();
