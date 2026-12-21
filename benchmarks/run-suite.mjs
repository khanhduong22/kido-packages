#!/usr/bin/env bun
/**
 * @file run-suite.mjs
 * @description Self-contained Bun 1.5 Benchmark & Stress Verification Runner
 *
 * Runs 20,000 high-concurrency operations across 5 core production domains:
 * 1. Infrastructure: Hot-Counter 3-Tier (5,000 ops)
 * 2. Infrastructure: Read-Replica Little's Law Saturation (3,000 ops)
 * 3. Infrastructure: SingleFlight Cache Stampede (2,000 ops)
 * 4. Security: Anti-Spam SimHash, Audit-Trail SHA-256, Tenant-Guard RLS (3,000 ops)
 * 5. FinTech: Wallet-Ledger Double-Entry & WACB, Payment-VietQR EMVCo CRC16 (3,000 ops)
 * 6. E-Commerce: Discount-Loyalty Voucher, Bundle-Pricing Tier (2,000 ops)
 * 7. Logistics: BOM-Inventory 2-Opt TSP, Geocoding-Routing Vincenty/Haversine (2,000 ops)
 *
 * Output: Clean Markdown report with measured p50/p95/p99 latencies, throughput,
 * write amplification reduction percentages, and SLA assertion verification gates.
 */

import { createBenchmarkServer } from "./server/stress-target-server.ts";

// Format helper
const pad = (str, len) => String(str).padEnd(len);
const padLeft = (str, len) => String(str).padStart(len);

async function runScenarioPool({
  port,
  path,
  method = "GET",
  totalOps,
  concurrency,
  headers = {},
  body = null,
}) {
  let started = 0;
  let finished = 0;
  const latencies = [];
  const baseUrl = `http://127.0.0.1:${port}${path}`;
  const start = performance.now();

  async function makeRequest(vuIndex) {
    const t0 = performance.now();
    const reqHeaders = {
      connection: "keep-alive",
      "x-vu-id": `vu-${vuIndex}`,
      ...headers,
    };
    if (body) {
      reqHeaders["content-type"] = "application/json";
    }

    const res = await fetch(baseUrl, {
      method,
      headers: reqHeaders,
      body: body ?? undefined,
    });
    await res.arrayBuffer();
    const duration = performance.now() - t0;
    latencies.push(duration);
    finished++;
  }

  async function worker(vuIndex) {
    while (true) {
      const idx = started++;
      if (idx >= totalOps) break;
      await makeRequest(vuIndex);
    }
  }

  await Promise.all(
    Array.from({ length: concurrency }, (_, vu) => worker(vu + 1))
  );

  const totalDurationMs = performance.now() - start;
  latencies.sort((a, b) => a - b);
  const n = latencies.length;
  const sum = latencies.reduce((acc, v) => acc + v, 0);

  return {
    totalOps: n,
    durationMs: totalDurationMs,
    throughputOpsSec: Number((n / (totalDurationMs / 1000)).toFixed(0)),
    min: Number(latencies[0].toFixed(2)),
    p50: Number(latencies[Math.floor(n * 0.5)].toFixed(2)),
    p90: Number(latencies[Math.min(n - 1, Math.floor(n * 0.9))].toFixed(2)),
    p95: Number(latencies[Math.min(n - 1, Math.floor(n * 0.95))].toFixed(2)),
    p99: Number(latencies[Math.min(n - 1, Math.floor(n * 0.99))].toFixed(2)),
    max: Number(latencies[n - 1].toFixed(2)),
    avg: Number((sum / n).toFixed(2)),
  };
}

