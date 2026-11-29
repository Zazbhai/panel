"use strict";

const stockButton = document.getElementById("refreshStock");
const checkFreshStockButton = document.getElementById("checkFreshStock");
const removeFailedDatabasesButton = document.getElementById("removeFailedDatabases");
const stockStatus = document.getElementById("stockStatus");
const stockCounts = document.getElementById("stockCounts");
const stockSources = document.getElementById("stockSources");
const mappingPrefetchStatus = document.getElementById("mappingPrefetchStatus");
const priorityStockStatus = document.getElementById("priorityStockStatus");
const manualInventoryCheckStatus = document.getElementById("manualInventoryCheckStatus");
const databaseStockSearch = document.getElementById("databaseStockSearch");
const databaseStockRows = document.getElementById("databaseStockRows");
const databaseStockCount = document.getElementById("databaseStockCount");
const databaseStockPageLabel = document.getElementById("databaseStockPage");
const databaseStockPrevious = document.getElementById("databaseStockPrevious");
const databaseStockNext = document.getElementById("databaseStockNext");
const databaseFailureSearch = document.getElementById("databaseFailureSearch");
const databaseFailureRows = document.getElementById("databaseFailureRows");
const databaseFailureCount = document.getElementById("databaseFailureCount");
const databaseFailurePage = document.getElementById("databaseFailurePage");
const databaseFailurePrevious = document.getElementById("databaseFailurePrevious");
const databaseFailureNext = document.getElementById("databaseFailureNext");
const stockFields = {
  total: "stockTotal", online: "stockOnline", reserved: "stockReserved",
  offline: "stockOffline", needsCheck: "stockNeedsCheck"
};
const stockNumberFormat = new Intl.NumberFormat();
const stockTimeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const databaseStockPageSize = 100;
let stockHasTotals = false;
let databaseStockItems = [];
let databaseStockPageNumber = 0;
let databaseStockHasLoaded = false;
let databaseFailureItems = [];
let databaseFailurePageNumber = 0;
let databaseFailureCheckStatus = "idle";
let failedDatabasesRemoved = false;

function renderDatabaseFailures() {
  if (!databaseFailureRows) return;
  const query = databaseFailureSearch?.value.trim().toLowerCase() || "";
  const filtered = databaseFailureItems.filter((item) =>
    `${item.database} ${item.reason}`.toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(filtered.length / databaseStockPageSize));
  databaseFailurePageNumber = Math.min(databaseFailurePageNumber, pages - 1);
  databaseFailureCount.textContent = `${stockNumberFormat.format(filtered.length)} of ${stockNumberFormat.format(databaseFailureItems.length)} failures`;
  databaseFailurePage.textContent = `Page ${databaseFailurePageNumber + 1} of ${pages}`;
  databaseFailurePrevious.disabled = databaseFailurePageNumber === 0;
  databaseFailureNext.disabled = databaseFailurePageNumber + 1 >= pages;
  const fragment = document.createDocumentFragment();
  for (const item of filtered.slice(databaseFailurePageNumber * databaseStockPageSize,
    (databaseFailurePageNumber + 1) * databaseStockPageSize)) {
    const row = document.createElement("tr");
    for (const value of [item.database, item.reason, Number.isSafeInteger(item.checkedAt)
      ? new Date(item.checkedAt).toLocaleString() : "Unknown"]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      cell.title = value;
      row.append(cell);
    }
    fragment.append(row);
  }
  if (!filtered.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 3;
    cell.textContent = query ? "No matching failures."
      : databaseFailureCheckStatus === "idle" ? "Run a fresh check to see database failures."
        : databaseFailureCheckStatus === "running" ? "No failures recorded so far; check in progress."
          : "No database failures recorded in this check.";
    row.append(cell);
    fragment.append(row);
  }
  databaseFailureRows.replaceChildren(fragment);
}

