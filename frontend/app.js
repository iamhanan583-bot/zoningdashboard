const API = "";
localStorage.removeItem("zoning_token");
let TOKEN = sessionStorage.getItem("zoning_token") || "";
let CURRENT_USER = null;
let ASSIGNEES = { data_team_lead: [], data_team: [], qa_team_lead: [], team_lead_qa: [], db_team_lead: [], db_team: [] };
let ACTIVE_TAB = "tracker";
let FILTER_STATUS_OVERRIDE = "";
let FILTER_DB_UPDATED_OVERRIDE = "";
let PENDING_UPLOAD_CONTEXT = null;
let PROGRESS_PIE_CHART = null;
let TASKS_BY_ID = {};
let ACTIVE_QA_TASK_ID = null;
let ACTIVE_DB_TASK_ID = null;
let ACTIVE_ERRORS_TASK_ID = null;

const STATUS_BADGES = {
  monthly_required: { label: "Monthly Update Required", cls: "bg-red-600 text-white border-red-700 font-bold shadow-sm", row: "bg-red-50/80" },
  shp_received: { label: "SHP Received", cls: "bg-purple-600 text-white border-purple-700 font-bold shadow-sm", row: "bg-purple-50/80" },
  assigned: { label: "Assigned (Not Started)", cls: "bg-sky-100 text-sky-900 border-2 border-sky-500 border-dashed font-bold", row: "bg-sky-50/60" },
  in_process: { label: "In Process", cls: "bg-sky-500 text-white border-sky-600 font-bold shadow-sm", row: "bg-sky-50/90" },
  at_hold: { label: "At Hold", cls: "bg-orange-500 text-white border-orange-600 font-bold shadow-sm", row: "bg-orange-50/80" },
  ready_for_qa: { label: "Ready for QA", cls: "bg-amber-400 text-slate-950 border-amber-500 font-bold shadow-sm", row: "bg-amber-50/80" },
  qa_completed: { label: "QA Completed / Ready for DB", cls: "bg-emerald-600 text-white border-emerald-700 font-bold shadow-sm", row: "bg-emerald-50/80" },
  db_updated: { label: "DB Updated", cls: "bg-emerald-800 text-white border-emerald-900 font-bold shadow-sm", row: "bg-emerald-50/90" },
};

const ROLE_PORTAL_TITLES = {
  admin: "ZONING DATA WORKFLOW — ADMINISTRATOR PORTAL",
  data_team_lead: "ZONING DATA WORKFLOW — DATA TEAM LEAD PORTAL",
  data_team: "ZONING DATA WORKFLOW — DATA TEAM PORTAL",
  qa_team_lead: "ZONING DATA WORKFLOW — QA TEAM LEAD PORTAL",
  team_lead_qa: "ZONING DATA WORKFLOW — QA TEAM PORTAL",
  db_team_lead: "ZONING DATA WORKFLOW — DATABASE TEAM LEAD PORTAL",
  db_team: "ZONING DATA WORKFLOW — DATABASE TEAM PORTAL",
};

function _fmtMb(bytes) {
  return (Math.max(0, Number(bytes || 0)) / (1024 * 1024)).toFixed(1);
}

function setUploadProgress(boxId, pct, loaded, total, state = "active", customText = "") {
  const box = document.getElementById(boxId);
  if (!box) return;
  const label = box.querySelector('[data-role="label"]');
  const bar = box.querySelector('[data-role="bar"]');
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  box.classList.remove("hidden");
  if (bar) {
    bar.style.width = `${clamped}%`;
    bar.classList.remove("bg-blue-600", "bg-emerald-600", "bg-red-600");
    bar.classList.add(state === "done" ? "bg-emerald-600" : state === "error" ? "bg-red-600" : "bg-blue-600");
  }
  if (label) {
    label.classList.remove("text-slate-600", "text-emerald-700", "text-red-600");
    label.classList.add(state === "done" ? "text-emerald-700" : state === "error" ? "text-red-600" : "text-slate-600");
    if (customText) {
      label.textContent = customText;
    } else if (state === "done") {
      label.textContent = total > 0 ? `Uploaded 100% (${_fmtMb(total)} / ${_fmtMb(total)} MB)` : "Uploaded 100%";
    } else if (state === "error") {
      label.textContent = "Upload failed";
    } else {
      label.textContent = total > 0
        ? `Uploading... ${clamped}% (${_fmtMb(loaded)} / ${_fmtMb(total)} MB)`
        : `Uploading... ${clamped}%`;
    }
  }
}

