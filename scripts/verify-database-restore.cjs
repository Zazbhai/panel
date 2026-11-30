"use strict";

// Exercise the actual bulk restore endpoint with in-memory storage and fake Firebase.
const assert = require("node:assert/strict");
const serverFixture = require("./server-fixture.cjs");

(async () => {
  const fixture = serverFixture();
  const active = "https://active.firebaseio.com";
  const recovered = "https://recovered.firebaseio.com";
  const locked = "https://locked.firebaseio.com";
  const unavailable = "https://unavailable.firebaseio.com";
  fixture.setRotation({ initialized: true, databaseUrls: [active], serviceUsage: {}, orders: [] });
  await fixture.context.getRuntimeStore();
  fixture.runtime.remember({ database: locked, deviceId: "saved", number: "9000000001" });
  fixture.fetch = async (url) => {
    const status = url.startsWith(locked) ? 423 : url.startsWith(unavailable) ? 503 : 200;
    return { status, ok: status === 200, text: async () => "{}" };
  };
  const endpoint = `/api/addDatabaseUrls?api_key=${fixture.apiKey}`;
  const response = await fixture.request(endpoint, {
    method: "POST", body: { databaseUrls: [active + "/", recovered, recovered + "///", locked, unavailable] }
  });
  assert.equal(response.status, 200);
  const result = JSON.parse(response.body);
  assert.deepEqual(result.results.map((item) => item.status), ["duplicate", "added", "duplicate", "error", "error"]);
  assert.match(result.results[3].reason, /HTTP 423/);
  assert.match(result.results[4].reason, /HTTP 503/);
  assert.deepEqual(fixture.runtime.metadata().databaseUrls, [active, recovered]);
  assert.equal(fixture.requests.filter((url) => url.startsWith(active)).length, 0);
  assert.equal(fixture.runtime.sql("SELECT COUNT(*) AS count FROM numbers").get().count, 1);

  const again = await fixture.request(endpoint, { method: "POST", body: { databaseUrls: [recovered, locked] } });
  assert.equal(again.status, 200);
  assert.deepEqual(JSON.parse(again.body).results.map((item) => item.status), ["duplicate", "error"]);
  assert.deepEqual(fixture.runtime.metadata().databaseUrls, [active, recovered]);
  console.log("PASS: bulk restoration deduplicates URLs, rejects HTTP 423/503, preserves saved mappings, and is safe to rerun.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