function renderDatabaseStock() {
  if (!databaseStockRows) return;
  const query = databaseStockSearch?.value.trim().toLowerCase() || "";
  const filtered = databaseStockItems.filter((item) => item.database.toLowerCase().includes(query));
  const pageCount = Math.max(1, Math.ceil(filtered.length / databaseStockPageSize));
  databaseStockPageNumber = Math.min(databaseStockPageNumber, pageCount - 1);
  const start = databaseStockPageNumber * databaseStockPageSize;
  const rows = filtered.slice(start, start + databaseStockPageSize);
  databaseStockCount.textContent = `${stockNumberFormat.format(filtered.length)} of ${stockNumberFormat.format(databaseStockItems.length)} databases`;
  databaseStockPageLabel.textContent = `Page ${databaseStockPageNumber + 1} of ${pageCount}`;
  databaseStockPrevious.disabled = databaseStockPageNumber === 0;
  databaseStockNext.disabled = databaseStockPageNumber + 1 >= pageCount;
  if (!rows.length) {
    databaseStockRows.replaceChildren();
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 7;
    cell.textContent = query ? "No matching databases." : "No configured databases.";
    row.append(cell);
    databaseStockRows.append(row);
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const item of rows) {
    const row = document.createElement("tr");
    const url = document.createElement("td");
    url.textContent = item.database;
    url.title = item.database;
    row.append(url);
    for (const key of ["savedNumbers", "online", "reserved", "offline", "needsCheck"]) {
      const cell = document.createElement("td");
      cell.className = "database-stock-number";
      cell.textContent = stockNumberFormat.format(item[key]);
      row.append(cell);
    }
    const checked = document.createElement("td");
    checked.textContent = Number.isSafeInteger(item.checkedAt)
      ? stockTimeFormat.format(item.checkedAt)
      : "Never";
    row.append(checked);
    fragment.append(row);
  }
  databaseStockRows.replaceChildren(fragment);
}

async function loadDatabaseStockSummary() {
  if (!databaseStockRows) return;
  try {
    const response = await window.dashboardApiFetch("/api/stocks/databases");
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error || `Database stock request failed (HTTP ${response.status}).`);
    if (!Array.isArray(result.databaseStock)) {
      if (!databaseStockHasLoaded) databaseStockCount.textContent = "Loading database inventory…";
      return;
    }
    databaseStockItems = result.databaseStock.filter((item) => item && typeof item.database === "string"
      && ["savedNumbers", "online", "reserved", "offline", "needsCheck"]
        .every((key) => Number.isSafeInteger(item[key]) && item[key] >= 0));
    databaseStockHasLoaded = true;
    renderDatabaseStock();
  } catch (error) {
    if (!databaseStockHasLoaded) databaseStockCount.textContent = "Database breakdown unavailable; retrying.";
  }
}

async function loadManualInventoryCheckStatus() {
  if (!manualInventoryCheckStatus) return;
  try {
    const response = await window.dashboardApiFetch("/api/stocks/check");
    const state = await response.json();
    if (!response.ok || !state || typeof state.status !== "string") return;
    databaseFailureItems = Array.isArray(state.failures) ? state.failures.filter((item) =>
      item && typeof item.database === "string" && typeof item.reason === "string") : [];
    databaseFailureCheckStatus = state.status;
    failedDatabasesRemoved = state.status === "running" ? false : state.removalHandled === true;
    renderDatabaseFailures();
    manualInventoryCheckStatus.textContent = state.status === "running"
      ? `Checking all databases in parallel with inventory refill: ${stockNumberFormat.format(state.completed || 0)} of ${stockNumberFormat.format(state.total || 0)} checked; ${stockNumberFormat.format(state.failed || 0)} failed.`
      : state.status === "partial"
        ? `Fresh checks complete: ${stockNumberFormat.format(state.total || 0)} databases checked; ${stockNumberFormat.format(state.failed || 0)} failed.`
        : state.status === "complete" && state.total > 0
          ? `Fresh checks complete for ${stockNumberFormat.format(state.total)} databases.`
          : state.status === "failed"
            ? "The fresh database check failed. See server logs."
            : "";
    checkFreshStockButton.disabled = state.status === "running";
    removeFailedDatabasesButton.disabled = state.status === "running"
      || !["complete", "partial"].includes(state.status)
      || databaseFailureItems.length === 0
      || failedDatabasesRemoved;
  } catch {
    // The stock summary remains usable if progress status is unavailable.
  }
}