async function apiUpload(path, formData, boxId, totalBytes) {
  setUploadProgress(boxId, 0, 0, totalBytes, "active");
  // If running under Streamlit/Supabase shim, hook real byte/city progress callback
  if (window.__SB_CFG__) {
    window.__onUploadProgress = (pct, loaded, total, text) => {
      setUploadProgress(boxId, pct, loaded, total || totalBytes, "active", text || "");
    };
    try {
      const data = await apiFetch(path, { method: "POST", body: formData });
      setUploadProgress(boxId, 100, totalBytes, totalBytes, "done");
      return data;
    } catch (e) {
      setUploadProgress(boxId, 100, 0, totalBytes, "error", `Upload failed: ${e.message}`);
      throw e;
    } finally {
      window.__onUploadProgress = null;
    }
  }
  // FastAPI backend: real XMLHttpRequest upload progress
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API}${path}`);
    if (TOKEN) xhr.setRequestHeader("Authorization", `Bearer ${TOKEN}`);
    xhr.upload.onprogress = (ev) => {
      const tot = ev.lengthComputable ? ev.total : totalBytes;
      const pct = tot > 0 ? (ev.loaded / tot) * 100 : 50;
      setUploadProgress(boxId, pct, ev.loaded, tot, "active");
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText || "null"); } catch (_) {}
      if (xhr.status === 401) {
        logout();
        setUploadProgress(boxId, 100, 0, totalBytes, "error", "Session expired");
        return reject(new Error("Session expired"));
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        setUploadProgress(boxId, 100, totalBytes, totalBytes, "done");
        return resolve(data);
      }
      const msg = data?.detail
        ? (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail))
        : (xhr.statusText || "Upload failed");
      setUploadProgress(boxId, 100, 0, totalBytes, "error", `Upload failed: ${msg}`);
      reject(new Error(msg));
    };
    xhr.onerror = () => {
      setUploadProgress(boxId, 100, 0, totalBytes, "error", "Upload failed: Network error");
      reject(new Error("Network error during upload"));
    };
    xhr.send(formData);
  });
}

async function apiFetch(path, options = {}) {
  const headers = options.headers || {};
  if (TOKEN) headers["Authorization"] = `Bearer ${TOKEN}`;
  const res = await fetch(`${API}${path}`, { ...options, headers });
  if (res.status === 401 && path !== "/api/auth/login") {
    logout();
    throw new Error("Session expired");
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    const msg = Array.isArray(err.detail)
      ? err.detail.map((d) => d.msg || JSON.stringify(d)).join(", ")
      : typeof err.detail === "string"
        ? err.detail
        : JSON.stringify(err.detail || "Request failed");
    throw new Error(msg);
  }
  return res.json();
}

function escHtml(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d).toLocaleString();
}

function getStatusBadge(task) {
  if (task.is_on_hold) return STATUS_BADGES.at_hold;
  if (task.status === "qa_completed" && task.db_updated) return STATUS_BADGES.db_updated;
  return STATUS_BADGES[task.status] || { label: task.status, cls: "bg-slate-100 text-slate-700", row: "" };
}

function logout() {
  const prevToken = TOKEN;
  if (prevToken) {
    fetch(`${API}/api/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${prevToken}` },
    }).catch(() => {});
  }
  TOKEN = "";
  CURRENT_USER = null;
  sessionStorage.removeItem("zoning_token");
  localStorage.removeItem("zoning_token");
  document.getElementById("app-view").classList.add("hidden");
  document.getElementById("login-view").classList.remove("hidden");
}

const ROLE_LABELS = {
  admin: "Admin",
  data_team_lead: "Data Team Lead",
  data_team: "Data Member",
  qa_team_lead: "QA Team Lead",
  team_lead_qa: "QA Member",
  db_team_lead: "DB Team Lead",
  db_team: "DB Member",
};

function configureRolePortal() {
  const role = CURRENT_USER.role;
  const isAdmin = role === "admin";
  const isDataLead = role === "data_team_lead";
  const isData = role === "data_team";
  const isQALead = role === "qa_team_lead";
  const isQA = role === "team_lead_qa";
  const isDBLead = role === "db_team_lead";
  const isDB = role === "db_team";
  const isLead = isDataLead || isQALead || isDBLead;

  document.getElementById("portal-title").textContent = ROLE_PORTAL_TITLES[role] || "ZONING DATA WORKFLOW DASHBOARD";
  const cleanName = CURRENT_USER.name.replace(/\s*\((Data|QA Lead|DB)\)\s*$/i, "").trim();
  document.getElementById("user-badge").textContent = (isAdmin || isLead)
    ? (ROLE_LABELS[role] || role)
    : cleanName;
  document.getElementById("sheet-sync-banner").classList.toggle("hidden", !isAdmin);

  // Tabs visibility: Admin sees all; Leads and Members see City Update Tracker
  document.getElementById("tab-cities-btn").classList.toggle("hidden", !isAdmin);
  document.getElementById("workload-tab-wrap").classList.toggle("hidden", !isAdmin);
  document.getElementById("tab-workload-btn").classList.toggle("hidden", !isAdmin);
  document.getElementById("tab-progress-btn").classList.toggle("hidden", !isAdmin);
  document.getElementById("tab-admin-btn").classList.toggle("hidden", !isAdmin);
  document.getElementById("btn-sync-sheets").classList.toggle("hidden", !isAdmin);

  // Filter visibility per role
  document.getElementById("filter-data-assignee").classList.toggle("hidden", !(isAdmin || isDataLead));
  document.getElementById("filter-qa-assignee").classList.toggle("hidden", !(isAdmin || isQALead));
  document.getElementById("filter-stale").classList.toggle("hidden", !isAdmin);
  document.getElementById("filter-db-updated").classList.toggle("hidden", !(isAdmin || isDBLead || isDB));

  // Heading per role
  const headings = {
    admin: "All City Update Tasks",
    data_team_lead: "Data Team Queue",
    data_team: "My Assigned Tasks",
    qa_team_lead: "QA Team Queue",
    team_lead_qa: "My Assigned QA Queue",
    db_team_lead: "Database Team Queue",
    db_team: "QA-Approved Packages",
  };
  document.getElementById("tracker-heading").textContent = headings[role] || "Update Tasks";

  // Reset to tracker tab on login
  switchTab("tracker");
}

async function initApp() {
  if (!TOKEN) return;
  try {
    CURRENT_USER = await apiFetch("/api/auth/me");
    document.getElementById("login-view").classList.add("hidden");
    document.getElementById("app-view").classList.remove("hidden");

    configureRolePortal();

    const states = await apiFetch("/api/cities/states");
    const stateSel = document.getElementById("filter-state");
    stateSel.innerHTML = `<option value="">All States</option>` + states.map((s) => `<option value="${escHtml(s)}">${escHtml(s)}</option>`).join("");

    if (["admin", "data_team_lead", "qa_team_lead", "db_team_lead"].includes(CURRENT_USER.role)) {
      ASSIGNEES = await apiFetch("/api/tasks/assignees");
      document.getElementById("filter-data-assignee").innerHTML =
        `<option value="">All Data Staff</option>` +
        (ASSIGNEES.data_team || []).map((u) => `<option value="${Number(u.id)}">${escHtml(u.name)}</option>`).join("");

      document.getElementById("filter-qa-assignee").innerHTML =
        `<option value="">All QA Staff</option>` +
        (ASSIGNEES.team_lead_qa || []).map((u) => `<option value="${Number(u.id)}">${escHtml(u.name)}</option>`).join("");
    }

    await refreshAll();
  } catch (e) {
    console.error(e);
    const errEl = document.getElementById("login-error");
    if (errEl) {
      errEl.textContent = e.message || "Login initialization failed";
      errEl.classList.remove("hidden");
    }
    logout();
  }
}

async function refreshAll() {
  await Promise.all([loadStats(), loadTasks()]);
  if (CURRENT_USER?.role === "admin") {
    loadCities();
    loadExceptions();
    loadSheetSettings();
    loadUsersAdmin();
  }
}

let LAST_WORKLOAD_STATS = null;

window.downloadTeamWorkloadExcel = (team) => {
  if (!LAST_WORKLOAD_STATS) return alert("Data is still loading, please try again.");
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const byAccDesc = (a, b) => {
    const av = a.avg_accuracy_pct == null ? -1 : Number(a.avg_accuracy_pct);
    const bv = b.avg_accuracy_pct == null ? -1 : Number(b.avg_accuracy_pct);
    return bv - av;
  };

  let headers = [];
  let rows = [];
  let filename = "team_progress.csv";

  if (team === "data") {
    filename = "data_team_progress.csv";
    headers = ["Member", "Assigned", "In Process", "At Hold", "In QA", "Cities Done", "City Zones", "Applied Zones", "Total Zones Covered", "Accuracy (%)"];
    rows = [...(LAST_WORKLOAD_STATS.data_team_workload || [])]
      .sort(byAccDesc)
      .map((w) => [
        w.name,
        w.total_assigned,
        w.in_process,
        w.at_hold,
        w.submitted_for_qa,
        w.completed,
        w.sum_city_zones ?? 0,
        w.sum_applied_zones ?? 0,
        w.sum_zones_covered ?? 0,
        w.avg_accuracy_pct != null ? `${w.avg_accuracy_pct}%` : "N/A",
      ]);
  } else if (team === "qa") {
    filename = "qa_team_progress.csv";
    headers = ["QA Lead", "Assigned for QA", "QA Approved", "City Zones", "Applied Zones", "Total Zones Covered", "Accuracy (%)"];
    rows = [...(LAST_WORKLOAD_STATS.qa_team_workload || [])]
      .sort(byAccDesc)
      .map((w) => [
        w.name,
        w.assigned_for_qa,
        w.qa_completed,
        w.sum_city_zones ?? 0,
        w.sum_applied_zones ?? 0,
        w.sum_zones_covered ?? 0,
        w.avg_accuracy_pct != null ? `${w.avg_accuracy_pct}%` : "N/A",
      ]);
  } else if (team === "db") {
    filename = "database_team_progress.csv";
    headers = ["DB Member", "Downloaded", "DB Confirmed"];
    rows = [...(LAST_WORKLOAD_STATS.db_team_workload || [])]
      .sort((a, b) => Number(b.db_confirmed || 0) - Number(a.db_confirmed || 0))
      .map((w) => [w.name, w.packages_downloaded, w.db_confirmed]);
  } else {
    return;
  }

  const csvContent = "\uFEFF" + [headers, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

async function loadStats() {
  const period = document.getElementById("filter-period").value;
  const month = document.getElementById("filter-month").value;
  const monthSel = document.getElementById("filter-month");
  const curMonthVal = monthSel.value;

  let cards = [];
  const role = CURRENT_USER.role;

  if (role === "admin") {
    const state = document.getElementById("filter-state").value;
    const dbUpdated = FILTER_DB_UPDATED_OVERRIDE || document.getElementById("filter-db-updated").value;
    const params = new URLSearchParams({ period });
    if (period === "custom" && month) params.set("reporting_month", month);
    if (state) params.set("state", state);
    if (dbUpdated) params.set("db_updated", dbUpdated);

    const data = await apiFetch(`/api/dashboard/stats?${params}`);
    LAST_WORKLOAD_STATS = data;
    const k = data.kpis;

    monthSel.innerHTML = data.available_months.map((m) => `<option value="${m}">${m}</option>`).join("");
    if (curMonthVal) monthSel.value = curMonthVal;

    if (data.last_sheet_sync) {
      document.getElementById("sheet-sync-banner").textContent =
        `Google Sheets Sync: ${fmtDate(data.last_sheet_sync.synced_at)} (${data.last_sheet_sync.status}, updated ${data.last_sheet_sync.dates_updated})`;
    }

    cards = [
      { label: "Master Cities", val: data.master_cities_count, sub: "Reference list", filter: "" },
      { label: "Require Update", val: k.total_tasks, sub: `${k.distinct_cities} unique cities`, filter: "monthly_required" },
      { label: "SHP Received", val: k.shp_received, sub: `${k.waiting_for_shp} waiting`, filter: "shp_received" },
      { label: "In Process", val: k.in_process, sub: "Active work", filter: "in_process" },
      { label: "At Hold", val: k.at_hold, sub: "Paused tasks", filter: "at_hold" },
      { label: "In QA", val: k.in_qa, sub: "Ready for QA", filter: "ready_for_qa" },
      { label: "Ready for DB", val: k.ready_for_db, sub: "QA approved", filter: "db_pending" },
      { label: "DB Updated", val: k.db_updated, sub: "Confirmed live", filter: "db_updated" },
    ];

    document.getElementById("data-workload-tbody").innerHTML = data.data_team_workload
      .map(
        (w) => `<tr>
          <td class="px-4 py-2.5 font-medium whitespace-nowrap">${escHtml(w.name)}</td>
          <td class="px-4 py-2.5">${escHtml(w.total_assigned)}</td>
          <td class="px-4 py-2.5">${escHtml(w.in_process)}</td>
          <td class="px-4 py-2.5 text-orange-600 font-semibold">${escHtml(w.at_hold)}</td>
          <td class="px-4 py-2.5">${escHtml(w.submitted_for_qa)}</td>
          <td class="px-4 py-2.5 text-emerald-600 font-semibold">${escHtml(w.completed)}</td>
          <td class="px-4 py-2.5 font-semibold">${escHtml(w.sum_city_zones ?? 0)}</td>
          <td class="px-4 py-2.5 font-semibold">${escHtml(w.sum_applied_zones ?? 0)}</td>
          <td class="px-4 py-2.5 font-bold text-slate-900">${escHtml(w.sum_zones_covered ?? 0)}</td>
          <td class="px-4 py-2.5 font-semibold">${w.avg_accuracy_pct != null ? escHtml(w.avg_accuracy_pct) + "%" : "—"}</td>
        </tr>`
      )
      .join("");

    document.getElementById("qa-workload-tbody").innerHTML = data.qa_team_workload
      .map(
        (w) => `<tr>
          <td class="px-4 py-2.5 font-medium whitespace-nowrap">${escHtml(w.name)}</td>
          <td class="px-4 py-2.5 text-amber-700 font-semibold">${escHtml(w.assigned_for_qa)}</td>
          <td class="px-4 py-2.5 text-emerald-600 font-semibold">${escHtml(w.qa_completed)}</td>
          <td class="px-4 py-2.5 font-semibold">${escHtml(w.sum_city_zones ?? 0)}</td>
          <td class="px-4 py-2.5 font-semibold">${escHtml(w.sum_applied_zones ?? 0)}</td>
          <td class="px-4 py-2.5 font-bold text-slate-900">${escHtml(w.sum_zones_covered ?? 0)}</td>
          <td class="px-4 py-2.5 font-semibold">${w.avg_accuracy_pct != null ? escHtml(w.avg_accuracy_pct) + "%" : "—"}</td>
        </tr>`
      )
      .join("");

    document.getElementById("db-workload-tbody").innerHTML = (data.db_team_workload || [])
      .map(
        (w) => `<tr>
          <td class="px-4 py-2.5 font-medium whitespace-nowrap">${escHtml(w.name)}</td>
          <td class="px-4 py-2.5">${escHtml(w.packages_downloaded)}</td>
          <td class="px-4 py-2.5 text-emerald-600 font-semibold">${escHtml(w.db_confirmed)}</td>
        </tr>`
      )
      .join("");

    const periodLabel =
      period === "custom" && month
        ? `Month: ${month}`
        : period === "current_month"
          ? "Current Month"
          : period === "previous_month"
            ? "Previous Month"
            : "All Time";
    const stateLabel = document.getElementById("filter-state").value || "All States";
    const dbFilterVal = FILTER_DB_UPDATED_OVERRIDE || document.getElementById("filter-db-updated").value;
    const dbLabel = dbFilterVal === "true" ? "DB Updated: Yes" : dbFilterVal === "false" ? "DB Updated: No" : "DB Status: Any";

    renderAdminPieChart(k, `${periodLabel} | ${stateLabel} | ${dbLabel} | Total Tasks: ${k.total_tasks} | Unique Cities: ${k.distinct_cities}`);
  } else {
    document.getElementById("sheet-sync-banner").textContent = "";
    const myTasks = await apiFetch(`/api/tasks?${period === "custom" && month ? "reporting_month=" + month : "period=" + period}`);
    const availMonths = [...new Set(myTasks.map((t) => t.reporting_month))].sort().reverse();
    if (availMonths.length) {
      monthSel.innerHTML = availMonths.map((m) => `<option value="${m}">${m}</option>`).join("");
      if (curMonthVal) monthSel.value = curMonthVal;
    }

    if (role === "data_team" || role === "data_team_lead") {
      cards = [
        { label: role === "data_team_lead" ? "Data Team Tasks" : "My Assigned Tasks", val: myTasks.length, sub: "Total assigned", filter: "" },
        { label: "Not Started", val: myTasks.filter((t) => t.status === "assigned" && !t.is_on_hold).length, sub: "Assigned only", filter: "assigned" },
        { label: "In Process", val: myTasks.filter((t) => t.status === "in_process" && !t.is_on_hold).length, sub: "Active work", filter: "in_process" },
        { label: "At Hold", val: myTasks.filter((t) => t.is_on_hold).length, sub: "Paused tasks", filter: "at_hold" },
        { label: "Submitted for QA", val: myTasks.filter((t) => t.status === "ready_for_qa").length, sub: "In QA queue", filter: "ready_for_qa" },
        { label: "QA Completed", val: myTasks.filter((t) => t.status === "qa_completed").length, sub: "Approved", filter: "qa_completed" },
      ];
    } else if (role === "team_lead_qa" || role === "qa_team_lead") {
      const qaDone = (t) =>
        !t.db_is_qa_mistake &&
        (t.status === "qa_completed" ||
          (t.status === "ready_for_qa" && t.handoff_holder === "qa_team_lead" && Boolean(t.qa_completed_at)));
      cards = [
        { label: role === "qa_team_lead" ? "QA Team Tasks" : "My QA Tasks", val: myTasks.length, sub: "Total assigned", filter: "" },
        { label: "Pending QA Review", val: myTasks.filter((t) => t.status === "ready_for_qa" && !qaDone(t)).length, sub: "Ready for QA", filter: "ready_for_qa" },
        { label: "Review Completed", val: myTasks.filter(qaDone).length, sub: role === "qa_team_lead" ? "Ready for Admin" : "Sent to QA Lead", filter: "qa_completed" },
      ];
    } else if (role === "db_team" || role === "db_team_lead") {
      cards = [
        { label: "QA-Approved", val: myTasks.length, sub: "Ready for DB", filter: "" },
        { label: "Pending DB Update", val: myTasks.filter((t) => !t.db_updated).length, sub: "Needs confirmation", filter: "db_pending" },
        { label: "Database Updated", val: myTasks.filter((t) => t.db_updated).length, sub: "Confirmed live", filter: "db_updated" },
      ];
    }
  }

  document.getElementById("kpi-grid").innerHTML = cards
    .map(
      (c) => `
      <button onclick="applyKpiFilter('${c.filter}')" class="text-left bg-white hover:bg-slate-50 border border-slate-200 rounded-xl p-3 shadow-sm transition">
        <div class="text-2xl font-bold text-slate-900">${c.val}</div>
        <div class="text-xs font-semibold text-slate-700">${c.label}</div>
        <div class="text-[11px] text-slate-400 mt-0.5">${c.sub}</div>
      </button>`
    )
    .join("");
}

function renderAdminPieChart(k, scopeText) {
  const subtitleEl = document.getElementById("progress-period-subtitle");
  if (subtitleEl && scopeText) subtitleEl.textContent = scopeText;

  const segments = [
    { label: "Monthly Update Required", value: Number(k.stage_monthly_required || 0), color: "#dc2626" },
    { label: "SHP Received", value: Number(k.stage_shp_received || 0), color: "#9333ea" },
    { label: "Assigned (Not Started)", value: Number(k.stage_assigned || 0), color: "#7dd3fc" },
    { label: "In Process", value: Number(k.stage_in_process || 0), color: "#0ea5e9" },
    { label: "At Hold", value: Number(k.stage_at_hold || 0), color: "#f97316" },
    { label: "Ready for QA", value: Number(k.stage_ready_for_qa || 0), color: "#f59e0b" },
    { label: "QA Completed (Pending DB)", value: Number(k.stage_qa_completed_pending_db || 0), color: "#10b981" },
    { label: "Database Updated", value: Number(k.stage_db_updated || 0), color: "#047857" },
  ];

  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const summaryBody = document.getElementById("pie-stage-summary");
  if (summaryBody) {
    summaryBody.innerHTML =
      segments
        .map((s) => {
          const pct = total ? Math.round((s.value / total) * 100) : 0;
          return `<tr>
            <td class="px-3 py-2 flex items-center gap-2 text-slate-700">
              <span class="w-3 h-3 rounded-sm inline-block shrink-0" style="background:${s.color}"></span>
              <span>${s.label}</span>
            </td>
            <td class="px-3 py-2 text-right font-semibold text-slate-900">${s.value}</td>
            <td class="px-3 py-2 text-right text-slate-600">${pct}%</td>
          </tr>`;
        })
        .join("") +
      `<tr class="bg-slate-50 font-bold text-slate-900 border-t border-slate-200">
        <td class="px-3 py-2">Total Tasks (${k.distinct_cities || 0} Unique Cities)</td>
        <td class="px-3 py-2 text-right">${total}</td>
        <td class="px-3 py-2 text-right">${total ? "100%" : "0%"}</td>
      </tr>`;
  }

  const canvas = document.getElementById("progress-pie-chart");
  if (!canvas || typeof Chart === "undefined") return;

  if (PROGRESS_PIE_CHART) {
    PROGRESS_PIE_CHART.destroy();
  }

  const whiteBgPlugin = {
    id: "customCanvasBackgroundColor",
    beforeDraw(chart) {
      const { ctx } = chart;
      ctx.save();
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, chart.width, chart.height);
      ctx.restore();
    },
  };

  PROGRESS_PIE_CHART = new Chart(canvas, {
    type: "pie",
    data: {
      labels: segments.map((s) => s.label),
      datasets: [
        {
          data: segments.map((s) => s.value),
          backgroundColor: segments.map((s) => s.color),
          borderColor: "#ffffff",
          borderWidth: 2,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label(ctx) {
              const val = Number(ctx.raw || 0);
              const pct = total ? Math.round((val / total) * 100) : 0;
              return ` ${ctx.label}: ${val} / ${total} (${pct}%)`;
            },
          },
        },
      },
    },
    plugins: [whiteBgPlugin],
  });
}

window.applyKpiFilter = (filterVal) => {
  const dbSel = document.getElementById("filter-db-updated");
  FILTER_DB_UPDATED_OVERRIDE = "";
  FILTER_STATUS_OVERRIDE = "";

  if (filterVal === "db_updated") {
    FILTER_STATUS_OVERRIDE = "qa_completed";
    dbSel.value = "true";
    FILTER_DB_UPDATED_OVERRIDE = "true";
  } else if (filterVal === "db_pending") {
    FILTER_STATUS_OVERRIDE = "qa_completed";
    dbSel.value = "false";
    FILTER_DB_UPDATED_OVERRIDE = "false";
  } else {
    dbSel.value = "";
    FILTER_STATUS_OVERRIDE = filterVal;
  }
  switchTab("tracker");
  loadTasks();
};

async function loadTasks() {
  const params = new URLSearchParams();
  const search = document.getElementById("filter-search").value.trim();
  const period = document.getElementById("filter-period").value;
  const month = document.getElementById("filter-month").value;
  const state = document.getElementById("filter-state").value;
  const status = FILTER_STATUS_OVERRIDE;
  const dataAssignee = document.getElementById("filter-data-assignee").value;
  const qaAssignee = document.getElementById("filter-qa-assignee").value;
  const dbUpdated = FILTER_DB_UPDATED_OVERRIDE || document.getElementById("filter-db-updated").value;
  const staleDays = document.getElementById("filter-stale").value;

  if (search) params.set("search", search);
  if (period === "current_month" || period === "previous_month" || period === "all_time") params.set("period", period);
  if (period === "custom" && month) params.set("reporting_month", month);
  if (state) params.set("state", state);
  if (dataAssignee) params.set("data_assignee_id", dataAssignee);
  if (qaAssignee) params.set("qa_assignee_id", qaAssignee);
  if (dbUpdated) params.set("db_updated", dbUpdated);
  if (staleDays) params.set("stale_days", staleDays);

  if (status === "at_hold") {
    params.set("is_on_hold", "true");
  } else if (status) {
    params.set("status", status);
  }

  const tasks = await apiFetch(`/api/tasks?${params}`);
  TASKS_BY_ID = Object.fromEntries(tasks.map((t) => [t.id, t]));
  document.getElementById("tracker-count").textContent = `${tasks.length} tasks shown`;

  document.getElementById("tracker-tbody").innerHTML = tasks
    .map((t) => {
      const badge = getStatusBadge(t);
      const actions = buildTaskActions(t);
      const holdNote = t.is_on_hold && t.hold_reason ? `<div class="text-[11px] text-orange-700 mt-1">Hold: ${escHtml(t.hold_reason)}</div>` : "";
      const qaAccText = t.data_accuracy_pct !== null && t.data_accuracy_pct !== undefined ? ` (Accuracy: ${escHtml(t.data_accuracy_pct)}%)` : "";
      const qaNote = t.latest_qa_decision === "returned_for_correction" && t.latest_qa_comment
        ? `<div class="text-[11px] text-red-700 mt-1">QA Return: ${escHtml(t.latest_qa_comment)}${qaAccText}</div>`
        : "";
      const dbAccText = t.qa_accuracy_pct !== null && t.qa_accuracy_pct !== undefined ? ` (QA Accuracy: ${escHtml(t.qa_accuracy_pct)}%)` : "";
      const dbReturnNote = t.status === "ready_for_qa" && t.db_is_qa_mistake && t.db_notes
        ? `<div class="text-[11px] text-red-700 mt-1 font-medium">DB Return: ${escHtml(t.db_notes)}${dbAccText}</div>`
        : "";
      const qaMistakeBadge = t.db_is_qa_mistake
        ? `<div class="text-[11px] font-bold text-red-700 mt-0.5">QA Mistake Flagged</div>`
        : "";
      const dbNotesHtml = t.db_notes ? `<div class="text-[10px] text-slate-600 italic">${escHtml(t.db_notes)}</div>` : "";
      const dbHtml = t.db_updated
        ? `<span class="text-emerald-700 font-bold">Yes</span><div class="text-[10px] text-slate-500">${escHtml(fmtDate(t.db_updated_at))}</div>${qaMistakeBadge}${dbNotesHtml}`
        : `<span class="text-slate-500">No</span>${t.db_downloaded_at ? `<div class="text-[10px] text-sky-700">Downloaded</div>` : ""}${qaMistakeBadge}${dbNotesHtml}`;

      const ovCls =
        t.overlay_status === "Yes/Done"
          ? "text-emerald-700"
          : t.overlay_status === "Yes/Pending"
            ? "text-amber-700"
            : "text-slate-400";

      const ctVal = t.change_type || "";
      const ctCls = ctVal === "Geom"
        ? "bg-purple-50/80 text-purple-800 border-purple-300 font-semibold"
        : ctVal === "Zones"
          ? "bg-sky-100 text-sky-900 border-sky-300 font-semibold"
          : ctVal === "Geom & Zones"
            ? "bg-amber-100 text-amber-900 border-amber-300 font-semibold"
            : "bg-white text-slate-600 border-slate-300";
      const changeTypeHtml = CURRENT_USER.role === "admin"
        ? `<select onchange="updateTaskChangeType(${t.id}, this.value)" class="px-2 py-1 text-xs rounded-lg border ${ctCls}">
            <option value="" ${ctVal === "" ? "selected" : ""}>—</option>
            <option value="Geom" ${ctVal === "Geom" ? "selected" : ""}>Geom</option>
            <option value="Zones" ${ctVal === "Zones" ? "selected" : ""}>Zones</option>
            <option value="Geom & Zones" ${ctVal === "Geom & Zones" ? "selected" : ""}>Geom & Zones</option>
          </select>`
        : (ctVal
            ? `<span class="inline-block whitespace-nowrap px-2 py-0.5 text-xs rounded-full border ${ctCls}">${ctVal}</span>`
            : `<span class="text-slate-400">—</span>`);

      return `<tr class="${badge.row}">
        <td class="px-4 py-3 text-xs font-mono">#${Number(t.id)} <span class="text-slate-500">(${escHtml(t.reporting_month)})</span></td>
        <td class="px-4 py-3 font-semibold">${escHtml(t.city_id)}</td>
        <td class="px-4 py-3">
          <button type="button" data-city-id="${escHtml(t.city_id)}" onclick="openCityModal(this.dataset.cityId)" class="text-left font-medium text-slate-900 hover:underline">
            ${escHtml(t.city_name)}, ${escHtml(t.state)}
          </button>
        </td>
        <td class="px-4 py-3 text-xs whitespace-nowrap">
          <div class="font-medium ${ovCls}">${escHtml(t.overlay_status || "No/NA")}</div>
          ${t.overlay_modified_date ? `<div class="text-[10px] text-slate-500 mt-0.5">${escHtml(t.overlay_modified_date)}</div>` : ""}
        </td>
        <td class="px-4 py-3 text-xs whitespace-nowrap">${changeTypeHtml}</td>
        <td class="px-4 py-3 text-xs">${escHtml(t.latest_modified_date || "—")}</td>
        <td class="px-4 py-3">
          <span class="inline-block whitespace-nowrap px-2.5 py-1 text-xs rounded-full border ${badge.cls}">${escHtml(badge.label)}</span>
          ${holdNote}${qaNote}${dbReturnNote}
        </td>
        <td class="px-4 py-3 text-xs">${escHtml(t.data_assignee_name || "—")}</td>
        <td class="px-4 py-3 text-xs">${escHtml(t.qa_assignee_name || "—")}</td>
        <td class="px-4 py-3 text-xs">${dbHtml}</td>
        <td class="px-4 py-3 text-right space-x-1 whitespace-nowrap">${actions}</td>
      </tr>`;
    })
    .join("");
}

function buildDownloadDropdown(t) {
  const role = CURRENT_USER.role;
  const items = [];

  if (t.original_file_id && ["admin", "data_team_lead", "data_team"].includes(role)) {
    items.push({ id: t.original_file_id, label: "Original SHP" });
  }
  if (t.submission_file_id && ["admin", "data_team_lead", "qa_team_lead", "team_lead_qa"].includes(role)) {
    items.push({ id: t.submission_file_id, label: "Updated Submission" });
  }
  if (t.qa_file_id && ["admin", "qa_team_lead", "db_team_lead", "db_team"].includes(role)) {
    items.push({ id: t.qa_file_id, label: "QA Approved ZIP" });
  }

  if (!items.length) {
    return `<span class="inline-block px-2 py-1 text-[11px] text-slate-400 bg-slate-100 rounded">No files</span>`;
  }

  const optionsHtml = items
    .map(
      (item) =>
        `<button type="button" onclick="downloadTaskFile(${t.id}, ${item.id}, '${item.label.replace(/'/g, "")}')"
          class="w-full text-left px-3 py-1.5 text-xs hover:bg-slate-100 text-slate-700 flex items-center justify-between gap-2">
          <span>${item.label}</span>
          <span class="text-slate-400">↓</span>
        </button>`
    )
    .join("");

  return `
    <div class="relative inline-block text-left dl-dropdown">
      <button type="button" onclick="toggleDownloadMenu(event, ${Number(t.id)})"
        class="px-2.5 py-1 text-xs font-semibold bg-slate-200 hover:bg-slate-300 text-slate-800 rounded inline-flex items-center gap-1">
        <span>Download</span>
        <span class="text-[10px]">▾</span>
      </button>
      <div id="dl-menu-${Number(t.id)}" class="hidden absolute right-0 mt-1 w-60 bg-white border border-slate-200 rounded-lg shadow-lg z-30 py-1">
        <div class="px-3 py-1.5 text-[11px] font-bold text-slate-700 bg-slate-50 border-b border-slate-200">
          ${escHtml(t.city_name)}, ${escHtml(t.state)} (ID: ${escHtml(t.city_id)}) &bull; Task #${Number(t.id)} (${escHtml(t.reporting_month)})
        </div>
        ${optionsHtml}
      </div>
    </div>`;
}

window.toggleDownloadMenu = (event, taskId) => {
  event.stopPropagation();
  const target = document.getElementById(`dl-menu-${taskId}`);
  const isHidden = target.classList.contains("hidden");
  document.querySelectorAll("[id^='dl-menu-']").forEach((el) => el.classList.add("hidden"));
  if (isHidden) target.classList.remove("hidden");
};

document.addEventListener("click", () => {
  document.querySelectorAll("[id^='dl-menu-']").forEach((el) => el.classList.add("hidden"));
  document.getElementById("workload-dropdown")?.classList.add("hidden");
});

window.downloadTaskFile = async (taskId, fileId, label) => {
  document.querySelectorAll("[id^='dl-menu-']").forEach((el) => el.classList.add("hidden"));
  try {
    const res = await fetch(`${API}/api/tasks/${taskId}/files/${fileId}/download`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: res.statusText }));
      throw new Error(err.detail || "Download failed");
    }
    const disp = res.headers.get("Content-Disposition") || "";
    const match = disp.match(/filename="?([^"]+)"?/i);
    const filename = match ? match[1] : `task_${taskId}_${label.toLowerCase().replace(/\s+/g, "_")}.zip`;

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    loadTasks();
  } catch (e) {
    alert(e.message);
  }
};

function buildTaskActions(t) {
  const role = CURRENT_USER.role;
  const btns = [];

  if (role === "admin" && ["monthly_required", "shp_received", "assigned", "in_process"].includes(t.status)) {
    const lopts = (ASSIGNEES.data_team_lead || []).map((u) => `<option value="${Number(u.id)}" ${t.data_lead_id === u.id ? "selected" : ""}>${escHtml(u.name)}</option>`).join("");
    btns.push(`<select onchange="assignDataLead(${Number(t.id)}, this.value)" class="text-xs border rounded px-1.5 py-1 bg-white"><option value="">Assign Data Lead...</option>${lopts}</select>`);
  }

  if (role === "data_team_lead" && ["monthly_required", "shp_received", "assigned", "in_process"].includes(t.status)) {
    const opts = (ASSIGNEES.data_team || []).map((u) => `<option value="${Number(u.id)}" ${t.data_assignee_id === u.id ? "selected" : ""}>${escHtml(u.name)}</option>`).join("");
    btns.push(`<select onchange="assignData(${Number(t.id)}, this.value)" class="text-xs border rounded px-1.5 py-1 bg-white"><option value="">Assign Member...</option>${opts}</select>`);
    if (t.handoff_holder === "data_team_lead" && (t.submission_file_id || t.submitted_for_qa_at)) {
      btns.push(`<button onclick="dataLeadSendAdmin(${Number(t.id)})" class="px-2 py-1 text-xs bg-emerald-600 text-white rounded">Send to Admin</button>`);
    }
  }

  btns.push(buildDownloadDropdown(t));

  const errCount = Number(t.open_errors_count || 0);
  if (role === "admin" && !t.db_updated && errCount > 0) {
    btns.push(`<button onclick="openErrorsModal(${t.id})" class="px-2 py-1 text-xs border rounded bg-red-100 text-red-800 border-red-300 font-semibold">Errors (${errCount})</button>`);
  }

  if (role === "data_team" || role === "admin") {
    if (t.status === "assigned" && !t.is_on_hold) {
      btns.push(`<button onclick="workStatus(${t.id}, 'start_process')" class="px-2 py-1 text-xs bg-sky-600 text-white rounded">Start</button>`);
    }
    if (["assigned", "in_process"].includes(t.status)) {
      if (!t.is_on_hold) {
        btns.push(`<button onclick="holdTask(${t.id})" class="px-2 py-1 text-xs bg-orange-500 text-white rounded">Hold</button>`);
      } else {
        btns.push(`<button onclick="workStatus(${t.id}, 'resume')" class="px-2 py-1 text-xs bg-sky-600 text-white rounded">Resume</button>`);
      }
      if (role === "data_team") {
        if (t.handoff_holder === "data_team_lead" && t.submitted_for_qa_at) {
          btns.push(`<span class="inline-block px-2 py-1 text-[11px] font-semibold bg-emerald-100 text-emerald-800 border border-emerald-300 rounded">Submitted → Sent to Data Lead</span>`);
        } else {
          btns.push(`<button type="button" data-task-label="${escHtml(`${t.city_name}, ${t.state} (ID: ${t.city_id}) • ${t.reporting_month}`)}" onclick="openTaskUploadModal(${Number(t.id)}, 'submit-updated', this.dataset.taskLabel)" class="px-2 py-1 text-xs bg-amber-500 text-white rounded">Submit to Lead</button>`);
        }
      }
    }
  }

  if (role === "admin" && t.status === "ready_for_qa") {
    const qlopts = (ASSIGNEES.qa_team_lead || []).map((u) => `<option value="${Number(u.id)}" ${t.qa_lead_id === u.id ? "selected" : ""}>${escHtml(u.name)}</option>`).join("");
    btns.push(`<select onchange="assignQALead(${Number(t.id)}, this.value)" class="text-xs border rounded px-1.5 py-1 bg-white"><option value="">Assign QA Lead...</option>${qlopts}</select>`);
  }

  if (role === "qa_team_lead" && t.status === "ready_for_qa") {
    const qopts = (ASSIGNEES.team_lead_qa || []).map((u) => `<option value="${Number(u.id)}" ${t.qa_assignee_id === u.id ? "selected" : ""}>${escHtml(u.name)}</option>`).join("");
    btns.push(`<select onchange="assignQA(${Number(t.id)}, this.value)" class="text-xs border rounded px-1.5 py-1 bg-white"><option value="">Assign QA Member...</option>${qopts}</select>`);
    if (!t.db_is_qa_mistake && t.handoff_holder === "qa_team_lead" && (t.qa_file_id || t.qa_completed_at)) {
      btns.push(`<button onclick="qaLeadSendAdmin(${Number(t.id)})" class="px-2 py-1 text-xs bg-emerald-600 text-white rounded">Send to Admin</button>`);
    }
  }

  if (role === "team_lead_qa" && t.status === "ready_for_qa") {
    if (!t.db_is_qa_mistake && t.handoff_holder === "qa_team_lead" && t.qa_completed_at) {
      btns.push(`<span class="inline-block px-2 py-1 text-[11px] font-semibold bg-emerald-100 text-emerald-800 border border-emerald-300 rounded">Review Complete → Sent to QA Lead</span>`);
    } else {
      btns.push(`<button onclick="openQAReviewModal(${t.id})" class="px-2.5 py-1 text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 rounded">QA Review</button>`);
    }
  }

  if (role === "admin" && t.status === "qa_completed" && !t.db_updated) {
    const dblopts = (ASSIGNEES.db_team_lead || []).map((u) => `<option value="${Number(u.id)}" ${t.db_lead_id === u.id ? "selected" : ""}>${escHtml(u.name)}</option>`).join("");
    btns.push(`<select onchange="assignDBLead(${Number(t.id)}, this.value)" class="text-xs border rounded px-1.5 py-1 bg-white"><option value="">Assign DB Lead...</option>${dblopts}</select>`);
  }

  if (role === "db_team_lead" && t.status === "qa_completed") {
    if (!t.db_updated) {
      const dbmopts = (ASSIGNEES.db_team || []).map((u) => `<option value="${Number(u.id)}" ${t.db_assignee_id === u.id ? "selected" : ""}>${escHtml(u.name)}</option>`).join("");
      btns.push(`<select onchange="assignDB(${Number(t.id)}, this.value)" class="text-xs border rounded px-1.5 py-1 bg-white"><option value="">Assign DB Member...</option>${dbmopts}</select>`);
    } else if (t.handoff_holder === "db_team_lead") {
      btns.push(`<button onclick="dbLeadSendAdmin(${Number(t.id)})" class="px-2 py-1 text-xs bg-emerald-600 text-white rounded">Send to Admin</button>`);
    }
  }

  if (role === "db_team" && t.status === "qa_completed") {
    if (!t.db_updated) {
      btns.push(`<button onclick="openDBCommentModal(${t.id}, 'return')" class="px-2 py-1 text-xs bg-red-600 hover:bg-red-700 text-white rounded">Return to QA</button>`);
      btns.push(`<button onclick="openDBCommentModal(${t.id}, 'confirm')" class="px-2 py-1 text-xs bg-slate-900 hover:bg-slate-800 text-white rounded">Confirm DB</button>`);
    }
  }

  const canDismiss =
    ((role === "admin" || role === "db_team" || role === "db_team_lead") && t.db_updated) ||
    ((role === "team_lead_qa" || role === "qa_team_lead") && t.status === "qa_completed") ||
    ((role === "data_team" || role === "data_team_lead") && ["ready_for_qa", "qa_completed"].includes(t.status));

  if (canDismiss && !t.is_dismissed) {
    btns.push(`<button onclick="dismissTask(${t.id})" title="Remove from active list (history preserved)" class="px-2 py-1 text-xs font-bold bg-slate-200 hover:bg-red-100 text-slate-700 hover:text-red-700 rounded">&times;</button>`);
  }

  return btns.join(" ");
}

window.updateTaskChangeType = async (taskId, changeType) => {
  try {
    await apiFetch(`/api/tasks/${taskId}/change-type`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ change_type: changeType || null }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.assignDataLead = async (taskId, leadId) => {
  if (!leadId) return;
  try {
    await apiFetch(`/api/tasks/${taskId}/assign-data-lead`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lead_id: Number(leadId) }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.dataLeadSendAdmin = async (taskId) => {
  try {
    await apiFetch(`/api/tasks/${taskId}/data-lead-send-admin`, { method: "POST" });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.assignQALead = async (taskId, leadId) => {
  if (!leadId) return;
  try {
    await apiFetch(`/api/tasks/${taskId}/assign-qa-lead`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lead_id: Number(leadId) }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.qaLeadSendAdmin = async (taskId) => {
  try {
    await apiFetch(`/api/tasks/${taskId}/qa-lead-send-admin`, { method: "POST" });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.assignDBLead = async (taskId, leadId) => {
  if (!leadId) return;
  try {
    await apiFetch(`/api/tasks/${taskId}/assign-db-lead`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lead_id: Number(leadId) }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.assignDB = async (taskId, userId) => {
  if (!userId) return;
  try {
    await apiFetch(`/api/tasks/${taskId}/assign-db`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ db_assignee_id: Number(userId) }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.dbLeadSendAdmin = async (taskId) => {
  try {
    await apiFetch(`/api/tasks/${taskId}/db-lead-send-admin`, { method: "POST" });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.assignData = async (taskId, userId) => {
  if (!userId) return;
  try {
    await apiFetch(`/api/tasks/${taskId}/assign-data`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data_assignee_id: Number(userId) }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.assignQA = async (taskId, userId) => {
  if (!userId) return;
  try {
    await apiFetch(`/api/tasks/${taskId}/assign-qa`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ qa_assignee_id: Number(userId) }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.workStatus = async (taskId, action) => {
  try {
    await apiFetch(`/api/tasks/${taskId}/work-status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.holdTask = async (taskId) => {
  const reason = prompt("Enter reason for placing task At Hold:");
  if (reason === null) return;
  try {
    await apiFetch(`/api/tasks/${taskId}/work-status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "hold", hold_reason: reason }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.qaReturn = async (taskId) => {
  const comments = prompt("Enter QA correction comments for Data Team:");
  if (!comments || !comments.trim()) return;
  try {
    await apiFetch(`/api/tasks/${taskId}/qa-return`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ comments: comments.trim() }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.openDBCommentModal = (taskId, mode = "confirm") => {
  const t = TASKS_BY_ID[taskId];
  ACTIVE_DB_TASK_ID = taskId;
  const isReturn = mode === "return";
  document.getElementById("db-modal-title").textContent = isReturn
    ? (t ? `Return to QA — ${t.city_name}, ${t.state} (ID: ${t.city_id}) • Task #${taskId}` : `Return to QA — Task #${taskId}`)
    : (t ? `Confirm Database Updated — ${t.city_name}, ${t.state} (ID: ${t.city_id}) • Task #${taskId}` : `Confirm Database Updated — Task #${taskId}`);
  document.getElementById("db-comment-label").textContent = "Comment";
  document.getElementById("db-comment-notes").value = "";
  document.getElementById("db-qa-accuracy").value = t?.qa_accuracy_pct ?? "";
  document.getElementById("db-is-qa-mistake").checked = isReturn;

  document.getElementById("db-qa-accuracy-wrap").classList.toggle("hidden", !isReturn);
  document.getElementById("btn-db-return-qa").classList.toggle("hidden", !isReturn);
  document.getElementById("btn-db-confirm-submit").classList.toggle("hidden", isReturn || Boolean(t?.db_updated));
  document.getElementById("db-modal-error").classList.add("hidden");
  document.getElementById("db-comment-modal").classList.remove("hidden");
};

document.getElementById("btn-db-return-qa").onclick = async () => {
  if (!ACTIVE_DB_TASK_ID) return;
  const errEl = document.getElementById("db-modal-error");
  errEl.classList.add("hidden");
  const comments = document.getElementById("db-comment-notes").value.trim();
  const accRaw = document.getElementById("db-qa-accuracy").value.trim();
  if (!comments || comments.length < 2) {
    errEl.textContent = "Please enter a comment explaining the difficulty before returning to QA.";
    errEl.classList.remove("hidden");
    return;
  }
  if (accRaw === "" || Number.isNaN(Number(accRaw)) || Number(accRaw) < 0 || Number(accRaw) > 100) {
    errEl.textContent = "Please enter QA Team Accuracy (%) between 0 and 100.";
    errEl.classList.remove("hidden");
    return;
  }
  try {
    await apiFetch(`/api/tasks/${ACTIVE_DB_TASK_ID}/db-return-qa`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        comments,
        qa_accuracy_pct: Math.min(100, Math.max(0, Number(accRaw))),
      }),
    });
    closeDBCommentModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

window.closeDBCommentModal = () => {
  document.getElementById("db-comment-modal").classList.add("hidden");
  ACTIVE_DB_TASK_ID = null;
};

document.getElementById("btn-db-save-comment").onclick = async () => {
  if (!ACTIVE_DB_TASK_ID) return;
  const errEl = document.getElementById("db-modal-error");
  errEl.classList.add("hidden");
  const notes = document.getElementById("db-comment-notes").value.trim();
  const isQaMistake = document.getElementById("db-is-qa-mistake").checked;
  if (!notes || notes.length < 2) {
    errEl.textContent = "Please enter a comment before saving.";
    errEl.classList.remove("hidden");
    return;
  }
  try {
    await apiFetch(`/api/tasks/${ACTIVE_DB_TASK_ID}/db-comment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ notes, is_qa_mistake: isQaMistake }),
    });
    closeDBCommentModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

document.getElementById("btn-db-confirm-submit").onclick = async () => {
  if (!ACTIVE_DB_TASK_ID) return;
  const errEl = document.getElementById("db-modal-error");
  errEl.classList.add("hidden");
  const notes = document.getElementById("db-comment-notes").value.trim();
  const isQaMistake = document.getElementById("db-is-qa-mistake").checked;
  try {
    await apiFetch(`/api/tasks/${ACTIVE_DB_TASK_ID}/db-confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ notes: notes || null, is_qa_mistake: isQaMistake }),
    });
    closeDBCommentModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

