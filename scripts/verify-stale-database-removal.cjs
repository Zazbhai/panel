"use strict";

const assert = require("node:assert/strict");
const serverFixture = require("./server-fixture.cjs");

async function waitForCheck(fixture) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await fixture.request("/api/stocks/check", { admin: true });
    const state = JSON.parse(response.body);
    if (state.status !== "running") return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Fresh inventory check did not finish in time.");
}

(async () => {
  const databases = [
    "https://failed-a.firebaseio.com",
    "https://failed-b.firebaseio.com",
    "https://healthy.firebaseio.com"
  ];
  const fixture = serverFixture({ env: { NUMBER_MAPPING_PREFETCH_CONCURRENCY: "3" } });
  fixture.setRotation({ initialized: true, databaseUrls: databases, serviceUsage: {}, orders: [] });
  await fixture.context.getRuntimeStore();
  fixture.runtime.remember({ database: databases[0], deviceId: "saved-a", number: "9000000101" });
  fixture.runtime.remember({ database: databases[1], deviceId: "saved-b", number: "9000000102" });
  fixture.fetch = async (url) => {
    if (url.startsWith(databases[0]) || url.startsWith(databases[1])) {
      return { ok: false, status: 423, headers: { get: () => null } };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const unauthenticated = await fixture.request("/api/stocks/remove-failed", { method: "POST" });
  assert.equal(unauthenticated.status, 401, "Removal must require the dashboard admin session");

  const start = await fixture.request("/api/stocks/check", { method: "POST", admin: true });
  assert.equal(start.status, 202);
  const check = await waitForCheck(fixture);
  assert.equal(check.status, "partial");
  assert.equal(check.failures.length, 2);

  const remove = await fixture.request("/api/stocks/remove-failed", {
    method: "POST", admin: true, body: {}
  });
  assert.equal(remove.status, 200);
  assert.deepEqual(JSON.parse(remove.body).removed.sort(), databases.slice(0, 2).sort());
  assert.deepEqual(fixture.runtime.metadata().databaseUrls, [databases[2]],
    "Only failed URLs should be removed from rotation");
  assert.equal(fixture.runtime.sql("SELECT COUNT(*) AS count FROM numbers").get().count, 2,
    "Removing rotation URLs must preserve saved number mappings");

  const allFailed = serverFixture();
  allFailed.setRotation({ initialized: true, databaseUrls: databases.slice(0, 2), serviceUsage: {}, orders: [] });
  await allFailed.context.getRuntimeStore();
  allFailed.fetch = async () => ({ ok: false, status: 423, headers: { get: () => null } });
  await allFailed.request("/api/stocks/check", { method: "POST", admin: true });
  const allFailedCheck = await waitForCheck(allFailed);
  const blocked = await allFailed.request("/api/stocks/remove-failed", {
    method: "POST", admin: true, body: {}
  });
  assert.equal(blocked.status, 409, "The removal action must leave at least one database in rotation");
  assert.deepEqual(allFailed.runtime.metadata().databaseUrls, databases.slice(0, 2));

  console.log("PASS: stale-check failures can be removed from rotation with admin auth, preserving saved mappings and one remaining URL.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
