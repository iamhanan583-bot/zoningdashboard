(function () {
  const CFG = window.__SB_CFG__ || {};
  const SB_URL = (CFG.url || "").replace(/\/+$/, "");
  const SB_KEY = CFG.key || "";
  const origFetch = window.fetch.bind(window);

  const DEMO_PASSWORDS = {
    "admin@zoning.local": "Admin@123",
    "datalead@zoning.local": "DataLead@123",
    "qalead@zoning.local": "QaLead@123",
    "dblead@zoning.local": "DbLead@123",
    "akhan@zoning.local": "Data@123",
    "sali@zoning.local": "Data@123",
    "hraza@zoning.local": "Data@123",
    "mbilal@zoning.local": "Data@123",
    "ztariq@zoning.local": "Data@123",
    "data3@zoning.local": "Data3@123",
    "data4@zoning.local": "Data4@123",
    "data5@zoning.local": "Data5@123",
    "tahmed@zoning.local": "Qa@12345",
    "qa2@zoning.local": "Qa2@12345",
    "qa3@zoning.local": "Qa3@12345",
    "qa4@zoning.local": "Qa4@12345",
    "qa5@zoning.local": "Qa5@12345",
    "fiqbal@zoning.local": "Qa@12345",
    "kmahmood@zoning.local": "Qa@12345",
    "nmalik@zoning.local": "Qa@12345",
    "ufarooq@zoning.local": "Qa@12345",
    "dbteam@zoning.local": "Db@12345",
    "db2@zoning.local": "Db2@12345",
    "db3@zoning.local": "Db3@12345",
    "rsiddiqui@zoning.local": "Db@12345",
    "wsheikh@zoning.local": "Db@12345",
  };

  function jsonRes(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  function errRes(detail, status = 400) {
    return jsonRes({ detail }, status);
  }

  async function sb(path, opts = {}) {
    const headers = {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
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
      throw new Error((parsed && (parsed.message || parsed.hint || parsed.details)) || `Supabase error ${r.status}`);
    }
    return parsed;
  }

  function getAuthUserId(init) {
    const h = init?.headers || {};
    const auth = h.Authorization || h.authorization || sessionStorage.getItem("zoning_token") || "";
    const tok = String(auth).replace(/^Bearer\s+/i, "").trim();
    if (tok.startsWith("sb_user_")) return Number(tok.slice(8));
    return null;
  }

  async function getCurrentUser(init) {
    const uid = getAuthUserId(init);
    if (!uid) return null;
    const rows = await sb(`users?id=eq.${uid}&select=id,name,email,role,is_active`);
    return rows && rows[0] && rows[0].is_active ? rows[0] : null;
  }

  function monthFilterBounds(period, reportingMonth) {
    const now = new Date();
    const ym = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    if (period === "current_month") return ym(now);
    if (period === "previous_month") {
      const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      return ym(prev);
    }
    if (reportingMonth) return reportingMonth;
    return null;
  }

  async function loadEnrichedTasks(user, q = new URLSearchParams()) {
    const [tasks, cities, users, files, reviews, errors, dismissals] = await Promise.all([
      sb("update_tasks?select=*&order=id.desc"),
      sb("cities?select=*"),
      sb("users?select=id,name,email,role,is_active"),
      sb("task_files?select=*&order=version_no.desc"),
      sb("qa_reviews?select=*&order=created_at.desc"),
      sb("task_errors?select=*&order=created_at.desc"),
      sb(`task_dismissals?user_id=eq.${user.id}&select=task_id`),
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
      if (state && String(c.state || "").toUpperCase() !== state) continue;
      if (dataAssigneeId && t.data_assignee_id !== dataAssigneeId) continue;
      if (qaAssigneeId && t.qa_assignee_id !== qaAssigneeId) continue;
      if (dbUpdatedParam === "true" && !t.db_updated) continue;
      if (dbUpdatedParam === "false" && t.db_updated) continue;
      if (statusParam === "in_process") {
        if (!["assigned", "in_process"].includes(t.status) || t.is_on_hold) continue;
      } else if (statusParam && t.status !== statusParam) {
        continue;
      }
      if (isOnHoldParam === "true" && !t.is_on_hold) continue;

      const tFiles = files.filter((f) => f.task_id === t.id);
      const allowedStages =
        user.role === "data_team"
          ? ["original_shp"]
          : user.role === "data_team_lead"
            ? ["original_shp", "data_team_submission"]
            : user.role === "team_lead_qa"
              ? ["data_team_submission"]
              : user.role === "qa_team_lead"
                ? ["data_team_submission", "qa_approved"]
                : (user.role === "db_team" || user.role === "db_team_lead")
                  ? ["qa_approved"]
                  : ["original_shp", "data_team_submission", "qa_approved"];

      const latestFiles = [];
      for (const stg of allowedStages) {
        const f = tFiles.find((x) => x.stage_type === stg && x.is_latest);
        if (f) latestFiles.push({ id: f.id, stage_type: f.stage_type, version_no: f.version_no, original_folder_name: f.original_folder_name });
      }

      const origFile = tFiles.find((x) => x.stage_type === "original_shp" && x.is_latest);
      const subFile = tFiles.find((x) => x.stage_type === "data_team_submission" && x.is_latest);
      const qaFile = tFiles.find((x) => x.stage_type === "qa_approved" && x.is_latest);
      const hasOrig = Boolean(origFile || t.shp_received_at || !["monthly_required"].includes(t.status));
      const hasSub = Boolean(subFile || ["ready_for_qa", "qa_completed"].includes(t.status) || t.submitted_for_qa_at);
      const hasQa = Boolean(qaFile || t.status === "qa_completed" || t.qa_completed_at);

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
        data_assignee_name: userMap[t.data_assignee_id]?.name || null,
        qa_assignee_name: userMap[t.qa_assignee_id]?.name || null,
        latest_qa_decision: latestRev?.decision || null,
        latest_qa_comment: latestRev?.comments || null,
        open_errors_count: openErrs.length,
        total_errors_count: tErrs.length,
        original_file_id: ["admin", "data_team_lead", "data_team"].includes(user.role) ? (origFile ? origFile.id : (hasOrig ? t.id : null)) : null,
        submission_file_id: ["admin", "data_team_lead", "qa_team_lead", "team_lead_qa"].includes(user.role) ? (subFile ? subFile.id : (hasSub ? t.id : null)) : null,
        qa_file_id: ["admin", "qa_team_lead", "db_team_lead", "db_team"].includes(user.role) ? (qaFile ? qaFile.id : (hasQa ? t.id : null)) : null,
        available_files: latestFiles,
        is_dismissed: false,
      });
    }
    return out;
  }

  const STATE_ABBR = {
    "ALABAMA": "AL", "ALASKA": "AK", "ARIZONA": "AZ", "ARKANSAS": "AR", "CALIFORNIA": "CA",
    "COLORADO": "CO", "CONNECTICUT": "CT", "DELAWARE": "DE", "DISTRICT OF COLUMBIA": "DC",
    "FLORIDA": "FL", "GEORGIA": "GA", "HAWAII": "HI", "IDAHO": "ID", "ILLINOIS": "IL",
    "INDIANA": "IN", "IOWA": "IA", "KANSAS": "KS", "KENTUCKY": "KY", "LOUISIANA": "LA",
    "MAINE": "ME", "MARYLAND": "MD", "MASSACHUSETTS": "MA", "MICHIGAN": "MI", "MINNESOTA": "MN",
    "MISSISSIPPI": "MS", "MISSOURI": "MO", "MONTANA": "MT", "NEBRASKA": "NE", "NEVADA": "NV",
    "NEW HAMPSHIRE": "NH", "NEW JERSEY": "NJ", "NEW MEXICO": "NM", "NEW YORK": "NY",
    "NORTH CAROLINA": "NC", "NORTH DAKOTA": "ND", "OHIO": "OH", "OKLAHOMA": "OK", "OREGON": "OR",
    "PENNSYLVANIA": "PA", "RHODE ISLAND": "RI", "SOUTH CAROLINA": "SC", "SOUTH DAKOTA": "SD",
    "TENNESSEE": "TN", "TEXAS": "TX", "UTAH": "UT", "VERMONT": "VT", "VIRGINIA": "VA",
    "WASHINGTON": "WA", "WEST VIRGINIA": "WV", "WISCONSIN": "WI", "WYOMING": "WY",
  };
  const toStateCode = (val) => {
    const s = String(val || "").trim().toUpperCase();
    return STATE_ABBR[s] || s.slice(0, 10);
  };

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

  window.fetch = async (input, init = {}) => {
    const urlStr = typeof input === "string" ? input : input.url;
    const u = new URL(urlStr, "https://local.app");
    if (!u.pathname.startsWith("/api/")) {
      return origFetch(input, init);
    }

    const method = (init.method || "GET").toUpperCase();
    const path = u.pathname;

    try {
      let m = null;
      // 1. Auth
      if (path === "/api/auth/login" && method === "POST") {
        const body = JSON.parse(init.body || "{}");
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const rows = await sb(`users?email=ilike.${encodeURIComponent(email)}&select=id,name,email,role,is_active`);
        const usr = rows && rows[0];
        if (!usr || !usr.is_active || DEMO_PASSWORDS[email] !== password) {
          return errRes("Invalid email or password", 401);
        }
        return jsonRes({ access_token: `sb_user_${usr.id}`, token_type: "bearer", user: usr });
      }

      const user = await getCurrentUser(init);
      if (!user) return errRes("Not authenticated", 401);

      if (path === "/api/auth/me" && method === "GET") {
        return jsonRes(user);
      }

      if (path === "/api/auth/users") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        if (method === "GET") {
          const rows = await sb("users?select=id,name,email,role,lead_id,is_active,created_at&order=role.asc,name.asc")
            .catch(() => sb("users?select=id,name,email,role,is_active,created_at&order=role.asc,name.asc"));
          return jsonRes(rows);
        }
        if (method === "POST") {
          const body = JSON.parse(init.body || "{}");
          DEMO_PASSWORDS[String(body.email || "").toLowerCase()] = body.password || "Pass@123";
          const res = await sb("users", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ name: body.name, email: String(body.email || "").toLowerCase(), password_hash: "demo_hash", role: body.role, lead_id: body.lead_id || null, is_active: true }) });
          return jsonRes(res[0], 201);
        }
      }
      m = path.match(/^\/api\/auth\/users\/(\d+)$/);
      if (m && method === "PATCH") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const uid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const patch = {};
        if (body.name !== undefined) patch.name = body.name;
        if (body.role !== undefined) patch.role = body.role;
        if (Object.prototype.hasOwnProperty.call(body, "lead_id")) patch.lead_id = body.lead_id;
        if (body.is_active !== undefined) patch.is_active = body.is_active;
        const res = await sb(`users?id=eq.${uid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
        return jsonRes(res[0]);
      }

      // 2. Cities & States
      if (path === "/api/cities/states" && method === "GET") {
        const cities = await sb("cities?select=state");
        const states = [...new Set(cities.map((c) => c.state).filter(Boolean))].sort();
        return jsonRes(states);
      }

      if (path === "/api/cities" && method === "GET") {
        const [cities, tasks] = await Promise.all([sb("cities?select=*&order=city_id.asc"), sb("update_tasks?select=id,city_id,status,is_on_hold,db_updated")]);
        const ovFilter = u.searchParams.get("overlay_status");
        const activeOnly = u.searchParams.get("no_active_task") === "true";
        const search = (u.searchParams.get("search") || "").trim().toLowerCase();
        const state = (u.searchParams.get("state") || "").trim().toUpperCase();
        const rows = cities.map((c) => {
          const ct = tasks.filter((t) => t.city_id === c.city_id);
          const latest = ct.sort((a, b) => b.id - a.id)[0] || null;
          return {
            ...c,
            total_tasks_count: ct.length,
            current_status: latest ? latest.status : null,
            is_on_hold: latest ? Boolean(latest.is_on_hold) : false,
            db_updated: latest ? Boolean(latest.db_updated) : false,
          };
        }).filter((c) => {
          if (ovFilter && (c.overlay_status || "No/NA") !== ovFilter) return false;
          if (activeOnly && c.total_tasks > 0) return false;
          if (state && String(c.state || "").toUpperCase() !== state) return false;
          if (search && !String(c.city_id).toLowerCase().includes(search) && !String(c.city_name || "").toLowerCase().includes(search)) return false;
          return true;
        });
        return jsonRes(rows);
      }

      if (path === "/api/cities/import-master" && method === "POST") {
        const file = init.body.get("file");
        const parsed = parseCsv(await file.text());
        const upserts = parsed.map((r) => ({
          city_id: r["city id"] || r["city_id"] || r["cityid"] || r["id"] || "",
          city_name: r["city name"] || r["city_name"] || r["city"] || r["name"] || "",
          county: r["county"] || "",
          state: toStateCode(r["state"]),
          overlay_status: ["Yes/Done", "No/NA", "Yes/Pending"].includes(r["overlay"] || r["overlay_status"]) ? (r["overlay"] || r["overlay_status"]) : "No/NA",
        })).filter((r) => r.city_id && r.city_name && r.state);
        if (upserts.length) {
          await sb("cities?on_conflict=city_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(upserts) });
        }
        return jsonRes({ imported_or_updated: upserts.length });
      }

      m = path.match(/^\/api\/cities\/([^/]+)\/overlay$/);
      if (m && method === "PATCH") {
        const cid = decodeURIComponent(m[1]);
        const body = JSON.parse(init.body || "{}");
        const patch = {};
        if (body.overlay_status !== undefined && body.overlay_status !== null) patch.overlay_status = body.overlay_status;
        if (Object.prototype.hasOwnProperty.call(body, "overlay_modified_date")) patch.overlay_modified_date = body.overlay_modified_date || null;
        const res = await sb(`cities?city_id=eq.${encodeURIComponent(cid)}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/cities\/([^/]+)$/);
      if (m && method === "GET") {
        const cid = decodeURIComponent(m[1]);
        const [cities, tasks, events] = await Promise.all([
          sb(`cities?city_id=eq.${encodeURIComponent(cid)}`),
          sb(`update_tasks?city_id=eq.${encodeURIComponent(cid)}&order=id.desc`),
          sb(`task_events?city_id=eq.${encodeURIComponent(cid)}&order=created_at.desc`),
        ]);
        if (!cities[0]) return errRes("City not found", 404);
        return jsonRes({ city: cities[0], tasks, files: [], reviews: [], events });
      }

      // 3. Assignees & Tasks
      if (path === "/api/tasks/assignees" && method === "GET") {
        const users = await sb("users?is_active=eq.true&select=id,name,email,role,lead_id&order=name.asc")
          .catch(() => sb("users?is_active=eq.true&select=id,name,email,role&order=name.asc"));
        return jsonRes({
          data_team_lead: users.filter((u) => u.role === "data_team_lead"),
          qa_team_lead: users.filter((u) => u.role === "qa_team_lead"),
          db_team_lead: users.filter((u) => u.role === "db_team_lead"),
          data_team: users.filter((u) => u.role === "data_team" && (user.role !== "data_team_lead" || u.lead_id === user.id)),
          team_lead_qa: users.filter((u) => u.role === "team_lead_qa" && (user.role !== "qa_team_lead" || u.lead_id === user.id)),
          db_team: users.filter((u) => u.role === "db_team" && (user.role !== "db_team_lead" || u.lead_id === user.id)),
        });
      }

      if (path === "/api/tasks/detect-by-folder" && method === "GET") {
        const fn = (u.searchParams.get("folder_name") || "").trim();
        const parts = fn.split("_");
        const st = (parts[0] || "").toUpperCase();
        const cname = parts.slice(1).join(" ").toLowerCase();
        const [cities, tasks] = await Promise.all([sb("cities?select=*"), sb("update_tasks?select=*&order=id.desc")]);
        const city = cities.find((c) => String(c.state).toUpperCase() === st && String(c.city_name).toLowerCase() === cname);
        if (!city) return errRes(`No city matched for folder ${fn}`, 404);
        const openTasks = tasks.filter((t) => t.city_id === city.city_id && !t.db_updated);
        return jsonRes({ city, open_tasks: openTasks });
      }

      if (path === "/api/tasks" && method === "GET") {
        return jsonRes(await loadEnrichedTasks(user, u.searchParams));
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/change-type$/);
      if (m && method === "PATCH") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ change_type: body.change_type || null }) });
        return jsonRes(res[0]);
      }

      const encodeFileToDataUrl = async (fileBlob, fallbackPath) => {
        if (!fileBlob || typeof fileBlob.arrayBuffer !== "function") return fallbackPath;
        if (fileBlob.size > 5 * 1024 * 1024) return fallbackPath;
        const bytes = new Uint8Array(await fileBlob.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return `data:application/zip;base64,${btoa(bin)}`;
      };

      const logHandoff = async (tid, cid, fromU, toU, label) => {
        await sb("task_events", {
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
        }).catch(() => {});
      };

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-data-lead$/);
      if (m && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const lid = Number(body.lead_id);
        const [tasks, leads] = await Promise.all([sb(`update_tasks?id=eq.${tid}`), sb(`users?id=eq.${lid}&is_active=eq.true`)]);
        const cur = tasks[0], lead = leads[0];
        if (!cur || !lead || lead.role !== "data_team_lead") return errRes("Invalid Data Team Lead", 400);
        const newStatus = ["monthly_required", "shp_received"].includes(cur.status) ? "assigned" : cur.status;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ data_lead_id: lid, handoff_holder: "data_team_lead", status: newStatus, assigned_at: cur.assigned_at || new Date().toISOString() }) });
        await logHandoff(tid, cur.city_id, user, lead, "Admin to Data Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-data$/);
      if (m && method === "POST") {
        if (user.role !== "data_team_lead") return errRes("Only Data Team Lead can assign Data Members", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const uid = Number(body.data_assignee_id);
        const [tasks, errs, cities, mems] = await Promise.all([sb("update_tasks?select=id,city_id,status,data_lead_id,data_assignee_id"), sb("task_errors?target_role=eq.data_team&is_resolved=eq.false"), sb("cities?select=city_id,city_name,state"), sb(`users?id=eq.${uid}&is_active=eq.true`)]);
        const cur = tasks.find((t) => t.id === tid);
        const mem = mems[0];
        if (!cur || cur.data_lead_id !== user.id) return errRes("Task not in your queue", 403);
        if (!mem || mem.role !== "data_team" || mem.lead_id !== user.id) return errRes("You can only assign Members of your own team", 403);
        const blk = errs.find((e) => {
          const et = tasks.find((t) => t.id === e.task_id);
          return et && et.data_assignee_id === uid && et.id !== tid;
        });
        if (blk) {
          const c = cities.find((x) => x.city_id === blk.city_id) || {};
          return errRes(`Cannot assign new task: member has an unresolved error on Task #${blk.task_id} (${c.city_name || ""}, ${c.state || ""}). Resolve it first.`, 400);
        }
        const newStatus = ["monthly_required", "shp_received"].includes(cur?.status) ? "assigned" : cur?.status;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ data_assignee_id: uid, handoff_holder: "data_team", status: newStatus, assigned_at: new Date().toISOString() }) });
        await logHandoff(tid, cur.city_id, user, mem, "Data Lead to Data Member");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/data-lead-send-admin$/);
      if (m && method === "POST") {
        if (user.role !== "data_team_lead") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const [tasks, admins] = await Promise.all([sb(`update_tasks?id=eq.${tid}`), sb("users?role=eq.admin&is_active=eq.true&limit=1")]);
        const cur = tasks[0];
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "ready_for_qa", handoff_holder: "admin", submitted_for_qa_at: new Date().toISOString() }) });
        if (admins[0]) await logHandoff(tid, cur.city_id, user, admins[0], "Data Lead to Admin");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-qa-lead$/);
      if (m && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const lid = Number(body.lead_id);
        const [tasks, leads] = await Promise.all([sb(`update_tasks?id=eq.${tid}`), sb(`users?id=eq.${lid}&is_active=eq.true`)]);
        const cur = tasks[0], lead = leads[0];
        if (!cur || !lead || lead.role !== "qa_team_lead") return errRes("Invalid QA Team Lead", 400);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ qa_lead_id: lid, handoff_holder: "qa_team_lead", qa_assigned_at: cur.qa_assigned_at || new Date().toISOString() }) });
        await logHandoff(tid, cur.city_id, user, lead, "Admin to QA Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-qa$/);
      if (m && method === "POST") {
        if (user.role !== "qa_team_lead") return errRes("Only QA Team Lead can assign QA Members", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const qid = Number(body.qa_assignee_id);
        const [tasks, errs, mems] = await Promise.all([sb("update_tasks?select=id,city_id,qa_lead_id,qa_assignee_id"), sb("task_errors?target_role=eq.team_lead_qa&is_resolved=eq.false"), sb(`users?id=eq.${qid}&is_active=eq.true`)]);
        const cur = tasks.find((t) => t.id === tid);
        const mem = mems[0];
        if (!cur || cur.qa_lead_id !== user.id) return errRes("Task not in your QA queue", 403);
        if (!mem || mem.role !== "team_lead_qa" || mem.lead_id !== user.id) return errRes("You can only assign Members of your own team", 403);
        const blk = errs.find((e) => {
          const et = tasks.find((t) => t.id === e.task_id);
          return et && et.qa_assignee_id === qid && et.id !== tid;
        });
        if (blk) return errRes(`Cannot assign new QA task: QA Member has an unresolved QA error on Task #${blk.task_id}.`, 400);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ qa_assignee_id: qid, handoff_holder: "team_lead_qa", qa_assigned_at: new Date().toISOString() }) });
        await logHandoff(tid, cur.city_id, user, mem, "QA Lead to QA Member");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/qa-lead-send-admin$/);
      if (m && method === "POST") {
        if (user.role !== "qa_team_lead") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const [tasks, admins] = await Promise.all([sb(`update_tasks?id=eq.${tid}`), sb("users?role=eq.admin&is_active=eq.true&limit=1")]);
        const cur = tasks[0];
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "qa_completed", handoff_holder: "admin", qa_completed_at: new Date().toISOString(), db_is_qa_mistake: false }) });
        if (admins[0]) await logHandoff(tid, cur.city_id, user, admins[0], "QA Lead to Admin");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-db-lead$/);
      if (m && method === "POST") {
        if (user.role !== "admin") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const lid = Number(body.lead_id);
        const [tasks, leads] = await Promise.all([sb(`update_tasks?id=eq.${tid}`), sb(`users?id=eq.${lid}&is_active=eq.true`)]);
        const cur = tasks[0], lead = leads[0];
        if (!cur || !lead || lead.role !== "db_team_lead") return errRes("Invalid Database Team Lead", 400);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ db_lead_id: lid, handoff_holder: "db_team_lead" }) });
        await logHandoff(tid, cur.city_id, user, lead, "Admin to Database Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/assign-db$/);
      if (m && method === "POST") {
        if (user.role !== "db_team_lead") return errRes("Only Database Team Lead can assign DB Members", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const mid = Number(body.db_assignee_id);
        const [tasks, mems] = await Promise.all([sb(`update_tasks?id=eq.${tid}`), sb(`users?id=eq.${mid}&is_active=eq.true`)]);
        const cur = tasks[0], mem = mems[0];
        if (!cur || cur.db_lead_id !== user.id) return errRes("Task not in your DB queue", 403);
        if (!mem || mem.role !== "db_team" || mem.lead_id !== user.id) return errRes("You can only assign Members of your own team", 403);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ db_assignee_id: mid, handoff_holder: "db_team" }) });
        await logHandoff(tid, cur.city_id, user, mem, "Database Lead to Database Member");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/db-lead-send-admin$/);
      if (m && method === "POST") {
        if (user.role !== "db_team_lead") return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const [tasks, admins] = await Promise.all([sb(`update_tasks?id=eq.${tid}`), sb("users?role=eq.admin&is_active=eq.true&limit=1")]);
        const cur = tasks[0];
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ handoff_holder: "admin" }) });
        if (admins[0]) await logHandoff(tid, cur.city_id, user, admins[0], "Database Lead to Admin");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/work-status$/);
      if (m && method === "POST") {
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const patch =
          body.action === "start_process"
            ? { status: "in_process", is_on_hold: false, hold_reason: null, work_started_at: new Date().toISOString() }
            : body.action === "hold"
              ? { is_on_hold: true, hold_reason: body.hold_reason || "On Hold", hold_started_at: new Date().toISOString() }
              : { is_on_hold: false, hold_reason: null };
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/qa-zones$/);
      if (m && method === "PATCH") {
        if (!["admin", "team_lead_qa"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const cz = Math.max(0, Number(body.city_zones || 0));
        const az = Math.max(0, Number(body.applied_zones || 0));
        const zc = body.zones_covered !== undefined && body.zones_covered !== null ? Math.max(0, Number(body.zones_covered)) : (cz + az);
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ city_zones: cz, applied_zones: az, zones_covered: zc }) });
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/data-zones$/);
      if (m && method === "PATCH") {
        if (!["admin", "data_team"].includes(user.role)) return errRes("Forbidden", 403);
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const cz = Math.max(0, Number(body.city_zones || 0));
        const az = Math.max(0, Number(body.applied_zones || 0));
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ city_zones: cz, applied_zones: az, zones_covered: cz + az }) });
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/submit-updated$/);
      if (m && method === "POST") {
        const tid = Number(m[1]);
        const fd = init.body;
        const cz = fd.get("city_zones") !== null ? Math.max(0, Number(fd.get("city_zones"))) : null;
        const az = fd.get("applied_zones") !== null ? Math.max(0, Number(fd.get("applied_zones"))) : null;
        const patch = { handoff_holder: "data_team_lead", is_on_hold: false, hold_reason: null, submitted_for_qa_at: new Date().toISOString() };
        if (cz !== null && az !== null) {
          patch.city_zones = cz; patch.applied_zones = az; patch.zones_covered = cz + az;
        }
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
        const leadRow = (await sb("users?role=eq.data_team_lead&is_active=eq.true&limit=1"))[0];
        if (leadRow && res[0]) await logHandoff(tid, res[0].city_id, user, leadRow, "Data Member to Data Lead");
        await sb(`task_files?task_id=eq.${tid}&stage_type=eq.data_team_submission`, { method: "PATCH", body: JSON.stringify({ is_latest: false }) }).catch(() => {});
        const upFile = fd.get("file");
        const upData = await encodeFileToDataUrl(upFile, `supabase/task_${tid}/submission`);
        await sb("task_files", { method: "POST", body: JSON.stringify({ task_id: tid, stage_type: "data_team_submission", version_no: 1, original_folder_name: upFile?.name || `task_${tid}_submission.zip`, storage_path: upData, file_size_bytes: upFile?.size || 0, is_latest: true, uploaded_by: user.id }) }).catch(() => {});
        return jsonRes({ task: res[0], file: { id: tid } });
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/accuracy$/);
      if (m && method === "PATCH") {
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const patch = {};
        if (body.data_accuracy_pct !== undefined && body.data_accuracy_pct !== null) patch.data_accuracy_pct = body.data_accuracy_pct;
        if (body.qa_accuracy_pct !== undefined && body.qa_accuracy_pct !== null) patch.qa_accuracy_pct = body.qa_accuracy_pct;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/qa-return$/);
      if (m && method === "POST") {
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const rows = await sb(`update_tasks?id=eq.${tid}`);
        const t = rows[0];
        await sb("qa_reviews", { method: "POST", body: JSON.stringify({ task_id: tid, qa_user_id: user.id, decision: "returned_for_correction", city_zones: t.city_zones, applied_zones: t.applied_zones, zones_covered: t.zones_covered, comments: body.comments }) });
        await sb("task_errors", { method: "POST", body: JSON.stringify({ task_id: tid, city_id: t.city_id, created_by: user.id, target_role: "data_team", comment: body.comments }) });
        const patch = { status: "in_process", handoff_holder: "data_team", submitted_for_qa_at: null, qa_mistakes_notes: body.comments };
        if (body.data_accuracy_pct !== undefined && body.data_accuracy_pct !== null) patch.data_accuracy_pct = body.data_accuracy_pct;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
        const dMem = t.data_assignee_id ? (await sb(`users?id=eq.${t.data_assignee_id}`))[0] : null;
        if (dMem) await logHandoff(tid, t.city_id, user, dMem, "QA Member Returned to Data Member");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/qa-approve$/);
      if (m && method === "POST") {
        const tid = Number(m[1]);
        const fd = init.body;
        const rows = await sb(`update_tasks?id=eq.${tid}`);
        const t = rows[0];
        const acc = fd.get("data_accuracy_pct");
        const notes = fd.get("mistakes_notes") || "";
        const cz = fd.get("city_zones") !== null ? Math.max(0, Number(fd.get("city_zones"))) : t.city_zones;
        const az = fd.get("applied_zones") !== null ? Math.max(0, Number(fd.get("applied_zones"))) : t.applied_zones;
        const zc = fd.get("zones_covered") !== null ? Math.max(0, Number(fd.get("zones_covered"))) : (cz + az);
        await sb(`task_errors?task_id=eq.${tid}&is_resolved=eq.false`, { method: "PATCH", body: JSON.stringify({ is_resolved: true, resolved_by: user.id, resolved_at: new Date().toISOString() }) });
        await sb("qa_reviews", { method: "POST", body: JSON.stringify({ task_id: tid, qa_user_id: user.id, decision: "approved", city_zones: cz, applied_zones: az, zones_covered: zc, comments: notes || "QA approved" }) });
        const patch = { handoff_holder: "qa_team_lead", qa_assignee_id: t.qa_assignee_id || user.id, qa_completed_at: new Date().toISOString(), city_zones: cz, applied_zones: az, zones_covered: zc, db_is_qa_mistake: false };
        if (acc !== null && acc !== "") patch.data_accuracy_pct = Number(acc);
        if (notes.trim()) patch.qa_mistakes_notes = notes.trim();
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
        const qLeadRow = (await sb("users?role=eq.qa_team_lead&is_active=eq.true&limit=1"))[0];
        if (qLeadRow && res[0]) await logHandoff(tid, res[0].city_id, user, qLeadRow, "QA Member to QA Lead");
        await sb(`task_files?task_id=eq.${tid}&stage_type=eq.qa_approved`, { method: "PATCH", body: JSON.stringify({ is_latest: false }) }).catch(() => {});
        const qaFile = fd.get("file");
        const qaData = await encodeFileToDataUrl(qaFile, `supabase/task_${tid}/qa_approved`);
        await sb("task_files", { method: "POST", body: JSON.stringify({ task_id: tid, stage_type: "qa_approved", version_no: 1, original_folder_name: qaFile?.name || `task_${tid}_qa_approved.zip`, storage_path: qaData, file_size_bytes: qaFile?.size || 0, is_latest: true, uploaded_by: user.id }) }).catch(() => {});
        return jsonRes({ task: res[0], file: { id: tid } });
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/db-return-qa$/);
      if (m && method === "POST") {
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const rows = await sb(`update_tasks?id=eq.${tid}`);
        const t = rows[0];
        await sb("task_errors", { method: "POST", body: JSON.stringify({ task_id: tid, city_id: t.city_id, created_by: user.id, target_role: "team_lead_qa", comment: body.comments }) });
        const nextHolder = t.qa_assignee_id ? "team_lead_qa" : "qa_team_lead";
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "ready_for_qa", handoff_holder: nextHolder, qa_completed_at: null, db_notes: body.comments, db_is_qa_mistake: true, qa_accuracy_pct: body.qa_accuracy_pct }) });
        const qTarget = t.qa_assignee_id ? (await sb(`users?id=eq.${t.qa_assignee_id}`))[0] : (t.qa_lead_id ? (await sb(`users?id=eq.${t.qa_lead_id}`))[0] : (await sb("users?role=eq.qa_team_lead&is_active=eq.true&limit=1"))[0]);
        if (qTarget) await logHandoff(tid, t.city_id, user, qTarget, t.qa_assignee_id ? "Database Member Returned to QA Member" : "Database Member Returned to QA Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/db-confirm$/);
      if (m && method === "POST") {
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const patch = { db_updated: true, db_updated_by: user.id, db_updated_at: new Date().toISOString(), handoff_holder: "db_team_lead" };
        if (body.notes) patch.db_notes = body.notes;
        const res = await sb(`update_tasks?id=eq.${tid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch) });
        const dLeadRow = (await sb("users?role=eq.db_team_lead&is_active=eq.true&limit=1"))[0];
        if (dLeadRow && res[0]) await logHandoff(tid, res[0].city_id, user, dLeadRow, "Database Member to Database Lead");
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/dismiss$/);
      if (m && method === "POST") {
        const tid = Number(m[1]);
        await sb("task_dismissals", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ user_id: user.id, task_id: tid }) });
        return jsonRes({ ok: true });
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/errors$/);
      if (m && method === "GET") {
        const tid = Number(m[1]);
        const [errs, users] = await Promise.all([sb(`task_errors?task_id=eq.${tid}&order=created_at.desc`), sb("users?select=id,name")]);
        const umap = Object.fromEntries(users.map((x) => [x.id, x.name]));
        return jsonRes(errs.map((e) => ({ ...e, created_by_name: umap[e.created_by] || "User", resolved_by_name: umap[e.resolved_by] || null })));
      }
      if (m && method === "POST") {
        const tid = Number(m[1]);
        const body = JSON.parse(init.body || "{}");
        const t = (await sb(`update_tasks?id=eq.${tid}`))[0];
        const res = await sb("task_errors", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ task_id: tid, city_id: t.city_id, created_by: user.id, target_role: body.target_role || "data_team", comment: body.comment }) });
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/errors\/(\d+)\/resolve$/);
      if (m && method === "POST") {
        const eid = Number(m[2]);
        const res = await sb(`task_errors?id=eq.${eid}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ is_resolved: true, resolved_by: user.id, resolved_at: new Date().toISOString() }) });
        return jsonRes(res[0]);
      }

      m = path.match(/^\/api\/tasks\/(\d+)\/files\/(\d+)\/download$/);
      if (m && method === "GET") {
        const tid = Number(m[1]);
        const fid = Number(m[2]);
        const fRows = await sb(`task_files?id=eq.${fid}&select=original_folder_name,storage_path`).catch(() => []);
        const rec = fRows && fRows[0];
        if (rec && typeof rec.storage_path === "string" && rec.storage_path.startsWith("data:")) {
          const b64 = rec.storage_path.split(",")[1] || "";
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const fname = rec.original_folder_name || `task_${tid}_package.zip`;
          return new Response(bytes, {
            status: 200,
            headers: { "Content-Disposition": `attachment; filename="${fname.endsWith(".zip") ? fname : fname + ".zip"}"`, "Content-Type": "application/zip" },
          });
        }
        const zip = new window.JSZip();
        zip.file(`Task_${tid}_README.txt`, `Task #${tid} package export`);
        const blob = await zip.generateAsync({ type: "blob" });
        return new Response(blob, {
          status: 200,
          headers: { "Content-Disposition": `attachment; filename="task_${tid}_package.zip"`, "Content-Type": "application/zip" },
        });
      }

      // 4. Dashboard Stats & Progress CSV
      if (path === "/api/dashboard/stats" && method === "GET") {
        const [allTasks, cities, users, syncLogs] = await Promise.all([
          sb("update_tasks?select=*"),
          sb("cities?select=*"),
          sb("users?is_active=eq.true&select=id,name,role"),
          sb("google_sheet_sync_runs?select=*&order=synced_at.desc&limit=1"),
        ]);
        const cityMap = Object.fromEntries(cities.map((c) => [c.city_id, c]));
        const targetMonth = monthFilterBounds(u.searchParams.get("period"), u.searchParams.get("reporting_month"));
        const state = (u.searchParams.get("state") || "").trim().toUpperCase();
        const dbUpd = u.searchParams.get("db_updated");
        const tasks = allTasks.filter((t) => {
          const c = cityMap[t.city_id] || {};
          if (targetMonth && t.reporting_month !== targetMonth) return false;
          if (state && String(c.state || "").toUpperCase() !== state) return false;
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
        const data_team_workload = users.filter((x) => x.role === "data_team").map((w) => {
          const wt = tasks.filter((t) => t.data_assignee_id === w.id);
          const accs = wt.map((t) => t.data_accuracy_pct).filter((v) => v !== null && v !== undefined).map(Number);
          return {
            name: w.name,
            total_assigned: wt.length,
            in_process: wt.filter((t) => t.status === "in_process" && !t.is_on_hold).length,
            at_hold: wt.filter((t) => t.is_on_hold).length,
            submitted_for_qa: wt.filter((t) => t.status === "ready_for_qa").length,
            completed: wt.filter((t) => t.status === "qa_completed").length,
            sum_city_zones: wt.reduce((s, t) => s + Number(t.city_zones || 0), 0),
            sum_applied_zones: wt.reduce((s, t) => s + Number(t.applied_zones || 0), 0),
            sum_zones_covered: wt.reduce((s, t) => s + Number(t.city_zones || 0) + Number(t.applied_zones || 0), 0),
            avg_accuracy_pct: avg(accs),
          };
        });
        const qa_team_workload = users.filter((x) => x.role === "team_lead_qa").map((w) => {
          const wt = tasks.filter((t) => t.qa_assignee_id === w.id);
          const accs = wt.map((t) => t.qa_accuracy_pct).filter((v) => v !== null && v !== undefined).map(Number);
          return {
            name: w.name,
            assigned_for_qa: wt.filter((t) => t.status === "ready_for_qa").length,
            qa_completed: wt.filter((t) => t.status === "qa_completed").length,
            sum_city_zones: wt.reduce((s, t) => s + Number(t.city_zones || 0), 0),
            sum_applied_zones: wt.reduce((s, t) => s + Number(t.applied_zones || 0), 0),
            sum_zones_covered: wt.reduce((s, t) => s + Number(t.city_zones || 0) + Number(t.applied_zones || 0), 0),
            avg_accuracy_pct: avg(accs),
          };
        });
        const db_team_workload = users.filter((x) => x.role === "db_team").map((w) => ({
          name: w.name,
          packages_downloaded: tasks.filter((t) => t.db_downloaded_by === w.id).length,
          db_confirmed: tasks.filter((t) => t.db_updated_by === w.id && t.db_updated).length,
        }));

        const pie_stats = {
          monthly_required: tasks.filter((t) => t.status === "monthly_required").length,
          shp_received: tasks.filter((t) => t.status === "shp_received").length,
          assigned: tasks.filter((t) => t.status === "assigned" && !t.is_on_hold).length,
          in_process: tasks.filter((t) => t.status === "in_process" && !t.is_on_hold).length,
          at_hold: tasks.filter((t) => t.is_on_hold).length,
          ready_for_qa: tasks.filter((t) => t.status === "ready_for_qa").length,
          qa_completed: tasks.filter((t) => t.status === "qa_completed" && !t.db_updated).length,
          db_updated: tasks.filter((t) => t.db_updated).length,
        };

        return jsonRes({
          master_cities_count: cities.length,
          available_months: [...new Set(allTasks.map((t) => t.reporting_month))].sort().reverse(),
          last_sheet_sync: syncLogs[0] || null,
          kpis,
          data_team_workload,
          qa_team_workload,
          db_team_workload,
          pie_stats,
        });
      }

      if (path === "/api/dashboard/monthly-progress/download" && method === "GET") {
        const [tasks, users] = await Promise.all([sb("update_tasks?select=*"), sb("users?is_active=eq.true&select=id,name,role")]);
        const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
        const avg = (arr) => (arr.length ? (Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10) + "%" : "N/A");
        const headers = ["Role", "Employee / Team Lead", "Tasks Done (QA Completed)", "Unique Cities Done", "Sum of City Zones", "Sum of Applied Zones", "Total Zones Covered", "Mistakes / Comments", "Accuracy (%)"];
        const rows = [];
        for (const uRow of users.filter((x) => x.role === "data_team" || x.role === "team_lead_qa")) {
          const wt = tasks.filter((t) => (uRow.role === "data_team" ? t.data_assignee_id === uRow.id : t.qa_assignee_id === uRow.id));
          const done = wt.filter((t) => t.status === "qa_completed");
          const cz = wt.reduce((s, t) => s + Number(t.city_zones || 0), 0);
          const az = wt.reduce((s, t) => s + Number(t.applied_zones || 0), 0);
          const accs = wt.map((t) => (uRow.role === "data_team" ? t.data_accuracy_pct : t.qa_accuracy_pct)).filter((v) => v != null).map(Number);
          const comments = wt.map((t) => (uRow.role === "data_team" ? t.qa_mistakes_notes : t.db_notes)).filter(Boolean).join(" | ");
          rows.push([uRow.role === "data_team" ? "Data Team" : "Team Lead / QA", uRow.name, done.length, new Set(done.map((t) => t.city_id)).size, cz, az, cz + az, comments || "None", avg(accs)]);
        }
        const csv = "\uFEFF" + [headers, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
        return new Response(csv, { status: 200, headers: { "Content-Type": "text/csv;charset=utf-8;" } });
      }

      if (path === "/api/dashboard/exceptions" && method === "GET") {
        return jsonRes(await sb("exceptions_log?resolved=eq.false&order=created_at.desc"));
      }
      m = path.match(/^\/api\/dashboard\/exceptions\/(\d+)\/resolve$/);
      if (m && method === "POST") {
        await sb(`exceptions_log?id=eq.${m[1]}`, { method: "PATCH", body: JSON.stringify({ resolved: true, resolved_by: user.id, resolved_at: new Date().toISOString() }) });
        return jsonRes({ ok: true });
      }
      if (path === "/api/dashboard/sheets/settings") {
        if (method === "GET") {
          const rows = await sb("app_settings?select=*");
          const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
          return jsonRes({ google_sheet_id: map.google_sheet_id || "", google_sheet_tab: map.google_sheet_tab || "Sheet1", google_sheet_sync_interval_minutes: Number(map.google_sheet_sync_interval_minutes || 30) });
        }
        if (method === "PUT") {
          return jsonRes({ ok: true });
        }
      }
      if (path === "/api/dashboard/sheets/sync-now" && method === "POST") {
        return jsonRes({ status: "success", cities_checked: 0, dates_updated: 0, errors_count: 0 });
      }

      if (path === "/api/imports/monthly-csv" && method === "POST") {
        const fd = init.body;
        const month = fd.get("reporting_month");
        const parsed = parseCsv(await fd.get("file").text());
        const imp = (await sb("monthly_imports", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ reporting_month: month, source_filename: fd.get("file").name, uploaded_by: user.id, total_rows: parsed.length }) }))[0];
        let created = 0;
        for (const r of parsed) {
          const cid = r["city id"] || r["city_id"] || r["cityid"] || r["id"] || "";
          if (!cid) continue;
          await sb("update_tasks", { method: "POST", body: JSON.stringify({ city_id: cid, import_id: imp.id, reporting_month: month, status: "monthly_required" }) });
          created++;
        }
        return jsonRes({ valid_tasks_created: created, flagged_count: 0 });
      }

      if (path === "/api/imports/shp-package" && method === "POST") {
        const fd = init.body;
        const zipBlob = fd.get("file");
        if (!zipBlob) return errRes("Select a SHP ZIP or folder", 400);
        const buf = await zipBlob.arrayBuffer();
        const view = new DataView(buf);
        const dec = new TextDecoder("utf-8");
        const entryPaths = [];
        let eocd = -1;
        for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
          if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
        }
        if (eocd !== -1) {
          const total = view.getUint16(eocd + 10, true);
          let off = view.getUint32(eocd + 16, true);
          for (let i = 0; i < total && off + 46 <= buf.byteLength; i++) {
            if (view.getUint32(off, true) !== 0x02014b50) break;
            const nLen = view.getUint16(off + 28, true);
            const eLen = view.getUint16(off + 30, true);
            const cLen = view.getUint16(off + 32, true);
            const nm = dec.decode(new Uint8Array(buf, off + 46, nLen)).replace(/\\/g, "/");
            if (!nm.endsWith("/")) entryPaths.push(nm);
            off += 46 + nLen + eLen + cLen;
          }
        }
        const byFolder = {};
        for (const entryPath of entryPaths) {
          const parts = entryPath.split("/").filter(Boolean);
          const lowerParts = parts.map((p) => p.toLowerCase());
          const cityIdx = parts.findIndex((p) => /^[a-z]{2}_[a-z0-9_]+$/i.test(p));
          if (cityIdx === -1) continue;
          const folderKey = parts[cityIdx];
          if (!byFolder[folderKey]) byFolder[folderKey] = { hasShp: false, hasGeom: false, hasZones: false };
          if (lowerParts[lowerParts.length - 1].endsWith(".shp")) byFolder[folderKey].hasShp = true;
          if (lowerParts.some((p) => p.includes("geom"))) byFolder[folderKey].hasGeom = true;
          if (lowerParts.some((p) => p.includes("zone"))) byFolder[folderKey].hasZones = true;
        }
        if (!Object.keys(byFolder).length && entryPaths.some((p) => p.toLowerCase().endsWith(".rar"))) {
          return errRes("This ZIP contains a .rar archive inside it. Extract the .rar first, then zip the extracted folders.", 400);
        }
        const [cities, tasks] = await Promise.all([
          sb("cities?select=city_id,city_name,state"),
          sb("update_tasks?select=id,city_id,status,db_updated,change_type&order=id.desc"),
        ]);
        const matched = [], flagged = [];
        const logExc = async (folderKey, reason, refId = null) => {
          flagged.push(folderKey);
          await sb("exceptions_log", {
            method: "POST",
            body: JSON.stringify({ source_type: "shp_folder_scan", reference_id: refId, raw_identifier: folderKey, error_reason: reason }),
          }).catch(() => {});
        };
        for (const [folderKey, info] of Object.entries(byFolder)) {
          if (!info.hasShp) { await logExc(folderKey, "missing_shp_file"); continue; }
          const segs = folderKey.split("_");
          const st = segs[0].toUpperCase();
          const normName = (v) => String(v || "").toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
          const cname = normName(segs.slice(1).join(" "));
          const matchingCities = cities.filter((c) => toStateCode(c.state) === st && normName(c.city_name) === cname);
          if (!matchingCities.length) { await logExc(folderKey, "unmatched_city_folder"); continue; }
          const openTask = tasks.find((t) => matchingCities.some((c) => c.city_id === t.city_id) && !t.db_updated);
          if (!openTask) { await logExc(folderKey, "no_open_task_for_city", matchingCities[0].city_id); continue; }
          const changeType = info.hasGeom && info.hasZones ? "Geom & Zones" : info.hasGeom ? "Geom" : info.hasZones ? "Zones" : openTask.change_type;
          const patch = { shp_received_at: new Date().toISOString() };
          if (openTask.status === "monthly_required") patch.status = "shp_received";
          if (changeType) patch.change_type = changeType;
          await sb(`update_tasks?id=eq.${openTask.id}`, { method: "PATCH", body: JSON.stringify(patch) });
          await sb(`task_files?task_id=eq.${openTask.id}&stage_type=eq.original_shp`, { method: "PATCH", body: JSON.stringify({ is_latest: false }) }).catch(() => {});
          await sb("task_files", { method: "POST", body: JSON.stringify({ task_id: openTask.id, stage_type: "original_shp", version_no: 1, original_folder_name: folderKey, storage_path: `supabase/task_${openTask.id}/${folderKey}`, file_size_bytes: 0, is_latest: true, uploaded_by: user.id }) }).catch(() => {});
          matched.push({ folder: folderKey, task_id: openTask.id, change_type: changeType || null });
        }
        return jsonRes({ matched, flagged, skipped_duplicates: [] });
      }

      return jsonRes({ ok: true });
    } catch (e) {
      return errRes(e.message || "Request failed", 500);
    }
  };
})();