window.dismissTask = async (taskId) => {
  try {
    await apiFetch(`/api/tasks/${taskId}/dismiss`, { method: "POST" });
    loadTasks();
  } catch (e) {
    alert(e.message);
  }
};

window.openQAReviewModal = (taskId) => {
  const t = TASKS_BY_ID[taskId];
  ACTIVE_QA_TASK_ID = taskId;
  const cz = Number(t?.city_zones ?? 0);
  const az = Number(t?.applied_zones ?? 0);
  document.getElementById("qa-modal-title").textContent = t
    ? `QA Review — ${t.city_name}, ${t.state} (ID: ${t.city_id}) • ${t.reporting_month} • Task #${taskId}`
    : `QA Review — Task #${taskId}`;
  const showDbReturn = Boolean(t?.db_is_qa_mistake && t?.db_notes);
  document.getElementById("qa-db-return-banner").classList.toggle("hidden", !showDbReturn);
  if (showDbReturn) {
    document.getElementById("qa-db-return-comment").textContent = t.db_notes;
    document.getElementById("qa-db-return-accuracy").textContent =
      t.qa_accuracy_pct !== null && t.qa_accuracy_pct !== undefined ? `${t.qa_accuracy_pct}%` : "Not set";
  }
  document.getElementById("qa-city-zones").value = cz;
  document.getElementById("qa-applied-zones").value = az;
  document.getElementById("qa-zones-covered").value = t?.zones_covered ?? (cz + az);
  document.getElementById("qa-data-accuracy").value = t?.data_accuracy_pct ?? "";
  document.getElementById("qa-mistakes-notes").value = "";
  document.getElementById("qa-upload-dir").value = "";
  document.getElementById("qa-upload-zip").value = "";
  document.getElementById("qa-modal-error").classList.add("hidden");
  document.getElementById("qa-review-modal").classList.remove("hidden");
};

