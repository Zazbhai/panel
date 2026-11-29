"use strict";

// Synthetic storage and networking only. This never starts the server or reads
// the production rotation, service configuration, credentials, or Firebase.
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const vm = require("node:vm");
const serverFixture = require("./server-fixture.cjs");

const database = "https://fixture.firebaseio.com";
const turn = () => new Promise(setImmediate);

async function inventoryFixture(count, age = 20000, suppressRefill = true) {
  const f = serverFixture();
  await f.context.getRuntimeStore();
  const now = Date.now();
  f.runtime.rememberBatch(Array.from({ length: count }, (_, index) => ({
    database, deviceId: `device-${index}`, number: String(9000000000 + index),
    now: now - age, verifiedAt: now
  })));
  // Discovery is separately tested. Keep it out of foreground timing checks.
  if (suppressRefill) f.context.refillNumberPool = async () => null;
  return f;
}

function configureService(f) {
  const filename = [...f.files.keys()].find((file) => file.endsWith("services.json"));
  f.files.set(filename, JSON.stringify([
    { id: "fixture", name: "fixture", enabled: true, template: "Code [OTP]" }
  ]));
}

(async () => {
  {
    const f = serverFixture();
    const database = "https://retry-503.firebaseio.com";
    f.context.noteInventoryFailure(database, { status: 503 });
    const retry = vm.runInContext(`inventoryFailureBackoff.get(${JSON.stringify(database)})`, f.context);
    assert(retry.retryAt <= Date.now() + 15100,
      "HTTP 503 inventory failures should retry on the next bounded pass, not back off for 30 seconds");
    assert.equal(retry.attempts, 1);
  }
  {
    const f = serverFixture();
    vm.runInContext("activeDatabaseReads = maximumConcurrentDatabaseReads", f.context);
    const databaseReads = Array.from({ length: 2050 }, () =>
      f.context.withDatabaseReadSlot(async () => "database-ok"));
    assert.equal(vm.runInContext("queuedDatabaseReads.length", f.context), 2050,
      "Firebase reads should queue beyond the former hard rejection limit");
    vm.runInContext("activeDatabaseReads = 0; drainDatabaseReadQueue()", f.context);
    assert((await Promise.all(databaseReads)).every((value) => value === "database-ok"));

    vm.runInContext("activeProviderReads = maximumConcurrentProviderReads", f.context);
    const providerReads = Array.from({ length: 2050 }, () =>
      f.context.withProviderReadSlot(async () => "provider-ok"));
    assert.equal(vm.runInContext("queuedProviderReads.length", f.context), 2050,
      "Provider reads should queue beyond the former hard rejection limit");
    vm.runInContext("activeProviderReads = 1; queuedProviderReads.shift()()", f.context);
    assert((await Promise.all(providerReads)).every((value) => value === "provider-ok"));
  }
  {
    const f = serverFixture({ env: {
      MAX_CONCURRENT_DATABASE_READS: "256",
      FOREGROUND_DATABASE_READ_RESERVE: "64",
      NUMBER_BACKGROUND_DATABASE_TIMEOUT_MS: "10000",
      NUMBER_MAPPING_PREFETCH_RATE_PER_MINUTE: "1000"
    } });
    assert.equal(vm.runInContext("numberMappingPrefetchConcurrency", f.context), 64,
      "The 1,000-databases-per-minute target should use a bounded worker pool sized for real throughput");
    const bounded = serverFixture({ env: {
      MAX_CONCURRENT_DATABASE_READS: "16",
      FOREGROUND_DATABASE_READ_RESERVE: "4",
      NUMBER_BACKGROUND_DATABASE_TIMEOUT_MS: "10000",
      NUMBER_MAPPING_PREFETCH_RATE_PER_MINUTE: "1000"
    } });
    assert.equal(vm.runInContext("numberMappingPrefetchConcurrency", bounded.context), 12,
      "Inventory concurrency must never consume the foreground read reserve");
    const highCapacity = serverFixture({ env: {
      MAX_CONCURRENT_DATABASE_READS: "1064",
      FOREGROUND_DATABASE_READ_RESERVE: "64",
      NUMBER_MAPPING_PREFETCH_CONCURRENCY: "1000",
      NUMBER_POOL_DATABASE_CONCURRENCY: "1000",
      PRIORITY_STOCK_DATABASE_CONCURRENCY: "1000"
    } });
    assert.equal(vm.runInContext("backgroundDatabaseReadLimit", highCapacity.context), 1000);
    assert.equal(vm.runInContext("numberMappingPrefetchConcurrency", highCapacity.context), 1000,
      "The prefetch worker pool may use its full configured background read capacity");
    assert.equal(vm.runInContext("numberPoolDatabaseConcurrency", highCapacity.context), 1000);
    assert.equal(vm.runInContext("priorityStockDatabaseConcurrency", highCapacity.context), 1000);
    const queueBounded = serverFixture({ env: {
      MAX_CONCURRENT_DATABASE_READS: "128",
      FOREGROUND_DATABASE_READ_RESERVE: "64",
      NUMBER_MAPPING_PREFETCH_CONCURRENCY: "1000"
    } });
    assert.equal(vm.runInContext("numberMappingPrefetchConcurrency", queueBounded.context), 1000,
      "Inventory can queue 1,000 logical database tasks while the shared read gate bounds active Firebase requests");
  }
  {
    const f = serverFixture();
    const databases = ["https://refill-slow.firebaseio.com", database];
    const state = { databaseUrls: databases, serviceUsage: {}, orders: [], reserved: [] };
    await f.context.getRuntimeStore();
    const started = [];
    let cancelled = 0;
    f.context.readActiveNumbers = async (database, _available, signal) => {
      started.push(database);
      if (database === databases[0]) {
        return new Promise((_resolve, reject) => {
          const abort = () => { cancelled++; reject(Object.assign(new Error("Cancelled"), { name: "AbortError" })); };
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      return { numbers: Array.from({ length: 32 }, (_, index) => ({
        deviceId: `refill-${index}`, number: String(9000000300 + index)
      })), messageReadFailures: 0 };
    };
    const controller = new AbortController();
    const refill = f.context.readActiveNumberInventories("fixture", state, 32, null, controller.signal, true);
    let timer;
    try {
      const result = await Promise.race([refill, new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 500);
      })]);
      assert(result, "Background refill must fetch a healthy database alongside a slow database");
      assert.equal(started.length, 2);
      assert.equal(cancelled, 1, "Reaching the prepared-stock target must stop unused refill reads");
      assert.equal(result.inventories[0].numbers.length, 32);
    } finally {
      clearTimeout(timer);
      controller.abort();
      await refill.catch(() => null);
    }
  }
  {
    const f = serverFixture();
    const databases = Array.from({ length: 5 }, (_, index) => `https://prefetch-${index}.firebaseio.com`);
    await f.context.getRuntimeStore();
    for (const database of databases) f.runtime.remember({ database, deviceId: `mapped-${database}`, number: "9000000001" });
    f.context.readRotationMetadata = async () => ({ databaseUrls: databases });
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    const started = [];
    let active = 0, peak = 0;
    f.fetch = async (url) => {
      const database = url.replace("/clients.json", "");
      if (String(url).endsWith("/clients.json")) started.push(database);
      peak = Math.max(peak, ++active);
      try {
        if (database === databases[0]) await slow;
        return { ok: true, status: 200, json: async () => ({}) };
      } finally { active--; }
    };
    const preparation = f.context.prefetchAllNumberMappings();
    try {
      await turn();
      assert.equal(started.length, 5, "A slow database must not block the next database in a free prefetch lane");
      assert(f.mappingPrefetchState().completed >= 4,
        "Progress should advance across the independent fast database checks");
      assert(peak >= 1, "Status preparation should start a worker lane");
    } finally {
      releaseSlow();
      await preparation;
    }
  }
  {
    const f = serverFixture();
    const databases = ["https://prefetch-slow.firebaseio.com", "https://prefetch-fast.firebaseio.com"];
    await f.context.getRuntimeStore();
    f.context.readRotationMetadata = async () => ({ databaseUrls: databases });
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    f.fetch = async (url) => {
      if (url.startsWith(databases[0])) await slow;
      const clients = url.startsWith(databases[1])
        ? { device: { status: true, mobNo: "9000000010" } }
        : {};
      return { ok: true, status: 200, json: async () => clients };
    };
    const preparation = f.context.prefetchAllNumberMappings();
    try {
      for (let attempt = 0; attempt < 20 && !f.runtime.candidates({
        service: "fixture", databases, limit: 10, freshOnly: true
      }).length; attempt++) await turn();
      assert.equal(f.runtime.candidates({ service: "fixture", databases, limit: 10, freshOnly: true }).length, 1,
        "A fast database should become usable while another database's status request is still pending");
      assert.equal(f.mappingPrefetchState().completed, 1,
        "Status progress should continue independently of number discovery");
    } finally {
      releaseSlow();
      await preparation;
    }
  }
  {
    const f = serverFixture();
    const databases = [
      "https://available-a.firebaseio.com",
      "https://overloaded.firebaseio.com",
      "https://available-b.firebaseio.com"
    ];
    f.setRotation({ initialized: true, databaseUrls: databases, serviceUsage: {}, orders: [] });
    await f.context.getRuntimeStore();
    f.context.readRotationMetadata = async () => ({ databaseUrls: databases });
    f.context.setTimeout = (callback, delay) => {
      if (delay <= 2499) setImmediate(callback);
      return { unref() {} };
    };
    f.fetch = async (url) => url.startsWith(databases[1])
      ? { ok: false, status: 503, headers: { get: () => null } }
      : { ok: true, status: 200, json: async () => ({}) };
    await f.context.prefetchAllNumberMappings();
    assert.deepEqual(f.runtime.metadata().databaseUrls, [databases[0], databases[2], databases[1]],
      "Databases returning HTTP 503 should be retained but moved to the end of rotation");
  }
  {
    const f = serverFixture();
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    const saved = [];
    let messageReads = 0, active = 0, peak = 0;
    f.fetch = async (url) => {
      if (url.endsWith("/clients.json")) return {
        ok: true, status: 200, json: async () => Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
          `rolling-${index}`, { status: true }
        ]))
      };
      const readIndex = messageReads++;
      peak = Math.max(peak, ++active);
      try {
        if (readIndex === 0) await slow;
        return { ok: true, status: 200, json: async () => ({
          sms: { message: `Jio number ${9000000100 + readIndex}`, timestamp: Date.now() }
        }) };
      } finally { active--; }
    };
    const scan = f.context.readActiveNumbers(database, () => true, null, 100, null, true,
      async (candidates) => { saved.push(...candidates); });
    try {
      for (let index = 0; index < 50 && saved.length < 7; index++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.equal(saved.length, 7, "Fast device mappings must be saved while another device read is pending");
      assert.equal(messageReads, 8, "Every free device lane should immediately fetch another mapping");
      assert(peak <= 4, "Device discovery must keep the default bounded concurrency");
    } finally {
      releaseSlow();
      const result = await scan;
      assert.equal(result.numbers.length, 8);
    }
  }
  {
    const f = serverFixture();
    const databases = Array.from({ length: 6 }, (_, index) => `https://allocation-${index}.firebaseio.com`);
    f.setRotation({ initialized: true, databaseUrls: databases, serviceUsage: {}, orders: [] });
    await f.context.getRuntimeStore();
    f.context.refillNumberPool = async () => null;
    f.runtime.rememberBatch(databases.map((database, index) => ({
      database, deviceId: `rolling-${index}`, number: String(9000000200 + index),
      now: Date.now() - 20000 - index * 100, verifiedAt: Date.now()
    })));
    let cancelled = 0;
    f.fetch = async (url, { signal }) => {
      assert(url.includes("/clients/rolling-"), "Allocation must check saved device status without reading messages");
      const index = Number(url.match(/rolling-(\d+)\.json$/)[1]);
      if (index === 0) return { ok: false, status: 503, headers: { get: () => null } };
      if (index === 3 || index === 4) return {
        ok: true, status: 200, json: async () => ({ status: index === 4 })
      };
      assert(index < 3, "The first successful candidate should stop speculative reads");
      assert(index === 1 || index === 2, "A free check lane should reach the next database after a failure");
      return new Promise((_resolve, reject) => {
        const abort = () => { cancelled++; reject(Object.assign(new Error("Cancelled"), { name: "AbortError" })); };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    };
    const controller = new AbortController();
    const allocation = f.context.findAvailableActiveNumber("fixture", controller.signal, null,
      Date.now() + 4000, { cachedOnly: true });
    let timer;
    try {
      const order = await Promise.race([allocation, new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 500);
      })]);
      assert(order, "A free status-check lane must reach an online fifth database without waiting for the three slow databases");
      assert.equal(order.databaseUrl, databases[4]);
      await turn();
      assert.equal(cancelled, 2, "Winning an atomic claim must cancel only the remaining losing online checks");
      assert.equal(f.runtime.snapshot().orders.length, 1);
    } finally {
      clearTimeout(timer);
      controller.abort();
      await allocation.catch(() => null);
    }
  }
  {
    const f = serverFixture();
    await f.context.getRuntimeStore();
    const databases = Array.from({ length: 3 }, (_, index) => `https://progress-${index}.firebaseio.com`);
    f.runtime.setMetadata({ initialized: true, databaseUrls: databases });
    f.runtime.saveInventoryProgress({ progress: {
      status: "running", total: 3, completed: 2, failed: 1, mappings: 17,
      discoveryTotal: 3, discoveryCompleted: 1, updatedAt: Date.now()
    } });
    const stocks = await f.context.refreshStockSummarySnapshot();
    assert.equal(stocks.mappingPrefetch.completed, 2,
      "A non-leader server process should report shared in-progress checks");
    assert.equal(stocks.mappingPrefetch.failed, 1,
      "A non-leader server process should include failures before any successful checks are saved");
  }
  {
    const f = serverFixture();
    const names = Array.from({ length: 10 }, (_, index) => "service-" + index);
    f.context.readConfiguredServices = async () => ({ services: names.map((name) => ({
      name, enabled: true, template: "code [OTP]"
    })) });
    f.context.readRotationMetadata = async () => ({ databaseUrls: [database] });
    const warmed = [];
    f.context.refillNumberPool = async (service) => { warmed.push(service); };
    await f.context.warmNumberPools();
    assert.equal(new Set(warmed).size, 8,
      "Startup warming should stay bounded to the configured service batch");
    assert(warmed.every((name) => names.includes(name)));
    assert.equal(warmed.length, 8);
  }
  {
    const f = serverFixture();
    const databases = ["https://cooling.firebaseio.com", "https://healthy.firebaseio.com"];
    await f.context.getRuntimeStore();
    f.context.readRotationMetadata = async () => ({ databaseUrls: databases });
    f.context.readConfiguredServices = async () => ({ services: [{
      name: "fixture", enabled: true, template: "code [OTP]"
    }] });
    f.context.refillNumberPool = async () => 1;
    vm.runInContext(`
      numberMappingPrefetchPromise = new Promise(() => {});
      slowDatabases.set(${JSON.stringify(databases[0])}, { expiresAt: Date.now() + 30000 });
    `, f.context);
    await f.context.warmNumberPools();
    const checked = [];
    f.context.readActiveNumbers = async (database) => {
      checked.push(database);
      return { numbers: database === databases[0] ? [{
        database, deviceId: "device", number: "9000000011"
      }] : [], messageReadFailures: 0 };
    };
    await f.context.readActiveNumberInventories("fixture", {
      databaseUrls: databases, serviceUsage: {}, orders: []
    }, 2, null, null, true, false, 1, 1);
    assert.deepEqual(checked, databases.slice().reverse(),
      "Background refill should scan healthy databases first, then continue into temporarily slow databases");
  }
  {
    const f = serverFixture();
    let timerIntervals = 0;
    let warmups = 0;
    f.context.setInterval = () => { timerIntervals++; return { unref() {} }; };
    f.context.readConfiguredServices = async () => ({ services: [] });
    f.context.readRotationMetadata = async () => ({ databaseUrls: [database] });
    f.context.warmNumberPools = async () => { warmups++; };
    f.context.startNumberPoolWarmup();
    await turn();
    await turn();
    assert.equal(warmups, 1, "Startup warming runs once rather than continuously polling databases");
    assert.equal(timerIntervals, 0, "Number inventory must not use a periodic scan timer");
  }
  {
    const f = new serverFixture();
    await f.context.getRuntimeStore();
    f.fetch = async (url) => {
      if (url.endsWith("/clients.json")) return {
        ok: true, status: 200, json: async () => Object.fromEntries(Array.from({ length: 60 }, (_, index) => [
          `prefetch-${index}`, { status: true }
        ]))
      };
      const deviceId = decodeURIComponent(url.split("/messages/")[1].split(".json")[0]);
      const index = Number(deviceId.split("-")[1]);
      return { ok: true, status: 200, json: async () => ({
        sms: { message: `Jio number ${9000000000 + index}`, timestamp: Date.now() }
      }) };
    };
    await f.context.prefetchAllNumberMappings();
    const ready = f.runtime.candidates({
      service: "jio", databases: [database], limit: 100, freshOnly: true
    });
    assert.equal(ready.length, 60,
      "The completed inventory pass must persist newly discovered active mappings");
    assert.equal(f.mappingPrefetchState().mappings, 60,
      "Inventory progress must include mappings discovered during the pass");
    assert.equal(f.requests.filter((url) => url.includes("/messages/")).length, 60,
      "The post-status discovery pass must fetch message histories for unmapped devices");
  }
  {
    const f = serverFixture();
    let refills = 0;
    f.context.fillNumberPool = async () => { refills++; return 1; };
    await f.context.refillNumberPool("event-service");
    await f.context.refillNumberPool("event-service");
    assert.equal(refills, 1, "A refill below the ready-stock threshold should cool down instead of rescanning repeatedly");
  }
  {
    const f = new serverFixture();
    await f.context.getRuntimeStore();
    const mappings = Array.from({ length: 3 }, (_, index) => ({
      database, deviceId: `saved-${index}`, number: String(9000000400 + index)
    }));
    f.runtime.rememberBatch(mappings);
    const online = { "saved-0": { status: true }, "saved-1": { status: false }, "saved-2": { status: true } };
    f.fetch = async (url) => {
      if (String(url).includes("/messages/")) {
        const deviceIndex = Number(String(url).match(/saved-(\d+)/)?.[1]);
        return { ok: true, status: 200, json: async () => ({ latest: {
          message: `Mobile Number: ${9000000400 + deviceIndex}`, timestamp: Date.now()
        } }) };
      }
      assert.equal(url, database + "/clients.json", "Recurring refresh should fetch client status first");
      return { ok: true, status: 200, json: async () => online };
    };
    await f.context.prefetchAllNumberMappings();
    const stock = f.runtime.stockSummary({ onlineTtl: 60000 });
    assert.equal(stock.total, 3);
    assert.equal(stock.online, 2,
      "Background refresh must make saved online mappings available in local stock");
    assert.equal(f.runtime.candidates({ service: "saved-service", databases: [database],
      limit: 10, freshOnly: true }).length, 2);
    assert.equal(f.requests.length, 3,
      "Inventory should verify messages only for saved mappings whose clients are online and lack phone fields");
  }
  {
    const f = await inventoryFixture(12, 20000, false);
    f.fetch = async (url) => {
      assert.equal(url, database + "/clients.json",
        "Refreshing stale prepared mappings should read client online state only");
      return {
        ok: true, status: 200, json: async () => Object.fromEntries(Array.from({ length: 12 }, (_, index) => [
          `device-${index}`, { status: true }
        ]))
      };
    };
    const readyCount = await f.context.fillNumberPool("fixture");
    assert(readyCount >= 8,
      "Stale saved mappings must be refreshed into ready inventory instead of being mistaken for prepared stock");
    assert.equal(f.requests.length, 1,
      "A bulk online-state refresh should use one clients snapshot and no message-history reads");
    assert.equal(f.runtime.candidates({
      service: "fixture", databases: [database], limit: 20, freshOnly: true
    }).length, 12);
  }
  {
    const f = await inventoryFixture(0, 20000, false);
    configureService(f);
    f.context.requestNumberPoolRefresh = () => {};
    f.context.setTimeout = (callback) => setTimeout(callback, 200);
    f.context.clearTimeout = clearTimeout;
    const databaseUrls = f.runtime.metadata().databaseUrls;
    const devices = Object.fromEntries(Array.from({ length: 4 }, (_, index) => [
      "cold-device-" + index, { status: true }
    ]));
    f.fetch = async (url) => {
      if (url.endsWith("/clients.json")) return { ok: true, status: 200, json: async () => devices };
      const deviceId = decodeURIComponent(url.split("/messages/")[1].split(".json")[0]);
      const index = Number(deviceId.slice("cold-device-".length));
      return { ok: true, status: 200, json: async () => ({
        sms: { message: "Jio number 900000000" + index, timestamp: Date.now() }
      }) };
    };
    const startedAt = Date.now();
    const response = await f.request(`/stubs/handler_api.php?action=getNumber&service=fixture&api_key=${f.apiKey}`);
    assert.equal(response.status, 200);
    assert.equal(response.body, "NO_NUMBERS",
      "A cold API request must not read messages; background discovery owns mapping extraction");
    assert(Date.now() - startedAt < 500, "A mapping-only request should return immediately");
    assert(f.requests.every((url) => !url.includes("/messages/")),
      `Customer number requests must never fetch message history: ${f.requests.join(",")}`);
  }
  {
    const f = serverFixture();
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    const first = f.context.withServiceAllocationLock("fixture", () => hold);
    await turn();
    const controller = new AbortController();
    let cancelledRan = false;
    const cancelled = f.context.withServiceAllocationLock("fixture", async () => {
      cancelledRan = true;
    }, controller.signal);
    const rejection = assert.rejects(cancelled, { code: "ALLOCATION_TIMEOUT" });
    controller.abort();
    await rejection;
    let lastRan = false;
    const last = f.context.withServiceAllocationLock("fixture", async () => { lastRan = true; });
    try {
      await turn();
      assert.equal(lastRan, false, "Cancelling a waiter must not unlock an earlier allocation");
      assert.equal(cancelledRan, false, "A cancelled waiter must never run its allocation");
    } finally {
      release();
      await Promise.all([first, last]);
    }
    assert.equal(lastRan, true, "The queue must progress after the active allocation finishes");
  }
  {
    const f = serverFixture();
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    const first = f.context.withServiceAllocationLock("fixture", () => hold);
    await turn();
    const controller = new AbortController();
    let cancelledRan = false;
    const cancelled = f.context.withServiceAllocationLock("fixture", async () => {
      cancelledRan = true;
    }, controller.signal);
    const rejection = assert.rejects(cancelled, { code: "ALLOCATION_TIMEOUT" });
    controller.abort();
    await rejection;
    let lastRan = false;
    const last = f.context.withServiceAllocationLock("fixture", async () => { lastRan = true; });
    try {
      await turn();
      assert.equal(lastRan, false, "Cancelling a cold-scan waiter must not unlock the active scan");
      assert.equal(cancelledRan, false, "A cancelled cold-scan waiter must never run");
    } finally {
      release();
      await Promise.all([first, last]);
    }
    assert.equal(lastRan, true, "The cold-scan queue must progress after the active scan finishes");
  }
  {
    const f = serverFixture();
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    const occupied = Array.from({ length: 32 }, () =>
      f.context.withDatabaseReadSlot(() => hold));
    await turn();
    const controller = new AbortController();
    let cancelledRan = false;
    const cancelled = f.context.withDatabaseReadSlot(async () => {
      cancelledRan = true;
    }, controller.signal);
    const rejection = assert.rejects(cancelled, { code: "ALLOCATION_TIMEOUT" });
    controller.abort();
    await rejection;
    let nextRan = false;
    const next = f.context.withDatabaseReadSlot(async () => { nextRan = true; });
    release();
    await Promise.all([...occupied, next]);
    assert.equal(cancelledRan, false, "An aborted read must leave the queue without running");
    assert.equal(nextRan, true, "Cancelling a read must not lose a database-read slot");
  }
  {
    const f = serverFixture();
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    const active = Array.from({ length: 32 }, () => f.context.withDatabaseReadSlot(() => hold));
    await turn();
    const order = [];
    const background = f.context.withDatabaseReadSlot(async () => { order.push("background"); }, null, 1);
    const api = f.context.withDatabaseReadSlot(async () => { order.push("api"); }, null, 0);
    release();
    await Promise.all([...active, api, background]);
    assert.deepEqual(order, ["api", "background"],
      "An API read queued during global inventory prefetch must run before queued background reads");
  }
  {
    const f = serverFixture({ env: { MAX_CONCURRENT_DATABASE_READS: "4" } });
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    let backgroundStarted = 0;
    const background = Array.from({ length: 3 }, () => f.context.withDatabaseReadSlot(async () => {
      backgroundStarted++;
      await hold;
    }, null, 1));
    await turn();
    assert.equal(backgroundStarted, 2,
      "Background reads must stop at the configured foreground reserve");
    let foregroundStarted = false;
    const foreground = f.context.withDatabaseReadSlot(async () => { foregroundStarted = true; });
    await turn();
    assert.equal(foregroundStarted, true,
      "A foreground read must start while inventory reads are still in progress");
    release();
    await Promise.all([...background, foreground]);
    assert.equal(backgroundStarted, 3, "Queued background work should continue after capacity is released");
  }
  {
    const f = await inventoryFixture(4);
    f.fetch = async (url) => {
      assert(url.startsWith(database + "/clients/device-"), "Allocation must verify saved device IDs");
      const deviceId = decodeURIComponent(url.split("/clients/")[1].split(".json")[0]);
      return { ok: true, status: 200, json: async () => ({ status: true, deviceId }) };
    };
    const order = await f.context.findAvailableActiveNumber("fixture", null, null,
      Date.now() + 4500, { cachedOnly: true });
    assert(order, "A saved mapping with an online device should allocate");
    assert.equal(order.number, "9000000000");
    assert.equal(f.runtime.snapshot().orders.length, 1);
    assert(f.requests.length <= 4, "Only a bounded set of device-status reads should be needed");
  }
  {
    const f = await inventoryFixture(4);
    f.fetch = async (url) => {
      assert(url.startsWith(database + "/clients/device-"));
      const deviceId = decodeURIComponent(url.split("/clients/")[1].split(".json")[0]);
      return { ok: true, status: 200, json: async () => ({ status: true, deviceId }) };
    };
    const orders = await Promise.all(["one", "two", "three", "four"].map((service) =>
      f.context.findAvailableActiveNumber(service, null, null,
        Date.now() + 4500, { cachedOnly: true })));
    assert(orders.every(Boolean), "Losing a cross-service claim must try another confirmed candidate");
    assert.equal(new Set(orders.map((order) => order.number)).size, 4,
      "Parallel services must not issue duplicate number leases");
    assert(f.requests.length <= 4, "Parallel services should share a bounded set of candidate checks");
  }
  {
    const f = await inventoryFixture(300);
    const candidates = f.runtime.candidates({ service: "late-online", databases: [database], limit: 300 });
    assert.equal(candidates.length, 300);
    f.fetch = async (url) => {
      const deviceId = decodeURIComponent(url.split("/clients/")[1].split(".json")[0]);
      const index = Number(deviceId.slice("device-".length));
      return { ok: true, status: 200, json: async () => ({ status: index === 199 }) };
    };
    const allocation = await f.context.findAvailableActiveNumber("late-online", null, null,
      Date.now() + 5000, { cachedOnly: true });
    assert(allocation, "An online number later in a large unlocked pool must be found");
    assert.equal(allocation.number, "9000000199",
      "Allocation must continue past offline candidates instead of stopping after the first four");
  }
  {
    const f = await inventoryFixture(10000);
    f.fetch = async (url) => {
      const deviceId = decodeURIComponent(url.split("/clients/")[1].split(".json")[0]);
      const index = Number(deviceId.slice("device-".length));
      return { ok: true, status: 200, json: async () => ({ status: index === 9999 }) };
    };
    const allocation = await f.context.findAvailableActiveNumber("ten-thousand", null, null,
      Date.now() + 10000, { cachedOnly: true });
    assert(allocation, "A healthy mapping beyond the first 8192 candidates must still be found");
    assert.equal(allocation.number, "9000009999");
  }
  {
    const f = await inventoryFixture(1);
    configureService(f);
    f.context.requestNumberPoolRefresh = () => {};
    f.fetch = async (url) => {
      assert.equal(url, database + "/clients/device-0.json");
      return { ok: true, status: 200, json: async () => ({ status: true }) };
    };
    const responses = await Promise.all(Array.from({ length: 64 }, () =>
      f.request(`/stubs/handler_api.php?action=getNumber&service=fixture&api_key=${f.apiKey}`)
    ));
    const allocations = responses.filter((response) => response.body.startsWith("ACCESS_NUMBER:"));
    assert.equal(allocations.length, 1,
      "64 simultaneous API requests competing for one number must create exactly one successful allocation");
    const [, orderId, number] = allocations[0].body.split(":");
    assert(number);
    const activeOrders = f.runtime.snapshot().orders.filter((order) => order.status === "active");
    assert.equal(activeOrders.length, 1, "The SQLite order history must have exactly one live order");
    assert.equal(activeOrders[0].orderId, orderId);
    assert.equal(activeOrders[0].number, number);
    assert.equal(f.runtime.sql("SELECT COUNT(*) AS n FROM leases WHERE expires_at>? AND number=?")
      .get(Date.now(), number).n, 1, "Exactly one unexpired lease must own the allocated number");
    assert.equal(f.runtime.sql("SELECT COUNT(*) AS n FROM orders WHERE number=? AND status='active'")
      .get(number).n, 1, "The active-order uniqueness invariant must hold under API load");
  }
  {
    const f = await inventoryFixture(128, 0);
    const devices = Object.fromEntries(Array.from({ length: 128 }, (_, index) => [
      `device-${index}`, { status: true }
    ]));
    f.fetch = async (url) => {
      assert.equal(url, database + "/clients.json");
      return { ok: true, status: 200, json: async () => devices };
    };
    await f.context.readActiveNumbers(database, () => true, null, 128);
    const orders = await Promise.all(Array.from({ length: 128 }, () =>
      f.context.findAvailableActiveNumber("fixture", null, null, Date.now() + 4500, { cachedOnly: true })));
    assert(orders.every(Boolean), "Concurrent same-service calls must move past candidates another call just claimed");
    assert.equal(new Set(orders.map((order) => order.number)).size, 128,
      "Atomic claims should issue a unique number to each parallel request");
    assert.equal(f.requests.length, 1, "Concurrent warm allocations should not scan Firebase");
  }
  {
    const f = await inventoryFixture(128, 0);
    const devices = Object.fromEntries(Array.from({ length: 128 }, (_, index) => [
      `device-${index}`, { status: true }
    ]));
    f.fetch = async (url) => {
      assert.equal(url, database + "/clients.json");
      return { ok: true, status: 200, json: async () => devices };
    };
    await f.context.readActiveNumbers(database, () => true, null, 128);
    const orders = await Promise.all(Array.from({ length: 100 }, () =>
      f.context.findAvailableActiveNumber("rush-service", null, null, Date.now() + 10000, { cachedOnly: true })
    ));
    assert(orders.every(Boolean), "A prepared stock of 128 mappings must serve 100 concurrent allocations");
    assert.equal(new Set(orders.map((order) => order.number)).size, 100,
      "The 100 allocated orders must each receive a distinct number");
    assert.equal(f.requests.length, 1,
      "Prepared stock must serve the 100-order burst without foreground Firebase calls");
  }
  {
    const f = await inventoryFixture(128, 0);
    const devices = Object.fromEntries(Array.from({ length: 128 }, (_, index) => [
      `device-${index}`, { status: true }
    ]));
    f.fetch = async (url) => {
      assert.equal(url, database + "/clients.json");
      return {
        ok: true, status: 200,
        // Exercise a snapshot excluded from the shared object cache.
        headers: { get: (name) => name === "content-length" ? String(2 * 1024 * 1024) : null },
        json: async () => devices
      };
    };
    await f.context.readActiveNumbers(database, () => true, null, 128);
    const readsBefore = f.requests.length;
    const started = performance.now();
    const elapsed = [];
    const orders = await Promise.all(Array.from({ length: 128 }, async () => {
      const order = await f.context.findAvailableActiveNumber("fixture", null, null,
        Date.now() + 4500, { cachedOnly: true });
      elapsed.push(performance.now() - started);
      return order;
    }));
    assert(orders.every(Boolean), "A warm inventory must serve a burst of available numbers");
    assert.equal(new Set(orders.map((order) => order.number)).size, 128,
      "Concurrent callers must receive distinct leased numbers");
    assert.equal(f.requests.length, readsBefore,
      "Fresh inventory must allocate without another upstream read, even if the snapshot is not cached");
    elapsed.sort((a, b) => a - b);
    console.log(`Synthetic warm inventory: 128 unique allocations, 0 foreground upstream reads, p95 ${elapsed[Math.ceil(elapsed.length * .95) - 1].toFixed(1)} ms (in-memory fixture).`);
  }
  {
    const f = await inventoryFixture(1, 0);
    f.fetch = async (url) => {
      assert.equal(url, database + "/clients.json");
      return { ok: true, status: 200, json: async () => ({}) };
    };
    await f.context.readActiveNumbers(database);
    assert.equal(f.runtime.candidates({ service: "fixture", databases: [database] }).length, 1,
      "An empty clients snapshot must preserve the last known status instead of taking saved stock offline");
  }
  {
    const f = await inventoryFixture(1, 0);
    const first = f.runtime.claim({ service: "recheck", candidate: {
      database, deviceId: "device-0", number: "9000000000"
    }});
    assert(first);
    f.runtime.setStatus({ id: first.orderId, status: "8" });
    assert.equal(f.runtime.advanceCycle({ service: "recheck", databases: [database] }), true);
    let onlineChecks = 0;
    f.fetch = async (url) => {
      assert.equal(url, database + "/clients/device-0.json",
        "A recycled number must verify current device status");
      onlineChecks++;
      return { ok: true, status: 200, json: async () => ({ status: false }) };
    };
    const order = await f.context.findAvailableActiveNumber("recheck", null, null,
      Date.now() + 4500, { cachedOnly: true });
    assert.equal(order, null, "Offline recycled numbers must not be issued");
    assert(onlineChecks >= 1);
  }
  {
    const f = new serverFixture();
    const slowDatabase = "https://slow-fixture.firebaseio.com";
    f.setRotation({ initialized: true, databaseUrls: [slowDatabase, database], serviceUsage: {}, orders: [] });
    await f.context.getRuntimeStore();
    const checkedAt = Date.now() - 20000;
    f.runtime.rememberBatch([
      { database: slowDatabase, deviceId: "slow-device", number: "9000000081", now: checkedAt, verifiedAt: Date.now() },
      { database, deviceId: "ready-device", number: "9000000082", now: checkedAt, verifiedAt: Date.now() }
    ]);
    f.fetch = async (url) => {
      const [projectUrl, deviceId] = url.split("/clients/");
      assert(deviceId, "Allocation must check saved device status, not read messages");
      if (projectUrl === slowDatabase) {
        return { ok: false, status: 503, headers: { get: () => null } };
      }
      assert.equal(projectUrl, database,
        "An unhealthy project must not stop a healthy database from serving the allocation");
      return { ok: true, status: 200, json: async () => ({ status: true }) };
    };
    const order = await f.context.findAvailableActiveNumber(
      "fixture", null, null, Date.now() + 4000, { cachedOnly: true }
    );
    assert(order, "The healthy database should still allocate a number");
    assert.equal(order.databaseUrl, database);
  }
  {
    const f = await inventoryFixture(1);
    configureService(f);
    const timeoutValues = [];
    f.context.setTimeout = (callback, milliseconds) => {
      timeoutValues.push(milliseconds);
      return setTimeout(callback, Math.min(milliseconds, 40));
    };
    f.context.clearTimeout = clearTimeout;
    f.fetch = async (_url, { signal }) => new Promise((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("Aborted fixture read"), { name: "AbortError" }));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    const response = await f.request(`/stubs/handler_api.php?action=getNumber&service=fixture&api_key=${f.apiKey}`);
    assert.equal(timeoutValues[0], 3000, "The foreground allocation budget must stay within the three-second response target");
    assert.equal(response.status, 200);
    assert.equal(response.body, "NO_NUMBERS");
    await turn();
    assert.equal(f.runtime.snapshot().orders.length, 0, "A request that times out must not create an order");
  }
  {
    const f = await inventoryFixture(0);
    configureService(f);
    f.context.setTimeout = (callback, milliseconds) => setTimeout(callback, Math.min(milliseconds, 40));
    f.context.clearTimeout = clearTimeout;
    f.context.findAvailableActiveNumber = async (_service, signal) => {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(f.context.makeAbortError()), { once: true });
      });
    };
    const response = await f.request(`/stubs/handler_api.php?action=getNumber&service=fixture&api_key=${f.apiKey}`);
    assert.equal(response.status, 200, "A failed claim must restore the request timeout");
    assert.equal(response.body, "NO_NUMBERS");
    assert.equal(f.runtime.snapshot().orders.length, 0);
  }
  {
    const databases = Array.from({ length: 10 }, (_, index) =>
      `https://parallel-${index}.firebaseio.com`);
    const f = serverFixture({ env: {
      NUMBER_STATUS_CHECK_CONCURRENCY: "8",
      NUMBER_STATUS_CHECK_DEVICE_CONCURRENCY: "1",
      MAX_CONCURRENT_DATABASE_READS: "16"
    } });
    f.setRotation({ initialized: true, databaseUrls: databases, serviceUsage: {}, orders: [] });
    await f.context.getRuntimeStore();
    const now = Date.now();
    f.runtime.rememberBatch(databases.map((database, index) => ({
      database, deviceId: `parallel-device-${index}`, number: String(9000000400 + index),
      now: now - 20000, verifiedAt: now
    })));
    f.context.requestNumberPoolRefresh = () => {};
    let active = 0, peak = 0;
    f.fetch = async () => {
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { ok: true, status: 200, json: async () => ({ status: false }) };
      } finally { active--; }
    };
    const result = await f.context.findAvailableActiveNumber("parallel", null, null,
      Date.now() + 3000, { cachedOnly: true });
    assert.equal(result, null, "Offline candidates must remain unavailable after parallel checks");
    assert(peak >= 8, `Configured allocation checks should fan out across databases (observed ${peak})`);
    assert.equal(f.runtime.snapshot().orders.length, 0, "Offline candidates must never be leased");
  }
  {
    const f = new serverFixture();
    const databases = [
      "https://mapped-a.firebaseio.com",
      "https://failed-b.firebaseio.com",
      "https://unmapped-c.firebaseio.com"
    ];
    f.context.readRotationMetadata = async () => ({ databaseUrls: databases });
    await f.context.getRuntimeStore();
    f.context.setTimeout = (callback, delay) => {
      if (delay <= 2499) setImmediate(callback);
      return { unref() {} };
    };
    f.runtime.remember({ database: databases[0], deviceId: "device-a", number: "9000000091" });
    f.runtime.remember({ database: databases[1], deviceId: "device-b", number: "9000000092" });
    let calls = 0;
    f.fetch = async (url) => {
      calls++;
      if (url.startsWith(databases[1])) return { ok: false, status: 503, headers: { get: () => null } };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    await f.context.prefetchAllNumberMappings();
    const progress = f.mappingPrefetchState();
    assert(calls >= 3, "The inventory worker must visit every configured database, including unmapped ones");
    assert.equal(progress.completed, 3);
    assert.equal(progress.failed, 1);
    assert.equal(progress.statusFailed, 1, "The inventory failure total should identify a client-status read failure");
    assert.equal(progress.discoveryFailed, 0, "A status read failure must not be counted as a number discovery failure");
    assert.equal(f.runtime.sql("SELECT checked_at FROM database_checks WHERE database_url=?").get(databases[1]), undefined,
      "Failed databases must remain unchecked so the next pass retries them");
  }
  {
    const f = new serverFixture();
    const database = "https://discovery-failure.firebaseio.com";
    f.context.readRotationMetadata = async () => ({ databaseUrls: [database] });
    f.context.setTimeout = (callback, delay) => {
      if (delay <= 2499) setImmediate(callback);
      return { unref() {} };
    };
    f.fetch = async (url) => String(url).endsWith("/clients.json")
      ? { ok: true, status: 200, json: async () => ({ "device-1": { status: true } }) }
      : { ok: false, status: 503, headers: { get: () => null } };
    await f.context.prefetchAllNumberMappings();
    const progress = f.mappingPrefetchState();
    assert.equal(progress.failed, 1);
    assert.equal(progress.statusFailed, 0, "A successful clients read must not be reported as a status failure");
    assert.equal(progress.discoveryFailed, 1, "A failed messages read must be reported as a number discovery failure");
  }
  {
    const f = new serverFixture();
    const database = "https://mapping-verification.firebaseio.com";
    f.context.readRotationMetadata = async () => ({ databaseUrls: [database] });
    await f.context.getRuntimeStore();
    f.runtime.remember({ database, deviceId: "device-1", number: "9000000011" });
    f.fetch = async (url) => {
      if (String(url).endsWith("/clients.json")) {
        return { ok: true, status: 200, json: async () => ({ "device-1": { status: true } }) };
      }
      return { ok: true, status: 200, json: async () => ({
        latest: { message: "Mobile Number: 9000000012", timestamp: Date.now() }
      }) };
    };
    await f.context.prefetchAllNumberMappings();
    const mapping = f.runtime.mappings(database).find((item) => item.deviceId === "device-1");
    assert.equal(mapping.number, "9000000012", "A saved mapping must be replaced when messages report a newer number");
    assert.equal(f.mappingPrefetchState().discoveryFailed, 0);
  }
  {
    const f = new serverFixture();
    const database = "https://number-cross-check.firebaseio.com";
    f.context.readRotationMetadata = async () => ({ databaseUrls: [database] });
    await f.context.getRuntimeStore();
    f.runtime.remember({ database, deviceId: "device-1", number: "9000000011" });
    f.fetch = async (url) => String(url).endsWith("/clients.json")
      ? { ok: true, status: 200, json: async () => ({ "device-1": { status: true, mobNo: "919000000012" } }) }
      : { ok: true, status: 200, json: async () => ({ latest: {
        message: "Mobile Number: 9000000013", timestamp: Date.now()
      } }) };
    await f.context.prefetchAllNumberMappings();
    const mapping = f.runtime.mappings(database).find((item) => item.deviceId === "device-1");
    assert.equal(mapping.number, "9000000012", "clients/{id}.json remains authoritative when messages disagree");
    assert.equal(f.mappingPrefetchState().numberMismatches, 1);
  }
  {
    const f = new serverFixture();
    const database = "https://invalid-saved-mapping.firebaseio.com";
    f.context.readRotationMetadata = async () => ({ databaseUrls: [database] });
    await f.context.getRuntimeStore();
    f.runtime.remember({ database, deviceId: "device-1", number: "9000000011" });
    f.fetch = async (url) => String(url).endsWith("/clients.json")
      ? { ok: true, status: 200, json: async () => ({ "device-1": { status: true } }) }
      : { ok: true, status: 200, json: async () => ({}) };
    await f.context.prefetchAllNumberMappings();
    assert.equal(f.runtime.mappings(database).length, 0,
      "A checked mapping must be removed when messages contain no usable number");
    await f.context.prefetchAllNumberMappings();
    assert.equal(f.runtime.mappings(database).length, 0,
      "The client number must not immediately recreate a mapping whose messages failed verification");
  }
  {
    const f = new serverFixture();
    const database = "https://unreadable-saved-mapping.firebaseio.com";
    f.context.readRotationMetadata = async () => ({ databaseUrls: [database] });
    f.context.setTimeout = (callback, delay) => {
      if (delay <= 2499) setImmediate(callback);
      return { unref() {} };
    };
    await f.context.getRuntimeStore();
    f.runtime.remember({ database, deviceId: "device-1", number: "9000000011" });
    f.fetch = async (url) => String(url).endsWith("/clients.json")
      ? { ok: true, status: 200, json: async () => ({ "device-1": { status: true, mobNo: "9000000011" } }) }
      : { ok: false, status: 503, headers: { get: () => null } };
    await f.context.prefetchAllNumberMappings();
    assert.equal(f.runtime.mappings(database).length, 0,
      "A checked mapping must be removed when its messages cannot be read, even when clients has a number");
  }
  {
    const f = new serverFixture();
    const database = "https://rolling-verification.firebaseio.com";
    f.context.readRotationMetadata = async () => ({ databaseUrls: [database] });
    await f.context.getRuntimeStore();
    f.runtime.rememberBatch(Array.from({ length: 65 }, (_, index) => ({
      database, deviceId: `rolling-${index}`, number: String(9000000200 + index)
    })));
    let messageReads = 0;
    f.fetch = async (url) => String(url).endsWith("/clients.json")
      ? { ok: true, status: 200, json: async () => Object.fromEntries(Array.from({ length: 65 }, (_, index) => [
        `rolling-${index}`, { status: true }
      ])) }
      : (messageReads++, { ok: true, status: 200, json: async () => ({ latest: {
        message: "Mobile Number: 9000000200", timestamp: Date.now()
      } }) });
    await f.context.prefetchAllNumberMappings();
    assert.equal(messageReads, 64, "Each database pass should verify its bounded rolling batch");
    await f.context.prefetchAllNumberMappings();
    assert.equal(messageReads, 65, "The next pass should advance to mappings beyond the prior batch");
  }
  console.log("PASS: allocation queue cancellation, read capacity, first-ready verification, warm burst uniqueness, offline invalidation, and request deadlines.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
