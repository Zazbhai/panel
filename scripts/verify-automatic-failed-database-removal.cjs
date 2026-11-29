"use strict";

const assert = require("node:assert/strict");
const vm = require("node:vm");
const serverFixture = require("./server-fixture.cjs");

(async () => {
  const databases = ["https://repeatedly-failing.firebaseio.com", "https://healthy.firebaseio.com"];
  const fixture = serverFixture();
  fixture.setRotation({ initialized: true, databaseUrls: databases, serviceUsage: {}, orders: [] });
  await fixture.context.getRuntimeStore();
  fixture.runtime.remember({ database: databases[0], deviceId: "saved", number: "9000000103" });

  for (let attempt = 0; attempt < 3; attempt++) fixture.context.noteInventoryFailure(databases[0]);
  await vm.runInContext("automaticRotationRemovalPromise", fixture.context);

  assert.deepEqual(fixture.runtime.metadata().databaseUrls, [databases[1]],
    "Three consecutive inventory failures should automatically remove that URL from rotation");
  assert.equal(fixture.runtime.sql("SELECT COUNT(*) AS count FROM numbers").get().count, 1,
    "Automatic removal must preserve saved number mappings");

  const onlyDatabase = serverFixture();
  onlyDatabase.setRotation({ initialized: true, databaseUrls: [databases[0]], serviceUsage: {}, orders: [] });
  await onlyDatabase.context.getRuntimeStore();
  for (let attempt = 0; attempt < 3; attempt++) onlyDatabase.context.noteInventoryFailure(databases[0]);
  await vm.runInContext("automaticRotationRemovalPromise", onlyDatabase.context);
  assert.deepEqual(onlyDatabase.runtime.metadata().databaseUrls, [databases[0]],
    "Automatic removal must always leave at least one database in rotation");

  const transient = serverFixture();
  transient.setRotation({ initialized: true, databaseUrls: databases, serviceUsage: {}, orders: [] });
  await transient.context.getRuntimeStore();
  for (let attempt = 0; attempt < 3; attempt++) {
    const error = Object.assign(new Error("Firebase capacity temporarily unavailable"), { status: 503 });
    transient.context.noteInventoryFailure(databases[0], error);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(transient.runtime.metadata().databaseUrls, databases,
    "HTTP 503 capacity failures must not automatically remove a database");

  console.log("PASS: three consecutive inventory failures remove rotation URLs automatically while preserving mappings and the final URL.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