window.closeQAReviewModal = () => {
  document.getElementById("qa-review-modal").classList.add("hidden");
  ACTIVE_QA_TASK_ID = null;
};

function _syncQaZonesSum() {
  const cz = Math.max(0, Number(document.getElementById("qa-city-zones").value || 0));
  const az = Math.max(0, Number(document.getElementById("qa-applied-zones").value || 0));
  document.getElementById("qa-zones-covered").value = cz + az;
}
document.getElementById("qa-city-zones").addEventListener("input", _syncQaZonesSum);
document.getElementById("qa-applied-zones").addEventListener("input", _syncQaZonesSum);

function _readQaReviewValues() {
  const accRaw = document.getElementById("qa-data-accuracy").value.trim();
  return {
    city_zones: Math.max(0, Number(document.getElementById("qa-city-zones").value || 0)),
    applied_zones: Math.max(0, Number(document.getElementById("qa-applied-zones").value || 0)),
    zones_covered: Math.max(0, Number(document.getElementById("qa-zones-covered").value || 0)),
    data_accuracy_pct: accRaw === "" ? null : Math.min(100, Math.max(0, Number(accRaw))),
    qa_mistakes_notes: document.getElementById("qa-mistakes-notes").value.trim(),
  };
}

document.getElementById("btn-qa-save-zones").onclick = async () => {
  if (!ACTIVE_QA_TASK_ID) return;
  const errEl = document.getElementById("qa-modal-error");
  errEl.classList.add("hidden");
  const vals = _readQaReviewValues();
  try {
    await apiFetch(`/api/tasks/${ACTIVE_QA_TASK_ID}/qa-zones`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        city_zones: vals.city_zones,
        applied_zones: vals.applied_zones,
        zones_covered: vals.zones_covered,
      }),
    });
    closeQAReviewModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