async function checkFreshStock() {
  if (checkFreshStockButton.disabled) return;
  failedDatabasesRemoved = false;
  checkFreshStockButton.disabled = true;
  manualInventoryCheckStatus.textContent = "Starting a fresh check of all databases…";
  try {
    const response = await window.dashboardApiFetch("/api/stocks/check", { method: "POST" });
    const state = await response.json();
    if (!response.ok) throw new Error(state?.error || `Fresh check failed (HTTP ${response.status}).`);
    await loadManualInventoryCheckStatus();
    await loadStock();
  } catch (error) {
    manualInventoryCheckStatus.textContent = error.message || "Could not start the fresh database check.";
    checkFreshStockButton.disabled = false;
  }
}

async function removeFailedDatabases() {
  const databaseUrls = [...new Set(databaseFailureItems.map((item) => item.database))];
  if (!databaseUrls.length || removeFailedDatabasesButton.disabled) return;
  const confirmed = window.confirm(
    `Remove ${stockNumberFormat.format(databaseUrls.length)} database${databaseUrls.length === 1 ? "" : "s"} that failed the latest stale check from rotation? Their saved stock records will remain stored.`
  );
  if (!confirmed) return;
  removeFailedDatabasesButton.disabled = true;
  manualInventoryCheckStatus.textContent = "Removing failed databases from rotation…";
  try {
    const response = await window.dashboardApiFetch("/api/stocks/remove-failed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error || `Could not remove failed databases (HTTP ${response.status}).`);
    const removed = Array.isArray(result.removed) ? result.removed.length : 0;
    failedDatabasesRemoved = true;
    removeFailedDatabasesButton.disabled = true;
    manualInventoryCheckStatus.textContent = removed
      ? `Removed ${stockNumberFormat.format(removed)} failed database${removed === 1 ? "" : "s"} from rotation. Saved inventory records remain stored.`
      : "None of the failed databases were still in rotation.";
    await loadStock();
  } catch (error) {
    manualInventoryCheckStatus.textContent = error.message || "Could not remove failed databases from rotation.";
    removeFailedDatabasesButton.disabled = false;
  }
}

async function loadStock() {
  if (stockButton.disabled) return;
  stockButton.disabled = true;
  // Keep previously loaded numbers visible during the periodic refresh.
  if (!stockHasTotals) stockCounts.setAttribute("aria-busy", "true");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await window.dashboardApiFetch("/api/stocks", { signal: controller.signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error || `Stock request failed (HTTP ${response.status}).`);
    if (![...Object.keys(stockFields), "databaseCount", "checkedAt"]
      .every((key) => Number.isSafeInteger(data?.[key]) && data[key] >= 0)) throw new Error();
    const updated = stockTimeFormat.format(data.checkedAt);
    for (const [key, id] of Object.entries(stockFields)) {
      document.getElementById(id).textContent = stockNumberFormat.format(data[key]);
    }
    stockSources.textContent = `${stockNumberFormat.format(data.databaseCount)} configured database${data.databaseCount === 1 ? "" : "s"}`;
    void loadDatabaseStockSummary();
    stockHasTotals = true;
    stockStatus.textContent = data.stale
      ? `Showing totals from ${updated}; refreshing in the background.`
      : data.total ? `Updated at ${updated}.` : "No numbers have been saved yet.";
    const prefetch = data.mappingPrefetch;
    if (prefetch && Number.isSafeInteger(prefetch.total) && Number.isSafeInteger(prefetch.completed)) {
      const hasFailureBreakdown = Number.isSafeInteger(prefetch.statusFailed)
        && Number.isSafeInteger(prefetch.discoveryFailed);
      const statusFailed = hasFailureBreakdown ? prefetch.statusFailed : 0;
      const discoveryFailed = hasFailureBreakdown ? prefetch.discoveryFailed : 0;
      const numberMismatches = Number.isSafeInteger(prefetch.numberMismatches) ? prefetch.numberMismatches : 0;
      const failureDetails = hasFailureBreakdown
        ? `${stockNumberFormat.format(statusFailed)} status refresh failures; ${stockNumberFormat.format(discoveryFailed)} number discovery failures; ${stockNumberFormat.format(numberMismatches)} client/message mismatches`
        : `${stockNumberFormat.format(prefetch.failed || 0)} inventory failures`;
      mappingPrefetchStatus.textContent = prefetch.status === "discovering"
        ? `Discovering mappings: ${stockNumberFormat.format(prefetch.discoveryCompleted || 0)} of ${stockNumberFormat.format(prefetch.discoveryTotal || prefetch.total)} databases scanned; ${stockNumberFormat.format(prefetch.mappings || 0)} mappings saved.`
        : prefetch.status === "running" || prefetch.status === "retrying"
        ? `Preparing inventory${prefetch.status === "retrying" ? "; retrying 503 databases" : ""}: ${stockNumberFormat.format(prefetch.completed)} of ${stockNumberFormat.format(prefetch.total)} status checks complete; discovery ${stockNumberFormat.format(prefetch.discoveryCompleted || 0)} of ${stockNumberFormat.format(prefetch.discoveryTotal || prefetch.total)}; ${stockNumberFormat.format(prefetch.mappings || 0)} number mappings saved; ${failureDetails}.`
        : prefetch.status === "partial"
          ? `Inventory preparation saved ${stockNumberFormat.format(prefetch.mappings || 0)} number mappings. ${failureDetails}.`
          : prefetch.status === "complete"
            ? `Inventory preparation complete: ${stockNumberFormat.format(prefetch.completed)} databases checked and ${stockNumberFormat.format(prefetch.mappings || 0)} mappings saved; ${stockNumberFormat.format(numberMismatches)} client/message mismatches.`
            : prefetch.status === "failed"
              ? "Inventory preparation failed before it completed. Check the server logs."
              : "Inventory preparation has not started.";
    }
    if (priorityStockStatus) {
      const priority = data.priorityStock;
      const entries = Array.isArray(priority?.services) ? priority.services.slice(0, 10) : [];
      priorityStockStatus.textContent = entries.length
        ? entries.map((entry) => {
          const ready = Number.isSafeInteger(entry.ready) ? stockNumberFormat.format(entry.ready) : "Checking";
          const target = Number.isSafeInteger(entry.target) ? stockNumberFormat.format(entry.target) : "—";
          return entry.service + ": " + ready + " / " + target
            + (entry.status === "retrying" ? " · retrying" : "");
        }).join("\n") + (priority.checkedAt ? "\nChecked at " + stockTimeFormat.format(priority.checkedAt) + "." : "")
        : "Waiting for service demand.";
    }
    await loadManualInventoryCheckStatus();
    stockStatus.classList.remove("error");
  } catch (error) {
    const detail = error.name === "AbortError" ? "The stock request timed out."
      : error.message || "The server could not be reached.";
    stockStatus.textContent = stockHasTotals
      ? `Showing previous totals. ${detail} Retrying automatically.`
      : `${detail} Retrying automatically.`;
    stockStatus.classList.add("error");
  } finally {
    clearTimeout(timeout);
    stockButton.disabled = false;
    stockCounts.setAttribute("aria-busy", "false");
  }
}

stockButton.addEventListener("click", loadStock);
databaseFailureSearch?.addEventListener("input", () => {
  databaseFailurePageNumber = 0;
  renderDatabaseFailures();
});
databaseFailurePrevious?.addEventListener("click", () => {
  databaseFailurePageNumber = Math.max(0, databaseFailurePageNumber - 1);
  renderDatabaseFailures();
});
databaseFailureNext?.addEventListener("click", () => {
  databaseFailurePageNumber += 1;
  renderDatabaseFailures();
});
checkFreshStockButton?.addEventListener("click", checkFreshStock);
removeFailedDatabasesButton?.addEventListener("click", removeFailedDatabases);
databaseStockSearch?.addEventListener("input", () => {
  databaseStockPageNumber = 0;
  renderDatabaseStock();
});
databaseStockPrevious?.addEventListener("click", () => {
  databaseStockPageNumber = Math.max(0, databaseStockPageNumber - 1);
  renderDatabaseStock();
});
databaseStockNext?.addEventListener("click", () => {
  databaseStockPageNumber += 1;
  renderDatabaseStock();
});
void loadStock();
setInterval(() => {
  if (document.visibilityState === "visible") void loadStock();
}, 5000);