async function main() {
  console.log("\n🚀 [kido-packages] Initializing Multi-Domain High-Concurrency Benchmark Suite...");

  const benchServer = createBenchmarkServer();
  const port = await benchServer.start(0);
  console.log(`✓ Benchmark target server listening on http://127.0.0.1:${port}`);

  const results = {};
  const suiteStartTime = performance.now();

  try {
    // =========================================================================
    // SCENARIO 1: HOT-COUNTER 3-TIER (5,000 Operations Total)
    // =========================================================================
    console.log("\n▶ Running Scenario 1: Hot-Counter 3-Tier Contention (5,000 ops)...");

    // 1A. Naive Row-Lock Contention (1,000 ops)
    process.stdout.write("  [1/3] Naive Row-Lock Contention (1,000 ops)... ");
    benchServer.reset();
    results.naiveHotCounter = await runScenarioPool({
      port,
      path: "/naive/hot-counter",
      method: "POST",
      totalOps: 1000,
      concurrency: 50,
      body: JSON.stringify({ sku: "hot-product", delta: 1 }),
    });
    console.log(`Done (${results.naiveHotCounter.durationMs.toFixed(0)}ms)`);

    // 1B. Tier-0 SME Micro-Batch Coalescing (2,000 ops)
    process.stdout.write("  [2/3] Tier-0 SME Micro-Batch Coalescer (2,000 ops)... ");
    results.smeHotCounter = await runScenarioPool({
      port,
      path: "/tier0-sme/hot-counter",
      method: "POST",
      totalOps: 2000,
      concurrency: 100,
      body: JSON.stringify({ sku: "hot-product", delta: 1 }),
    });
    console.log(`Done (${results.smeHotCounter.durationMs.toFixed(0)}ms)`);

    // 1C. Tier-2 Big-Tech 16-Slot Valkey Write-Behind (2,000 ops)
    process.stdout.write("  [3/3] Tier-2 Big-Tech 16-Slot Valkey Write-Behind (2,000 ops)... ");
    results.bigtechHotCounter = await runScenarioPool({
      port,
      path: "/tier2-bigtech/hot-counter",
      method: "POST",
      totalOps: 2000,
      concurrency: 100,
      body: JSON.stringify({ sku: "hot-product", delta: 1 }),
    });
    console.log(`Done (${results.bigtechHotCounter.durationMs.toFixed(0)}ms)`);

    // Telemetry capture for Scenario 1
    const metricsHot = benchServer.getMetrics();
    results.metricsHot = metricsHot.hotCounter;

    // =========================================================================
    // SCENARIO 2: READ-REPLICA LITTLE'S LAW (3,000 Operations Total)
    // =========================================================================
    console.log("\n▶ Running Scenario 2: Read-Replica Little's Law Saturation (3,000 ops)...");

    // 2A. Tier-1: 10 Replicas @ 90% Headroom (1,500 ops)
    process.stdout.write("  [1/2] 10 x Read Replicas (rho = 0.90, 1,500 ops)... ");
    results.tier1Replica = await runScenarioPool({
      port,
      path: "/tier1/read-replica",
      method: "GET",
      totalOps: 1500,
      concurrency: 120,
    });
    console.log(`Done (${results.tier1Replica.durationMs.toFixed(0)}ms)`);

    // 2B. Naive: 9 Replicas @ 100% Saturation Trap (1,500 ops)
    process.stdout.write("  [2/2] 9 x Read Replicas (rho = 1.0 Saturation, 1,500 ops)... ");
    results.naiveReplica = await runScenarioPool({
      port,
      path: "/naive/read-replica",
      method: "GET",
      totalOps: 1500,
      concurrency: 120,
    });
    console.log(`Done (${results.naiveReplica.durationMs.toFixed(0)}ms)`);

    const metricsReplica = benchServer.getMetrics();
    results.metricsReplica = metricsReplica.readReplica;

    // =========================================================================
    // SCENARIO 3: SINGLEFLIGHT CACHE STAMPEDE (2,000 Operations Total)
    // =========================================================================
    console.log("\n▶ Running Scenario 3: SingleFlight Cache Stampede (2,000 ops)...");

    // 3A. Naive Cache Stampede (1,000 ops)
    process.stdout.write("  [1/2] Naive Uncoalesced Cache Stampede (1,000 ops)... ");
    benchServer.reset();
    results.naiveStampede = await runScenarioPool({
      port,
      path: "/naive/cache-stampede",
      method: "GET",
      totalOps: 1000,
      concurrency: 100,
    });
    console.log(`Done (${results.naiveStampede.durationMs.toFixed(0)}ms)`);

    // 3B. Tier-2 SingleFlight Cache Coalescing (1,000 ops)
    process.stdout.write("  [2/2] Tier-2 SingleFlight Request Deduplication (1,000 ops)... ");
    results.singleFlight = await runScenarioPool({
      port,
      path: "/tier2/singleflight-cache",
      method: "GET",
      totalOps: 1000,
      concurrency: 100,
    });
    console.log(`Done (${results.singleFlight.durationMs.toFixed(0)}ms)`);

    const metricsStampede = benchServer.getMetrics();
    results.metricsStampede = metricsStampede.cacheStampede;

    // =========================================================================
    // SCENARIO 4: SECURITY DOMAIN BENCHMARKS (3,000 Operations Total)
    // =========================================================================
    console.log("\n▶ Running Scenario 4: Security Domain Benchmarks (3,000 ops)...");

    // 4A. Anti-Spam SimHash Deduplication (1,000 ops)
    process.stdout.write("  [1/3] Anti-Spam SimHash Deduplication (1,000 ops)... ");
    results.antiSpam = await runScenarioPool({
      port,
      path: "/benchmark/security/anti-spam",
      method: "POST",
      totalOps: 1000,
      concurrency: 100,
      body: JSON.stringify({ text: "Flash sale sốc duy nhất hôm nay cho iPhone 16 Pro Max 256GB!" }),
    });
    console.log(`Done (${results.antiSpam.durationMs.toFixed(0)}ms)`);

    // 4B. Audit-Trail SHA-256 Hash Chain (1,000 ops)
    process.stdout.write("  [2/3] Audit-Trail SHA-256 Hash Chaining (1,000 ops)... ");
    results.auditTrail = await runScenarioPool({
      port,
      path: "/benchmark/security/audit-trail",
      method: "POST",
      totalOps: 1000,
      concurrency: 100,
      body: JSON.stringify({ action: "ORDER_CREATED" }),
    });
    console.log(`Done (${results.auditTrail.durationMs.toFixed(0)}ms)`);

    // 4C. Tenant-Guard RLS Filter Injection (1,000 ops)
    process.stdout.write("  [3/3] Tenant-Guard RLS Filter Injection (1,000 ops)... ");
    results.tenantGuard = await runScenarioPool({
      port,
      path: "/benchmark/security/tenant-guard",
      method: "POST",
      totalOps: 1000,
      concurrency: 100,
    });
    console.log(`Done (${results.tenantGuard.durationMs.toFixed(0)}ms)`);

    // =========================================================================
    // SCENARIO 5: FINTECH DOMAIN BENCHMARKS (3,000 Operations Total)
    // =========================================================================
    console.log("\n▶ Running Scenario 5: FinTech Domain Benchmarks (3,000 ops)...");

    // 5A. Wallet-Ledger Double-Entry & WACB Accounting (1,500 ops)
    process.stdout.write("  [1/2] Wallet-Ledger Double-Entry & WACB (1,500 ops)... ");
    results.walletLedger = await runScenarioPool({
      port,
      path: "/benchmark/fintech/wallet-ledger",
      method: "POST",
      totalOps: 1500,
      concurrency: 100,
    });
    console.log(`Done (${results.walletLedger.durationMs.toFixed(0)}ms)`);

    // 5B. Payment-VietQR EMVCo Payload & CRC16 (1,500 ops)
    process.stdout.write("  [2/2] Payment-VietQR EMVCo & CRC16 (1,500 ops)... ");
    results.paymentVietqr = await runScenarioPool({
      port,
      path: "/benchmark/fintech/payment-vietqr",
      method: "POST",
      totalOps: 1500,
      concurrency: 100,
    });
    console.log(`Done (${results.paymentVietqr.durationMs.toFixed(0)}ms)`);

    // =========================================================================
    // SCENARIO 6: E-COMMERCE DOMAIN BENCHMARKS (2,000 Operations Total)
    // =========================================================================
    console.log("\n▶ Running Scenario 6: E-Commerce Domain Benchmarks (2,000 ops)...");

    // 6A. Discount-Loyalty Voucher & Tier Calculation (1,000 ops)
    process.stdout.write("  [1/2] Discount-Loyalty Voucher & Tier (1,000 ops)... ");
    results.discountLoyalty = await runScenarioPool({
      port,
      path: "/benchmark/ecommerce/discount-loyalty",
      method: "POST",
      totalOps: 1000,
      concurrency: 100,
    });
    console.log(`Done (${results.discountLoyalty.durationMs.toFixed(0)}ms)`);

    // 6B. Bundle-Pricing Multi-Variant Tier Evaluation (1,000 ops)
    process.stdout.write("  [2/2] Bundle-Pricing Multi-Variant Tier (1,000 ops)... ");
    results.bundlePricing = await runScenarioPool({
      port,
      path: "/benchmark/ecommerce/bundle-pricing",
      method: "POST",
      totalOps: 1000,
      concurrency: 100,
    });
    console.log(`Done (${results.bundlePricing.durationMs.toFixed(0)}ms)`);

    // =========================================================================
    // SCENARIO 7: LOGISTICS DOMAIN BENCHMARKS (2,000 Operations Total)
    // =========================================================================
    console.log("\n▶ Running Scenario 7: Logistics Domain Benchmarks (2,000 ops)...");

    // 7A. BOM-Inventory Explosion & S-Shape 2-Opt TSP Routing (1,000 ops)
    process.stdout.write("  [1/2] BOM-Inventory Explosion & 2-Opt TSP (1,000 ops)... ");
    results.bomInventory = await runScenarioPool({
      port,
      path: "/benchmark/logistics/bom-inventory",
      method: "POST",
      totalOps: 1000,
      concurrency: 100,
    });
    console.log(`Done (${results.bomInventory.durationMs.toFixed(0)}ms)`);

    // 7B. Geocoding-Routing Vincenty Ellipsoid & Haversine Matrix (1,000 ops)
    process.stdout.write("  [2/2] Geocoding Vincenty & Haversine (1,000 ops)... ");
    results.geocodingRouting = await runScenarioPool({
      port,
      path: "/benchmark/logistics/geocoding-routing",
      method: "POST",
      totalOps: 1000,
      concurrency: 100,
    });
    console.log(`Done (${results.geocodingRouting.durationMs.toFixed(0)}ms)`);

    const totalSuiteDuration = performance.now() - suiteStartTime;

    // =========================================================================
    // ASSERTION VERIFICATION GATES (19 GATES TOTAL)
    // =========================================================================
    const SLA = {
      smeWriteReductionPct: 99.0,
      bigtechWriteReductionPct: 99.0,
      smeP95Ms: 25.0,
      bigtechP95Ms: 10.0,
      tier1ReplicaP95Ms: 200.0,
      naiveReplicaP95MinMs: 300.0,
      replicaRatioMin: 3.0,
      naiveStampedeQueries: 1000,
      singleFlightQueries: 1,
      singleFlightReductionPct: "99.9%",
      antiSpamP95Ms: 25.0,
      auditTrailP95Ms: 15.0,
      tenantGuardP95Ms: 10.0,
      walletLedgerP95Ms: 15.0,
      paymentVietqrP95Ms: 10.0,
      discountLoyaltyP95Ms: 15.0,
      bundlePricingP95Ms: 10.0,
      bomInventoryP95Ms: 35.0,
      geocodingRoutingP95Ms: 10.0,
    };

    const formatLatencySla = (p95, limitMs, passIcon = "✅") =>
      p95 < limitMs
        ? `${passIcon} SLA < ${limitMs}ms`
        : `❌ FAIL (${p95}ms >= ${limitMs}ms)`;

    const assertions = [
      // Scenario 1: Infrastructure Hot-Counter
      {
        name: "Scenario 1: Tier-0 SME SQL Write Reduction >= 99.0%",
        passed: parseFloat(results.metricsHot.tier0Sme.writeReductionPercent) >= SLA.smeWriteReductionPct,
        actual: results.metricsHot.tier0Sme.writeReductionPercent,
        expected: `>= ${SLA.smeWriteReductionPct.toFixed(1)}%`,
      },
      {
        name: "Scenario 1: Tier-2 Big-Tech SQL Write Reduction >= 99.0%",
        passed: parseFloat(results.metricsHot.tier2Bigtech.writeReductionPercent) >= SLA.bigtechWriteReductionPct,
        actual: results.metricsHot.tier2Bigtech.writeReductionPercent,
        expected: `>= ${SLA.bigtechWriteReductionPct.toFixed(1)}%`,
      },
      {
        name: "Scenario 1: Tier-0 SME p95 Latency < 25ms SLA",
        passed: results.smeHotCounter.p95 < SLA.smeP95Ms,
        actual: `${results.smeHotCounter.p95}ms`,
        expected: `< ${SLA.smeP95Ms.toFixed(1)}ms`,
      },
      {
        name: "Scenario 1: Tier-2 Big-Tech p95 Latency < 10ms SLA",
        passed: results.bigtechHotCounter.p95 < SLA.bigtechP95Ms,
        actual: `${results.bigtechHotCounter.p95}ms`,
        expected: `< ${SLA.bigtechP95Ms.toFixed(1)}ms`,
      },

      // Scenario 2: Infrastructure Read-Replica Little's Law
      {
        name: "Scenario 2: 10 Replicas (rho = 0.90) 3-Query Page Latency p95 < 200ms",
        passed: results.tier1Replica.p95 < SLA.tier1ReplicaP95Ms,
        actual: `${results.tier1Replica.p95}ms`,
        expected: `< ${SLA.tier1ReplicaP95Ms.toFixed(1)}ms`,
      },
      {
        name: "Scenario 2: 9 Replicas (rho = 1.0) Queue Blowup Latency >= 300ms",
        passed: results.naiveReplica.p95 >= SLA.naiveReplicaP95MinMs,
        actual: `${results.naiveReplica.p95}ms`,
        expected: `>= ${SLA.naiveReplicaP95MinMs.toFixed(1)}ms`,
      },
      {
        name: "Scenario 2: Little's Law Latency Ratio (9 Replicas / 10 Replicas) >= 3.0x",
        passed: results.naiveReplica.p95 / results.tier1Replica.p95 >= SLA.replicaRatioMin,
        actual: `${(results.naiveReplica.p95 / results.tier1Replica.p95).toFixed(1)}x`,
        expected: `>= ${SLA.replicaRatioMin.toFixed(1)}x`,
      },

      // Scenario 3: Infrastructure SingleFlight Stampede
      {
        name: "Scenario 3: Naive Cache Stampede Origin DB Queries == 1,000",
        passed: results.metricsStampede.naive.originDbQueries === SLA.naiveStampedeQueries,
        actual: `${results.metricsStampede.naive.originDbQueries} queries`,
        expected: `${SLA.naiveStampedeQueries} queries`,
      },
      {
        name: "Scenario 3: SingleFlight Coalesces 1,000 Misses to Exactly 1 Origin DB Query",
        passed: results.metricsStampede.tier2Singleflight.originDbQueries === SLA.singleFlightQueries,
        actual: `${results.metricsStampede.tier2Singleflight.originDbQueries} query`,
        expected: `${SLA.singleFlightQueries} query`,
      },
      {
        name: "Scenario 3: SingleFlight Origin Query Reduction Ratio == 99.9%",
        passed: results.metricsStampede.tier2Singleflight.queryReductionPercent === SLA.singleFlightReductionPct,
        actual: results.metricsStampede.tier2Singleflight.queryReductionPercent,
        expected: SLA.singleFlightReductionPct,
      },

      // Scenario 4: Security Domain Gates
      {
        name: "Scenario 4: Anti-Spam SimHash Deduplication p95 Latency < 25ms SLA",
        passed: results.antiSpam.p95 < SLA.antiSpamP95Ms,
        actual: `${results.antiSpam.p95}ms`,
        expected: `< ${SLA.antiSpamP95Ms.toFixed(1)}ms`,
      },
      {
        name: "Scenario 4: Audit-Trail SHA-256 Hash Chaining p95 Latency < 15ms SLA",
        passed: results.auditTrail.p95 < SLA.auditTrailP95Ms,
        actual: `${results.auditTrail.p95}ms`,
        expected: `< ${SLA.auditTrailP95Ms.toFixed(1)}ms`,
      },
      {
        name: "Scenario 4: Tenant-Guard RLS Filter Injection p95 Latency < 10ms SLA",
        passed: results.tenantGuard.p95 < SLA.tenantGuardP95Ms,
        actual: `${results.tenantGuard.p95}ms`,
        expected: `< ${SLA.tenantGuardP95Ms.toFixed(1)}ms`,
      },

      // Scenario 5: FinTech Domain Gates
      {
        name: "Scenario 5: Wallet-Ledger Double-Entry & WACB p95 Latency < 15ms SLA",
        passed: results.walletLedger.p95 < SLA.walletLedgerP95Ms,
        actual: `${results.walletLedger.p95}ms`,
        expected: `< ${SLA.walletLedgerP95Ms.toFixed(1)}ms`,
      },
      {
        name: "Scenario 5: Payment-VietQR EMVCo & CRC16 p95 Latency < 10ms SLA",
        passed: results.paymentVietqr.p95 < SLA.paymentVietqrP95Ms,
        actual: `${results.paymentVietqr.p95}ms`,
        expected: `< ${SLA.paymentVietqrP95Ms.toFixed(1)}ms`,
      },

      // Scenario 6: E-Commerce Domain Gates
      {
        name: "Scenario 6: Discount-Loyalty Voucher & Tier p95 Latency < 15ms SLA",
        passed: results.discountLoyalty.p95 < SLA.discountLoyaltyP95Ms,
        actual: `${results.discountLoyalty.p95}ms`,
        expected: `< ${SLA.discountLoyaltyP95Ms.toFixed(1)}ms`,
      },
      {
        name: "Scenario 6: Bundle-Pricing Multi-Variant Tier p95 Latency < 10ms SLA",
        passed: results.bundlePricing.p95 < SLA.bundlePricingP95Ms,
        actual: `${results.bundlePricing.p95}ms`,
        expected: `< ${SLA.bundlePricingP95Ms.toFixed(1)}ms`,
      },

      // Scenario 7: Logistics Domain Gates
      {
        name: "Scenario 7: BOM-Inventory Explosion & 2-Opt TSP p95 Latency < 35ms SLA",
        passed: results.bomInventory.p95 < SLA.bomInventoryP95Ms,
        actual: `${results.bomInventory.p95}ms`,
        expected: `< ${SLA.bomInventoryP95Ms.toFixed(1)}ms`,
      },
      {
        name: "Scenario 7: Geocoding Vincenty & Haversine p95 Latency < 10ms SLA",
        passed: results.geocodingRouting.p95 < SLA.geocodingRoutingP95Ms,
        actual: `${results.geocodingRouting.p95}ms`,
        expected: `< ${SLA.geocodingRoutingP95Ms.toFixed(1)}ms`,
      },
    ];

    const passedCount = assertions.filter((a) => a.passed).length;
    const allPassed = passedCount === assertions.length;

    // =========================================================================
    // MARKDOWN BENCHMARK REPORT
    // =========================================================================
    console.log("\n" + "=".repeat(88));
    console.log("             🏆 KIDO PACKAGES MULTI-DOMAIN HIGH-CONCURRENCY BENCHMARK REPORT 🏆");
    console.log("=".repeat(88) + "\n");

    const reportMarkdown = `
# 📊 Empirical Benchmark Report: @kido/* Multi-Domain High-Concurrency Performance Suite

- **Execution Timestamp**: ${new Date().toISOString()}
- **Runtime**: ${typeof Bun !== "undefined" ? `Bun v${Bun.version}` : `Node.js ${process.version}`} (${process.platform} ${process.arch})
- **Total Operations Evaluated**: 20,000 operations
- **Total Suite Execution Time**: ${(totalSuiteDuration / 1000).toFixed(2)} seconds
- **Suite Status**: ${allPassed ? "✅ ALL 19 GATES PASSED (100% GREEN)" : `❌ SUITE FAILED (${passedCount}/${assertions.length} GATES PASSED)`}

---

## 📈 Scenario 1: Hot-Counter Contention Benchmark (5,000 Operations)
Simulates high-frequency updates on a single hot SKU row (e.g. Flash Sale / View Count).

| Architecture Tier | Algorithm & Strategy | Total Ops | Throughput | p50 Latency | p95 Latency | p99 Latency | SQL Statements | Write Reduction | SLA Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Naive Baseline** | Serial Row Tuple Lock | 1,000 | ${results.naiveHotCounter.throughputOpsSec} ops/s | ${results.naiveHotCounter.p50} ms | ${results.naiveHotCounter.p95} ms | ${results.naiveHotCounter.p99} ms | ${results.metricsHot.naive.sqlExecuted} | 0.0% | ⚠️ Lock Queueing |
| **Tier-0 SME** | MicroBatchCoalescer | 2,000 | ${results.smeHotCounter.throughputOpsSec} ops/s | ${results.smeHotCounter.p50} ms | ${results.smeHotCounter.p95} ms | ${results.smeHotCounter.p99} ms | ${results.metricsHot.tier0Sme.sqlExecuted} | **${results.metricsHot.tier0Sme.writeReductionPercent}** | ${formatLatencySla(results.smeHotCounter.p95, SLA.smeP95Ms)} |
| **Tier-2 Big-Tech** | 16-Slot Sharded + Valkey Lua | 2,000 | ${results.bigtechHotCounter.throughputOpsSec} ops/s | ${results.bigtechHotCounter.p50} ms | ${results.bigtechHotCounter.p95} ms | ${results.bigtechHotCounter.p99} ms | ${results.metricsHot.tier2Bigtech.sqlExecuted} | **${results.metricsHot.tier2Bigtech.writeReductionPercent}** | ${formatLatencySla(results.bigtechHotCounter.p95, SLA.bigtechP95Ms, "🚀")} |

---

## 📉 Scenario 2: Read-Replica Little's Law Saturation (3,000 Operations)
Simulates Black Friday page reads executing 3 sequential SQL queries (1,500 page_read/s = 4,500 sql_read/s).

| Replica Cluster | Utilization (rho) | Total Ops | SQL Queries | Throughput | p50 Latency | p95 Latency | p99 Latency | Queuing Factor | SLA (< 200ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **10 x Replicas (Tier-1)** | **rho = 0.90 (10% headroom)** | 1,500 | 4,500 | ${results.tier1Replica.throughputOpsSec} ops/s | **${results.tier1Replica.p50} ms** | **${results.tier1Replica.p95} ms** | **${results.tier1Replica.p99} ms** | 9.0x (bounded) | ${results.tier1Replica.p95 < SLA.tier1ReplicaP95Ms ? `✅ **PASS (p95 < ${SLA.tier1ReplicaP95Ms}ms)**` : `❌ **FAIL (${results.tier1Replica.p95}ms >= ${SLA.tier1ReplicaP95Ms}ms)**`} |
| **9 x Replicas (Naive)** | **rho = 1.00 (Saturation Trap)** | 1,500 | 4,500 | ${results.naiveReplica.throughputOpsSec} ops/s | **${results.naiveReplica.p50} ms** | **${results.naiveReplica.p95} ms** | **${results.naiveReplica.p99} ms** | Diverges (1/(1-rho)) | ${results.naiveReplica.p95 >= SLA.naiveReplicaP95MinMs ? `❌ **BLOWUP (${(results.naiveReplica.p95 / results.tier1Replica.p95).toFixed(1)}x slower)**` : `⚠️ **BELOW EXPECTED (${results.naiveReplica.p95}ms < ${SLA.naiveReplicaP95MinMs}ms)**`} |

---

## ⚡ Scenario 3: SingleFlight Cache Stampede Deduplication (2,000 Operations)
Simulates 1,000 concurrent requests hitting an expired Black Friday deal key simultaneously.

| Strategy | Total Requests | Origin DB Queries | Collapsed In-Flight | p50 Latency | p95 Latency | Query Reduction % | DB Impact |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **Naive Stampede** | 1,000 | ${results.metricsStampede.naive.originDbQueries} | 0 | ${results.naiveStampede.p50} ms | ${results.naiveStampede.p95} ms | 0.0% | ❌ 1,000x DB connection spike |
| **Tier-2 SingleFlight** | 1,000 | **${results.metricsStampede.tier2Singleflight.originDbQueries}** | **${results.metricsStampede.tier2Singleflight.collapsedRequests}** | **${results.singleFlight.p50} ms** | **${results.singleFlight.p95} ms** | **${results.metricsStampede.tier2Singleflight.queryReductionPercent}** | ${results.metricsStampede.tier2Singleflight.originDbQueries === SLA.singleFlightQueries && results.metricsStampede.tier2Singleflight.queryReductionPercent === SLA.singleFlightReductionPct ? "🛡️ **99.9% DB Load Shield**" : `❌ **FAIL (${results.metricsStampede.tier2Singleflight.originDbQueries} queries, ${results.metricsStampede.tier2Singleflight.queryReductionPercent})**`} |

---

## 🛡️ Scenario 4: Security Domain Benchmark (3,000 Operations)
Stress-tests high-throughput anti-abuse, cryptographic auditing, and tenant isolation enforcers.

| Package | Operation & Algorithm | Total Ops | Concurrency | Throughput | p50 Latency | p95 Latency | p99 Latency | SLA Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **@kido/anti-spam** | 64-bit SimHash Deduplication | 1,000 | 100 VUs | ${results.antiSpam.throughputOpsSec} ops/s | ${results.antiSpam.p50} ms | ${results.antiSpam.p95} ms | ${results.antiSpam.p99} ms | ${formatLatencySla(results.antiSpam.p95, SLA.antiSpamP95Ms)} |
| **@kido/audit-trail** | SHA-256 Hash Chain Block Signing | 1,000 | 100 VUs | ${results.auditTrail.throughputOpsSec} ops/s | ${results.auditTrail.p50} ms | ${results.auditTrail.p95} ms | ${results.auditTrail.p99} ms | ${formatLatencySla(results.auditTrail.p95, SLA.auditTrailP95Ms)} |
| **@kido/tenant-guard** | Multi-Tenant RLS Query Injection | 1,000 | 100 VUs | ${results.tenantGuard.throughputOpsSec} ops/s | ${results.tenantGuard.p50} ms | ${results.tenantGuard.p95} ms | ${results.tenantGuard.p99} ms | ${formatLatencySla(results.tenantGuard.p95, SLA.tenantGuardP95Ms)} |

---

## 💰 Scenario 5: FinTech Domain Benchmark (3,000 Operations)
Stress-tests double-entry immutable accounting and instant banking QR code generation under load.

| Package | Operation & Algorithm | Total Ops | Concurrency | Throughput | p50 Latency | p95 Latency | p99 Latency | SLA Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **@kido/wallet-ledger** | Double-Entry Escrow & WACB Portfolio | 1,500 | 100 VUs | ${results.walletLedger.throughputOpsSec} ops/s | ${results.walletLedger.p50} ms | ${results.walletLedger.p95} ms | ${results.walletLedger.p99} ms | ${formatLatencySla(results.walletLedger.p95, SLA.walletLedgerP95Ms)} |
| **@kido/payment-vietqr** | EMVCo NAPAS 247 Payload & CRC16 | 1,500 | 100 VUs | ${results.paymentVietqr.throughputOpsSec} ops/s | ${results.paymentVietqr.p50} ms | ${results.paymentVietqr.p95} ms | ${results.paymentVietqr.p99} ms | ${formatLatencySla(results.paymentVietqr.p95, SLA.paymentVietqrP95Ms)} |

---

## 🛒 Scenario 6: E-Commerce Domain Benchmark (2,000 Operations)
Stress-tests dynamic voucher rule matching, cart goal progress, and multi-variant bundle pricing.

| Package | Operation & Algorithm | Total Ops | Concurrency | Throughput | p50 Latency | p95 Latency | p99 Latency | SLA Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **@kido/discount-loyalty** | Dynamic Voucher Calculation & Tier | 1,000 | 100 VUs | ${results.discountLoyalty.throughputOpsSec} ops/s | ${results.discountLoyalty.p50} ms | ${results.discountLoyalty.p95} ms | ${results.discountLoyalty.p99} ms | ${formatLatencySla(results.discountLoyalty.p95, SLA.discountLoyaltyP95Ms)} |
| **@kido/bundle-pricing** | Multi-Variant Tiered Bundle Engine | 1,000 | 100 VUs | ${results.bundlePricing.throughputOpsSec} ops/s | ${results.bundlePricing.p50} ms | ${results.bundlePricing.p95} ms | ${results.bundlePricing.p99} ms | ${formatLatencySla(results.bundlePricing.p95, SLA.bundlePricingP95Ms)} |

---

## 🚚 Scenario 7: Logistics Domain Benchmark (2,000 Operations)
Stress-tests recipe BOM explosion, WMS 2-Opt TSP warehouse picking, and high-precision geodesic calculations.

| Package | Operation & Algorithm | Total Ops | Concurrency | Throughput | p50 Latency | p95 Latency | p99 Latency | SLA Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **@kido/bom-inventory** | Multi-Level BOM Explosion & 2-Opt TSP | 1,000 | 100 VUs | ${results.bomInventory.throughputOpsSec} ops/s | ${results.bomInventory.p50} ms | ${results.bomInventory.p95} ms | ${results.bomInventory.p99} ms | ${formatLatencySla(results.bomInventory.p95, SLA.bomInventoryP95Ms)} |
| **@kido/geocoding-routing** | Vincenty Ellipsoid & Haversine Matrix | 1,000 | 100 VUs | ${results.geocodingRouting.throughputOpsSec} ops/s | ${results.geocodingRouting.p50} ms | ${results.geocodingRouting.p95} ms | ${results.geocodingRouting.p99} ms | ${formatLatencySla(results.geocodingRouting.p95, SLA.geocodingRoutingP95Ms)} |

---

## 🛡️ Complete Verification Gate Results (${passedCount} / ${assertions.length} Checks)

| # | Gate & Verification Criterion | Target SLA | Measured Value | Result |
| :---: | :--- | :---: | :---: | :---: |
${assertions
  .map(
    (a, idx) =>
      `| ${idx + 1} | ${a.name} | \`${a.expected}\` | \`${a.actual}\` | ${a.passed ? "✅ PASS" : "❌ FAIL"} |`
  )
  .join("\n")}
`;

    console.log(reportMarkdown);

    if (!allPassed) {
      console.error("\n❌ Assertion verification failed!");
      process.exit(1);
    }

    console.log("\n🎉 All 19 high-concurrency benchmarks and SLA gates PASSED 100%!");
  } finally {
    await benchServer.stop();
  }
}

main().catch((err) => {
  console.error("FATAL Benchmark Runner Error:", err);
  process.exit(1);
});