document.getElementById("btn-qa-save-accuracy").onclick = async () => {
  if (!ACTIVE_QA_TASK_ID) return;
  const errEl = document.getElementById("qa-modal-error");
  errEl.classList.add("hidden");
  const vals = _readQaReviewValues();
  if (vals.data_accuracy_pct === null) {
    errEl.textContent = "Please enter Data Team Accuracy (%) between 0 and 100.";
    errEl.classList.remove("hidden");
    return;
  }
  try {
    await apiFetch(`/api/tasks/${ACTIVE_QA_TASK_ID}/accuracy`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data_accuracy_pct: vals.data_accuracy_pct }),
    });
    closeQAReviewModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

document.getElementById("btn-qa-return").onclick = async () => {
  if (!ACTIVE_QA_TASK_ID) return;
  const errEl = document.getElementById("qa-modal-error");
  errEl.classList.add("hidden");
  const vals = _readQaReviewValues();
  if (!vals.qa_mistakes_notes || vals.qa_mistakes_notes.length < 3) {
    errEl.textContent = "Please enter Mistakes / QA Comments before returning for correction.";
    errEl.classList.remove("hidden");
    return;
  }
  try {
    await apiFetch(`/api/tasks/${ACTIVE_QA_TASK_ID}/qa-return`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        comments: vals.qa_mistakes_notes,
        data_accuracy_pct: vals.data_accuracy_pct,
        city_zones: vals.city_zones,
        applied_zones: vals.applied_zones,
        zones_covered: vals.zones_covered,
      }),
    });
    closeQAReviewModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

document.getElementById("btn-qa-approve").onclick = async () => {
  if (!ACTIVE_QA_TASK_ID) return;
  const errEl = document.getElementById("qa-modal-error");
  errEl.classList.add("hidden");
  const dirFiles = document.getElementById("qa-upload-dir").files;
  const zipFile = document.getElementById("qa-upload-zip").files[0];

  let uploadBlob = zipFile;
  let filename = zipFile ? zipFile.name : "";
  if (!uploadBlob && dirFiles.length) {
    const rootFolder = dirFiles[0].webkitRelativePath.split("/")[0];
    filename = `${rootFolder}.zip`;
    const zip = new JSZip();
    for (const file of dirFiles) {
      zip.file(file.webkitRelativePath, file);
    }
    uploadBlob = await zip.generateAsync({ type: "blob" });
  }
  if (!uploadBlob) {
    errEl.textContent = "Please select a QA-approved folder or .zip file to approve.";
    errEl.classList.remove("hidden");
    return;
  }

  const vals = _readQaReviewValues();
  const fd = new FormData();
  fd.append("file", uploadBlob, filename);
  fd.append("city_zones", String(vals.city_zones));
  fd.append("applied_zones", String(vals.applied_zones));
  fd.append("zones_covered", String(vals.zones_covered));
  if (vals.data_accuracy_pct !== null) fd.append("data_accuracy_pct", String(vals.data_accuracy_pct));
  fd.append("mistakes_notes", vals.qa_mistakes_notes);

  try {
    await apiUpload(`/api/tasks/${ACTIVE_QA_TASK_ID}/qa-approve`, fd, "upload-progress-qa", uploadBlob.size || 0);
    closeQAReviewModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

window.setQAAccuracy = async (taskId) => {
  const t = TASKS_BY_ID[taskId];
  const current = t?.qa_accuracy_pct ?? "";
  const val = prompt(`Enter QA Team Accuracy (%) for Task #${taskId} (0 - 100):`, current);
  if (val === null) return;
  const num = Number(val);
  if (Number.isNaN(num) || num < 0 || num > 100) {
    return alert("Accuracy (%) must be between 0 and 100.");
  }
  try {
    await apiFetch(`/api/tasks/${taskId}/accuracy`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ qa_accuracy_pct: num }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.openErrorsModal = async (taskId) => {
  const t = TASKS_BY_ID[taskId];
  ACTIVE_ERRORS_TASK_ID = taskId;
  document.getElementById("errors-modal-title").textContent = t
    ? `Errors & Comments — ${t.city_name}, ${t.state} (ID: ${t.city_id}) • Task #${taskId}`
    : `Errors & Comments — Task #${taskId}`;
  const canAdd = ["admin", "team_lead_qa", "db_team"].includes(CURRENT_USER.role);
  document.getElementById("errors-add-form").classList.toggle("hidden", !canAdd);
  const roleSel = document.getElementById("error-target-role");
  if (CURRENT_USER.role === "db_team") {
    roleSel.innerHTML = `<option value="team_lead_qa">QA Team Error</option>`;
  } else if (CURRENT_USER.role === "team_lead_qa") {
    roleSel.innerHTML = `<option value="data_team">Data Team Error</option>`;
  } else {
    roleSel.innerHTML = `<option value="data_team">Data Team Error</option><option value="team_lead_qa">QA Team Error</option>`;
  }
  document.getElementById("error-comment-input").value = "";
  document.getElementById("errors-modal").classList.remove("hidden");
  await loadTaskErrors(taskId);
};

window.closeErrorsModal = () => {
  document.getElementById("errors-modal").classList.add("hidden");
  ACTIVE_ERRORS_TASK_ID = null;
};

async function loadTaskErrors(taskId) {
  const listEl = document.getElementById("errors-list");
  listEl.innerHTML = `<p class="text-xs text-slate-400">Loading...</p>`;
  try {
    const rows = await apiFetch(`/api/tasks/${taskId}/errors`);
    if (!rows.length) {
      listEl.innerHTML = `<p class="text-xs text-slate-500">No error notes recorded for this task.</p>`;
      return;
    }
    const canResolve = ["admin", "team_lead_qa"].includes(CURRENT_USER.role);
    listEl.innerHTML = rows
      .map((r) => {
        const badge = r.is_resolved
          ? `<span class="px-2 py-0.5 text-[10px] font-semibold rounded bg-emerald-100 text-emerald-800">Resolved</span>`
          : `<span class="px-2 py-0.5 text-[10px] font-semibold rounded bg-red-100 text-red-800">Open</span>`;
        const resolveBtn = !r.is_resolved && canResolve
          ? `<button type="button" onclick="resolveTaskError(${taskId}, ${r.id})" class="px-2 py-1 text-[11px] bg-slate-800 text-white rounded">Resolve</button>`
          : "";
        return `<div class="border border-slate-200 rounded-lg p-3 flex items-start justify-between gap-3">
          <div class="space-y-1">
            <div class="flex items-center gap-2">
              ${badge}
              <span class="text-xs font-semibold text-slate-700">${escHtml(formatUnderscoreText(r.target_role))}</span>
              <span class="text-[11px] text-slate-400">by ${escHtml(r.created_by_name || "System")} • ${escHtml(fmtDate(r.created_at))}</span>
            </div>
            <p class="text-xs text-slate-800">${escHtml(r.comment)}</p>
          </div>
          ${resolveBtn}
        </div>`;
      })
      .join("");
  } catch (e) {
    listEl.innerHTML = `<p class="text-xs text-red-600">${escHtml(e.message)}</p>`;
  }
}

window.resolveTaskError = async (taskId, errorId) => {
  try {
    await apiFetch(`/api/tasks/${taskId}/errors/${errorId}/resolve`, { method: "POST" });
    await loadTaskErrors(taskId);
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

document.getElementById("btn-add-error").onclick = async () => {
  if (!ACTIVE_ERRORS_TASK_ID) return;
  const comment = document.getElementById("error-comment-input").value.trim();
  const targetRole = document.getElementById("error-target-role").value;
  if (!comment || comment.length < 2) return alert("Please enter an error comment.");
  try {
    await apiFetch(`/api/tasks/${ACTIVE_ERRORS_TASK_ID}/errors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ comment, target_role: targetRole }),
    });
    document.getElementById("error-comment-input").value = "";
    await loadTaskErrors(ACTIVE_ERRORS_TASK_ID);
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

// Smart Folder / Task Upload Modal
function _syncUploadZonesSum() {
  const cz = Math.max(0, Number(document.getElementById("upload-city-zones").value || 0));
  const az = Math.max(0, Number(document.getElementById("upload-applied-zones").value || 0));
  document.getElementById("upload-zones-covered").value = cz + az;
}

document.getElementById("upload-city-zones").addEventListener("input", _syncUploadZonesSum);
document.getElementById("upload-applied-zones").addEventListener("input", _syncUploadZonesSum);

window.openTaskUploadModal = (taskId, endpoint, taskLabel = "") => {
  PENDING_UPLOAD_CONTEXT = { mode: taskId ? "explicit" : "smart", taskId, endpoint };
  const suffix = taskLabel ? ` — ${taskLabel} • Task #${taskId}` : ` (Task #${taskId})`;
  document.getElementById("upload-modal-title").textContent =
    endpoint === "qa-approve"
      ? `Upload QA-Approved Folder${suffix}`
      : taskId
        ? `Upload Updated Folder${suffix}`
        : "Upload Updated Folder (Auto-Detect City & Task)";
  document.getElementById("modal-upload-dir").value = "";
  document.getElementById("modal-upload-zip").value = "";
  document.getElementById("modal-task-select-wrap").classList.add("hidden");
  document.getElementById("modal-upload-error").classList.add("hidden");

  const showZones = false;
  document.getElementById("upload-zones-wrap").classList.toggle("hidden", !showZones);
  document.getElementById("btn-save-data-zones").classList.toggle("hidden", !showZones);
  const t = taskId ? TASKS_BY_ID[taskId] : null;
  const showQaReturn = endpoint === "submit-updated" && t?.latest_qa_decision === "returned_for_correction" && t?.latest_qa_comment;
  document.getElementById("upload-qa-return-banner").classList.toggle("hidden", !showQaReturn);
  if (showQaReturn) {
    document.getElementById("upload-qa-return-comment").textContent = t.latest_qa_comment;
    document.getElementById("upload-qa-return-accuracy").textContent =
      t.data_accuracy_pct !== null && t.data_accuracy_pct !== undefined ? `${t.data_accuracy_pct}%` : "Not set";
  }
  document.getElementById("upload-city-zones").value = t?.city_zones ?? 0;
  document.getElementById("upload-applied-zones").value = t?.applied_zones ?? 0;
  _syncUploadZonesSum();

  document.getElementById("upload-modal").classList.remove("hidden");
};

document.getElementById("btn-save-data-zones").onclick = async () => {
  const errEl = document.getElementById("modal-upload-error");
  errEl.classList.add("hidden");
  let taskId = PENDING_UPLOAD_CONTEXT?.taskId;
  if (PENDING_UPLOAD_CONTEXT?.mode === "smart") {
    const selVal = document.getElementById("modal-task-select").value;
    if (selVal) taskId = Number(selVal);
  }
  if (!taskId) {
    errEl.textContent = "Select a folder/task first to save zones.";
    errEl.classList.remove("hidden");
    return;
  }
  const cz = Math.max(0, Number(document.getElementById("upload-city-zones").value || 0));
  const az = Math.max(0, Number(document.getElementById("upload-applied-zones").value || 0));
  try {
    await apiFetch(`/api/tasks/${taskId}/data-zones`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ city_zones: cz, applied_zones: az }),
    });
    closeUploadModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

window.closeUploadModal = () => {
  document.getElementById("upload-modal").classList.add("hidden");
  PENDING_UPLOAD_CONTEXT = null;
};

async function detectFolderTasksForSmartUpload() {
  if (!PENDING_UPLOAD_CONTEXT || PENDING_UPLOAD_CONTEXT.mode !== "smart") return;
  const dirFiles = document.getElementById("modal-upload-dir").files;
  const zipFile = document.getElementById("modal-upload-zip").files[0];
  let folderName = "";
  if (dirFiles.length) {
    folderName = dirFiles[0].webkitRelativePath.split("/")[0];
  } else if (zipFile) {
    folderName = zipFile.name.replace(/\.zip$/i, "");
  }
  if (!folderName) return;

  const errEl = document.getElementById("modal-upload-error");
  const wrap = document.getElementById("modal-task-select-wrap");
  const sel = document.getElementById("modal-task-select");
  errEl.classList.add("hidden");
  wrap.classList.add("hidden");

  try {
    const res = await apiFetch(`/api/tasks/detect-by-folder?folder_name=${encodeURIComponent(folderName)}`);
    if (!res.open_tasks.length) {
      errEl.textContent = `No open Assigned/In-Process tasks found for ${res.city.city_name}, ${res.city.state}.`;
      errEl.classList.remove("hidden");
      return;
    }
    sel.innerHTML = res.open_tasks
      .map((t) => `<option value="${t.id}">Task #${t.id} — ${t.reporting_month} (${t.status})</option>`)
      .join("");
    if (res.open_tasks.length > 1) {
      wrap.classList.remove("hidden");
    } else {
      PENDING_UPLOAD_CONTEXT.taskId = res.open_tasks[0].id;
    }
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
}

document.getElementById("modal-upload-dir").addEventListener("change", detectFolderTasksForSmartUpload);
document.getElementById("modal-upload-zip").addEventListener("change", detectFolderTasksForSmartUpload);

document.getElementById("btn-confirm-upload").onclick = async () => {
  const errEl = document.getElementById("modal-upload-error");
  errEl.classList.add("hidden");
  const dirFiles = document.getElementById("modal-upload-dir").files;
  const zipFile = document.getElementById("modal-upload-zip").files[0];

  let uploadBlob = zipFile;
  let filename = zipFile ? zipFile.name : "";
  if (!uploadBlob && dirFiles.length) {
    const rootFolder = dirFiles[0].webkitRelativePath.split("/")[0];
    filename = `${rootFolder}.zip`;
    const zip = new JSZip();
    for (const file of dirFiles) {
      zip.file(file.webkitRelativePath, file);
    }
    uploadBlob = await zip.generateAsync({ type: "blob" });
  }
  if (!uploadBlob) {
    errEl.textContent = "Please select a folder or .zip file first.";
    errEl.classList.remove("hidden");
    return;
  }

  let taskId = PENDING_UPLOAD_CONTEXT.taskId;
  if (PENDING_UPLOAD_CONTEXT.mode === "smart") {
    const selVal = document.getElementById("modal-task-select").value;
    if (selVal) taskId = Number(selVal);
  }
  if (!taskId) {
    errEl.textContent = "Target task could not be determined.";
    errEl.classList.remove("hidden");
    return;
  }

  const fd = new FormData();
  fd.append("file", uploadBlob, filename);
  if (PENDING_UPLOAD_CONTEXT?.endpoint === "submit-updated") {
    fd.append("city_zones", String(Math.max(0, Number(document.getElementById("upload-city-zones").value || 0))));
    fd.append("applied_zones", String(Math.max(0, Number(document.getElementById("upload-applied-zones").value || 0))));
  }
  try {
    await apiUpload(`/api/tasks/${taskId}/${PENDING_UPLOAD_CONTEXT.endpoint}`, fd, "upload-progress-task", uploadBlob.size || 0);
    closeUploadModal();
    refreshAll();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove("hidden");
  }
};

async function loadCities() {
  const params = new URLSearchParams();
  const search = document.getElementById("filter-search").value.trim();
  const state = document.getElementById("filter-state").value;
  const stale = document.getElementById("filter-stale").value;
  const overlay = document.getElementById("filter-overlay")?.value || "";
  const noActive = document.getElementById("filter-no-active")?.checked || false;
  if (search) params.set("search", search);
  if (state) params.set("state", state);
  if (stale) params.set("stale_days", stale);
  if (overlay) params.set("overlay_status", overlay);
  if (noActive) params.set("no_active_task", "true");

  const cities = await apiFetch(`/api/cities?${params}`);
  document.getElementById("cities-count").textContent = `${cities.length} cities`;

  const ovStyles = {
    "Yes/Done": "bg-emerald-100 text-emerald-800 border-emerald-300 font-semibold",
    "Yes/Pending": "bg-amber-100 text-amber-800 border-amber-300 font-semibold",
    "No/NA": "bg-slate-100 text-slate-700 border-slate-300 font-medium",
  };

  document.getElementById("cities-tbody").innerHTML = cities
    .map((c) => {
      const badgeHtml = c.current_status
        ? (() => {
            const b = getStatusBadge({ status: c.current_status, is_on_hold: c.is_on_hold, db_updated: c.db_updated });
            return `<span class="inline-block whitespace-nowrap px-2.5 py-1 text-xs rounded-full border ${b.cls}">${b.label}</span>`;
          })()
        : `<span class="text-slate-400">No active task</span>`;

      const ovVal = c.overlay_status || "No/NA";
      const ovCls = ovStyles[ovVal] || ovStyles["No/NA"];
      const overlaySelect = `<select data-city-id="${escHtml(c.city_id)}" onclick="event.stopPropagation()" onchange="updateCityOverlay(this.dataset.cityId, this.value)"
        class="px-2 py-1 text-xs rounded-lg border ${ovCls}">
        <option value="Yes/Done" ${ovVal === "Yes/Done" ? "selected" : ""}>Yes/Done</option>
        <option value="Yes/Pending" ${ovVal === "Yes/Pending" ? "selected" : ""}>Yes/Pending</option>
        <option value="No/NA" ${ovVal === "No/NA" ? "selected" : ""}>No/NA</option>
      </select>`;

      const overlayDateText = c.overlay_modified_date
        ? `<div class="text-[11px] text-slate-500 mt-0.5">${escHtml(c.overlay_modified_date)}</div>`
        : "";
      const overlayCell = `
        <div class="inline-flex items-center gap-1.5" onclick="event.stopPropagation()">
          ${overlaySelect}
          <button type="button" data-city-id="${escHtml(c.city_id)}" onclick="openOverlayDatePicker(this.dataset.cityId)" title="Set Overlay Modified Date"
            style="padding:4px 5px;line-height:1;" class="rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 inline-flex items-center justify-center">
            <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>
          </button>
          <input id="ov-date-${escHtml(c.city_id)}" data-city-id="${escHtml(c.city_id)}" type="date" value="${escHtml(c.overlay_modified_date || "")}" onchange="updateCityOverlayDate(this.dataset.cityId, this.value)"
            style="position:absolute;opacity:0;width:0;height:0;pointer-events:none;" />
        </div>
        ${overlayDateText}`;

      return `<tr class="hover:bg-slate-50 cursor-pointer" data-city-id="${escHtml(c.city_id)}" onclick="openCityModal(this.dataset.cityId)">
        <td class="px-4 py-2.5 font-mono font-semibold whitespace-nowrap">${escHtml(c.city_id)}</td>
        <td class="px-4 py-2.5 font-medium whitespace-nowrap">${escHtml(c.city_name)}</td>
        <td class="px-4 py-2.5 text-slate-500 whitespace-nowrap">${escHtml(c.county || "—")}</td>
        <td class="px-4 py-2.5 whitespace-nowrap">${escHtml(c.state)}</td>
        <td class="px-4 py-2.5 whitespace-nowrap relative">${overlayCell}</td>
        <td class="px-4 py-2.5 text-xs whitespace-nowrap">${badgeHtml}</td>
        <td class="px-4 py-2.5 font-semibold text-right whitespace-nowrap">${Number(c.total_tasks_count || 0)}</td>
      </tr>`;
    })
    .join("");
}

window.updateCityOverlay = async (cityId, overlayStatus) => {
  try {
    await apiFetch(`/api/cities/${cityId}/overlay`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overlay_status: overlayStatus }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.openOverlayDatePicker = (cityId) => {
  const inp = document.getElementById(`ov-date-${cityId}`);
  if (!inp) return;
  if (typeof inp.showPicker === "function") {
    try { inp.showPicker(); return; } catch (_) {}
  }
  inp.focus();
  inp.click();
};

window.updateCityOverlayDate = async (cityId, overlayModifiedDate) => {
  try {
    await apiFetch(`/api/cities/${cityId}/overlay`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overlay_modified_date: overlayModifiedDate || null }),
    });
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

window.openCityModal = async (cityId) => {
  const data = await apiFetch(`/api/cities/${cityId}`);
  const c = data.city;
  document.getElementById("modal-city-title").textContent = `${c.city_name}, ${c.state} (ID: ${c.city_id})`;
  document.getElementById("modal-city-meta").textContent =
    `County: ${c.county || "—"} | Overlay: ${c.overlay_status || "No/NA"} | Latest Modified: ${c.latest_modified_date || "—"} | Previous: ${c.prev_modified_date || "—"}`;

  const body = document.getElementById("modal-city-body");
  if (!data.tasks.length) {
    body.innerHTML = `<p class="text-sm text-slate-500">No update tasks recorded for this city yet.</p>`;
  } else {
    body.innerHTML = data.tasks
      .map((t) => {
        const b = getStatusBadge(t);
        const filesHtml = t.files
          .map(
            (f) => `<button type="button" data-stage="${escHtml(f.stage_type)}" onclick="downloadTaskFile(${Number(t.id)}, ${Number(f.id)}, this.dataset.stage)" class="text-xs px-2 py-1 bg-slate-100 hover:bg-slate-200 rounded border">
              ${escHtml(formatUnderscoreText(f.stage_type))} v${Number(f.version_no)} (${escHtml(f.original_folder_name)}) ↓
            </button>`
          )
          .join(" ");
        const qaHtml = (t.qa_reviews || [])
          .map((q) => `<div class="text-xs text-slate-600">QA (${escHtml(formatUnderscoreText(q.decision))}) by ${escHtml(q.qa_user_name || "QA")}: ${escHtml(q.comments || "—")}</div>`)
          .join("");
        const timelineHtml = t.timeline
          .map((ev) => {
            if (ev.event_type === "handoff") {
              const lbl = ev.metadata?.label || "Handoff";
              return `<li class="text-xs text-slate-700"><span class="font-mono text-slate-400">${escHtml(fmtDate(ev.created_at))}</span> — <strong>${escHtml(lbl)}</strong>: ${escHtml(ev.old_value || "")} → ${escHtml(ev.new_value || "")}</li>`;
            }
            return `<li class="text-xs text-slate-600"><span class="font-mono text-slate-400">${escHtml(fmtDate(ev.created_at))}</span> — <strong>${escHtml(formatUnderscoreText(ev.event_type))}</strong> by ${escHtml(ev.actor_name || "System")}</li>`;
          })
          .join("");

        return `<div class="border border-slate-200 rounded-xl p-4 space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="font-bold text-sm">Task #${Number(t.id)} — Month ${escHtml(t.reporting_month)}</div>
            <span class="px-2.5 py-0.5 text-xs font-semibold rounded-full border ${b.cls}">${escHtml(b.label)}</span>
          </div>
          <div class="text-xs text-slate-600">Data Assignee: ${escHtml(t.data_assignee_name || "—")} | QA Assignee: ${escHtml(t.qa_assignee_name || "—")} | DB Updated: ${t.db_updated ? "Yes (" + escHtml(fmtDate(t.db_updated_at)) + ")" : "No"}</div>
          <div class="text-xs text-slate-600">City Zones: <strong>${escHtml(t.city_zones ?? 0)}</strong> | Applied Zones: <strong>${escHtml(t.applied_zones ?? 0)}</strong> | Zones Covered: <strong>${escHtml(t.zones_covered ?? 0)}</strong>${t.qa_mistakes_notes ? ` | QA Notes: <span class="text-red-700">${escHtml(t.qa_mistakes_notes)}</span>` : ""}</div>
          ${qaHtml}
          <div class="flex flex-wrap gap-2 pt-1">${filesHtml || '<span class="text-xs text-slate-400">No files uploaded yet</span>'}</div>
          <ul class="pt-2 border-t border-slate-100 space-y-1">${timelineHtml}</ul>
        </div>`;
      })
      .join("");
  }
  document.getElementById("city-modal").classList.remove("hidden");
};

const EXCEPTION_SOURCES = {
  monthly_csv: "Monthly CSV Import",
  shp_folder_scan: "SHP Folder Scan",
  google_sheet_sync: "Google Sheets Sync",
};

const EXCEPTION_REASONS = {
  city_id_not_in_master: "City ID not found in Master List",
  missing_city_id: "Missing City ID",
  duplicate_row_in_csv: "Duplicate City row in Monthly CSV",
  unmatched_folder: "Unmatched City Folder",
  ambiguous_match: "Multiple Possible City Matches",
  invalid_folder_naming: "Invalid Folder Name (Expected STATE_CITY)",
  no_open_monthly_task: "No Open Monthly Task for City",
  duplicate_city_id_in_sheet: "Duplicate City ID in Google Sheet",
  invalid_modified_date: "Invalid Modified Date Format",
};

function formatUnderscoreText(val) {
  return (val || "—").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

async function loadExceptions() {
  const rows = await apiFetch("/api/dashboard/exceptions");
  document.getElementById("exceptions-tbody").innerHTML = rows
    .map(
      (r) => `<tr>
        <td class="px-3 py-2 font-medium text-slate-700">${escHtml(EXCEPTION_SOURCES[r.source_type] || formatUnderscoreText(r.source_type))}</td>
        <td class="px-3 py-2 font-mono">${escHtml(r.raw_identifier || r.reference_id || "—")}</td>
        <td class="px-3 py-2 text-red-700 font-medium">${escHtml(EXCEPTION_REASONS[r.error_reason] || formatUnderscoreText(r.error_reason))}</td>
        <td class="px-3 py-2">${escHtml(fmtDate(r.created_at))}</td>
        <td class="px-3 py-2 text-right">
          <button onclick="resolveExc(${Number(r.id)})" class="px-2 py-1 bg-slate-800 text-white rounded">Resolve</button>
        </td>
      </tr>`
    )
    .join("");
}

window.resolveExc = async (id) => {
  await apiFetch(`/api/dashboard/exceptions/${id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ resolution_note: "Reviewed by Admin" }),
  });
  loadExceptions();
};

async function loadSheetSettings() {
  const cfg = await apiFetch("/api/dashboard/sheets/settings");
  document.getElementById("gs-sheet-id").value = cfg.google_sheet_id || "";
  document.getElementById("gs-tab-name").value = cfg.google_sheet_tab || "Sheet1";
  document.getElementById("gs-interval").value = cfg.google_sheet_sync_interval_minutes || 30;
}

window.selectWorkloadTeam = (team) => {
  document.getElementById("workload-dropdown")?.classList.add("hidden");
  ["data", "qa", "db"].forEach((t) => {
    document.getElementById(`card-${t}-workload`)?.classList.toggle("hidden", t !== team);
  });
  switchTab("workload");
};

function switchTab(tab) {
  ACTIVE_TAB = tab;
  ["tracker", "cities", "workload", "progress", "admin"].forEach((t) => {
    document.getElementById(`tab-${t}`).classList.toggle("hidden", t !== tab);
  });
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    const isHidden = btn.classList.contains("hidden");
    const active = btn.dataset.tab === tab;
    const isDropdownBtn = btn.id === "tab-workload-btn";
    btn.className = active
      ? `tab-btn px-4 py-2 text-sm font-semibold rounded-lg bg-slate-900 text-white${isDropdownBtn ? " inline-flex items-center gap-1.5" : ""}`
      : `tab-btn px-4 py-2 text-sm font-semibold rounded-lg bg-white text-slate-700 border border-slate-200${isDropdownBtn ? " inline-flex items-center gap-1.5" : ""}`;
    if (isHidden) btn.classList.add("hidden");
  });
  if (tab === "progress" && PROGRESS_PIE_CHART) {
    PROGRESS_PIE_CHART.resize();
  }
}

// Event Bindings
document.getElementById("login-form").onsubmit = async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("login-error");
  errEl.classList.add("hidden");
  try {
    const res = await apiFetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: document.getElementById("login-email").value,
        password: document.getElementById("login-password").value,
      }),
    });
    TOKEN = res.access_token;
    sessionStorage.setItem("zoning_token", TOKEN);
    await initApp();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
};

document.getElementById("btn-logout").onclick = logout;
document.getElementById("btn-close-modal").onclick = () => document.getElementById("city-modal").classList.add("hidden");
document.querySelectorAll(".tab-btn").forEach((b) => {
  if (b.id === "tab-workload-btn") {
    b.onclick = (e) => {
      e.stopPropagation();
      document.getElementById("workload-dropdown")?.classList.toggle("hidden");
    };
  } else {
    b.onclick = () => {
      document.getElementById("workload-dropdown")?.classList.add("hidden");
      switchTab(b.dataset.tab);
    };
  }
});

[
  "filter-search",
  "filter-period",
  "filter-month",
  "filter-state",
  "filter-data-assignee",
  "filter-qa-assignee",
  "filter-db-updated",
  "filter-stale",
  "filter-overlay",
  "filter-no-active",
].forEach((id) => {
  document.getElementById(id).addEventListener("input", () => {
    FILTER_DB_UPDATED_OVERRIDE = "";
    FILTER_STATUS_OVERRIDE = "";
    document.getElementById("filter-month").classList.toggle("hidden", document.getElementById("filter-period").value !== "custom");
    refreshAll();
  });
});

document.getElementById("btn-upload-master").onclick = async () => {
  const f = document.getElementById("master-csv-file").files[0];
  if (!f) return alert("Select a CSV file first");
  const fd = new FormData();
  fd.append("file", f);
  try {
    const res = await apiUpload("/api/cities/import-master", fd, "upload-progress-master", f.size || 0);
    alert(`Master cities imported/updated: ${res.imported_or_updated}`);
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

document.getElementById("btn-upload-monthly").onclick = async () => {
  const month = document.getElementById("monthly-csv-month").value;
  const f = document.getElementById("monthly-csv-file").files[0];
  if (!month || !f) return alert("Select reporting month and CSV file");
  const fd = new FormData();
  fd.append("reporting_month", month);
  fd.append("file", f);
  try {
    const res = await apiUpload("/api/imports/monthly-csv", fd, "upload-progress-monthly", f.size || 0);
    alert(`Created ${res.tasks_created} tasks, flagged ${res.flagged_count} rows.`);
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

document.getElementById("btn-upload-shp").onclick = async () => {
  const zipFile = document.getElementById("shp-zip-file").files[0];
  const dirFiles = document.getElementById("shp-folder-dir").files;
  let uploadBlob = zipFile;
  let filename = zipFile ? zipFile.name : "shp_batch.zip";

  if (!uploadBlob && dirFiles.length) {
    const zip = new JSZip();
    for (const file of dirFiles) {
      zip.file(file.webkitRelativePath, file);
    }
    uploadBlob = await zip.generateAsync({ type: "blob" });
  }
  if (!uploadBlob) return alert("Select a SHP ZIP or folder");

  const fd = new FormData();
  fd.append("file", uploadBlob, filename);
  if (PENDING_UPLOAD_CONTEXT?.endpoint === "submit-updated") {
    fd.append("city_zones", String(Math.max(0, Number(document.getElementById("upload-city-zones").value || 0))));
    fd.append("applied_zones", String(Math.max(0, Number(document.getElementById("upload-applied-zones").value || 0))));
  }
  try {
    const res = await apiUpload("/api/imports/shp-package", fd, "upload-progress-shp", uploadBlob.size || 0);
    alert(`Matched: ${res.matched.length}, Flagged: ${res.flagged.length}, Skipped duplicates: ${res.skipped_duplicates.length}`);
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

document.getElementById("btn-refresh-exceptions").onclick = loadExceptions;
document.getElementById("btn-save-gs").onclick = async () => {
  try {
    await apiFetch("/api/dashboard/sheets/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        google_sheet_id: document.getElementById("gs-sheet-id").value,
        google_sheet_tab: document.getElementById("gs-tab-name").value,
        google_sheet_sync_interval_minutes: Number(document.getElementById("gs-interval").value),
      }),
    });
    alert("Google Sheets settings saved");
  } catch (e) {
    alert(e.message);
  }
};

document.getElementById("btn-sync-sheets").onclick = async () => {
  try {
    const res = await apiFetch("/api/dashboard/sheets/sync-now", { method: "POST" });
    alert(`Sync ${res.status}: checked ${res.cities_checked}, updated ${res.dates_updated}, errors ${res.errors_count}`);
    refreshAll();
  } catch (e) {
    alert(e.message);
  }
};

document.getElementById("btn-download-pie").onclick = () => {
  if (!PROGRESS_PIE_CHART) return alert("Chart is not ready yet");
  const url = PROGRESS_PIE_CHART.toBase64Image("image/png", 1.0);
  const a = document.createElement("a");
  a.href = url;
  a.download = "zoning_workflow_progress_chart.png";
  document.body.appendChild(a);
  a.click();
  a.remove();
};

document.getElementById("btn-download-progress").onclick = async () => {
  const period = document.getElementById("filter-period").value;
  const month = document.getElementById("filter-month").value;
  const state = document.getElementById("filter-state").value;
  const dbUpdated = FILTER_DB_UPDATED_OVERRIDE || document.getElementById("filter-db-updated").value;
  const params = new URLSearchParams({ period });
  if (period === "custom" && month) params.set("reporting_month", month);
  if (state) params.set("state", state);
  if (dbUpdated) params.set("db_updated", dbUpdated);

  try {
    const res = await fetch(`${API}/api/dashboard/monthly-progress/download?${params}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: res.statusText }));
      throw new Error(err.detail || "Download failed");
    }
    const disp = res.headers.get("Content-Disposition") || "";
    const match = disp.match(/filename="?([^"]+)"?/i);
    const filename = match ? match[1] : "monthly_progress.csv";

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    alert(e.message);
  }
};

async function loadUsersAdmin() {
  const tbody = document.getElementById("users-admin-tbody");
  if (!tbody) return;
  try {
    const users = await apiFetch("/api/auth/users");
    const leads = users.filter((u) => ["data_team_lead", "qa_team_lead", "db_team_lead"].includes(u.role));
    const leadSel = document.getElementById("usr-lead-id");
    if (leadSel) {
      leadSel.innerHTML = `<option value="">No Lead (for Leads)</option>` + leads.map((l) => `<option value="${Number(l.id)}">${escHtml(l.name)} (${escHtml(ROLE_LABELS[l.role] || l.role)})</option>`).join("");
    }
    tbody.innerHTML = users
      .map((u) => {
        const isMember = ["data_team", "team_lead_qa", "db_team"].includes(u.role);
        const targetLeadRole = u.role === "data_team" ? "data_team_lead" : u.role === "team_lead_qa" ? "qa_team_lead" : u.role === "db_team" ? "db_team_lead" : null;
        const matchingLeads = leads.filter((l) => l.role === targetLeadRole);
        const leadCell = isMember
          ? `<select onchange="updateUserLead(${Number(u.id)}, this.value)" class="px-2 py-1 text-xs border rounded bg-white"><option value="">Unlinked</option>${matchingLeads.map((l) => `<option value="${Number(l.id)}" ${u.lead_id === l.id ? "selected" : ""}>${escHtml(l.name)}</option>`).join("")}</select>`
          : `<span class="text-slate-400">—</span>`;
        const statusCls = u.is_active ? "text-emerald-700 font-semibold" : "text-red-600 font-semibold";
        return `<tr>
          <td class="px-3 py-2 font-medium">${escHtml(u.name)}</td>
          <td class="px-3 py-2 text-slate-600">${escHtml(u.email)}</td>
          <td class="px-3 py-2">${escHtml(ROLE_LABELS[u.role] || u.role)}</td>
          <td class="px-3 py-2">${leadCell}</td>
          <td class="px-3 py-2 ${statusCls}">${u.is_active ? "Active" : "Inactive"}</td>
          <td class="px-3 py-2 text-right space-x-1">
            ${u.role !== "admin" ? `<button type="button" data-user-name="${escHtml(u.name)}" onclick="editUserName(${Number(u.id)}, this.dataset.userName)" class="px-2 py-1 text-xs border rounded hover:bg-slate-50">Edit</button><button type="button" onclick="toggleUserActive(${Number(u.id)}, ${!u.is_active})" class="px-2 py-1 text-xs rounded ${u.is_active ? "bg-red-100 text-red-700" : "bg-emerald-100 text-emerald-700"}">${u.is_active ? "Deactivate" : "Activate"}</button>` : `<span class="text-slate-400">—</span>`}
          </td>
        </tr>`;
      })
      .join("");
  } catch (e) {
    console.error(e);
  }
}

window.toggleUserActive = async (userId, nextActive) => {
  try {
    await apiFetch(`/api/auth/users/${userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ is_active: nextActive }),
    });
    ASSIGNEES = await apiFetch("/api/tasks/assignees");
    loadUsersAdmin();
  } catch (e) {
    alert(e.message);
  }
};

window.updateUserLead = async (userId, leadId) => {
  try {
    await apiFetch(`/api/auth/users/${userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lead_id: leadId ? Number(leadId) : null }),
    });
    loadUsersAdmin();
  } catch (e) {
    alert(e.message);
  }
};

window.editUserName = async (userId, currentName) => {
  const name = prompt("Enter updated name:", currentName);
  if (!name || !name.trim()) return;
  try {
    await apiFetch(`/api/auth/users/${userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim() }),
    });
    ASSIGNEES = await apiFetch("/api/tasks/assignees");
    loadUsersAdmin();
  } catch (e) {
    alert(e.message);
  }
};

const btnCreateUser = document.getElementById("btn-create-user");
const usrRoleSel = document.getElementById("usr-role");
const usrLeadSel = document.getElementById("usr-lead-id");
if (usrRoleSel && usrLeadSel) {
  usrRoleSel.onchange = () => {
    const isLeadRole = ["data_team_lead", "qa_team_lead", "db_team_lead"].includes(usrRoleSel.value);
    if (isLeadRole) usrLeadSel.value = "";
  };
}
if (btnCreateUser) {
  btnCreateUser.onclick = async () => {
    const name = document.getElementById("usr-name").value.trim();
    const email = document.getElementById("usr-email").value.trim();
    const password = document.getElementById("usr-password").value;
    const role = document.getElementById("usr-role").value;
    const isLeadRole = ["data_team_lead", "qa_team_lead", "db_team_lead"].includes(role);
    const leadVal = isLeadRole ? "" : document.getElementById("usr-lead-id").value;
    if (!name || !email || password.length < 12) return alert("Enter name, valid email, and password (min 12 chars with a letter and number).");
    try {
      await apiFetch("/api/auth/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, password, role, lead_id: leadVal ? Number(leadVal) : null }),
      });
      document.getElementById("usr-name").value = "";
      document.getElementById("usr-email").value = "";
      document.getElementById("usr-password").value = "";
      if (usrLeadSel) usrLeadSel.value = "";
      ASSIGNEES = await apiFetch("/api/tasks/assignees");
      loadUsersAdmin();
      refreshAll();
    } catch (e) {
      alert(e.message);
    }
  };
}

initApp();
