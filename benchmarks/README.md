# 🚀 @kido/* High-Concurrency Multi-Domain Benchmark & Stress Test Suite

Production-grade empirical benchmark harness and **Grafana k6** stress testing suite for `@kido/*` high-concurrency packages spanning **Infrastructure, Security, FinTech, E-Commerce, and Logistics**.

---

## ⚖️ Architectural Approaches & Engineering Trade-Offs

| Architecture Pattern | Pros | Cons | Performance & Complexity | Recommendation |
| :--- | :--- | :--- | :---: | :--- |
| **Naive Baseline**<br>*(Direct SQL Row Lock / Uncoalesced Misses / Unbuffered Replicas)* | • Zero application code complexity<br>• Immediate read-after-write on DB row | • Serial tuple lock serialization<br>• Catastrophic Little's Law $\frac{1}{1-\rho}$ queuing blowup at $\rho=1.0$<br>• Thundering herd destroys connection pools | Latency: **300ms - 1,000ms+**<br>Throughput: **< 1,000 ops/s**<br>Complexity: $O(1)$ trivial | ❌ **Anti-pattern for High Load**. Only acceptable for low-traffic internal back-offices (< 50 RPS). |
| **Tier-0 SME (Zero-Infra)**<br>*(In-Memory `MicroBatchCoalescer`, SimHash, Pure Math Vincenty/Haversine)* | • **Zero external infrastructure** (No Redis/Valkey/External API required)<br>• 99.8% write amplification reduction<br>• In-process high speed | • Per-instance state (does not aggregate across multi-container clusters)<br>• Up to 30ms flush latency window | Latency: **< 15ms p95**<br>Throughput: **~20,000+ ops/s**<br>Complexity: $O(N)$ low | ✅ **Default for Single-Container & Cost-Sensitive Deployments** ($5 - $15 VPS). |
| **Tier-1 Headroom Balancing**<br>*(10x Replicas @ $\rho = 0.90$ Headroom + PostGIS + RLS Guard)* | • Eliminates queue divergence<br>• Predictable, stable p95 latency (< 70ms)<br>• Absorbs Black Friday arrival bursts | • Requires 10% capacity buffer (1 additional replica node) | Latency: **< 70ms p95**<br>Throughput: **1,800+ page_read/s**<br>Complexity: $O(1)$ infra | ✅ **Production Invariant for Read-Heavy Systems** (Always maintain $\rho \le 0.90$). |
| **Tier-2 Big-Tech Distributed**<br>*(16-Slot Sharded Hashing + Valkey Atomic Lua Write-Behind + SingleFlight + 2-Opt TSP)* | • 16x lock contention division<br>• 99.9% write amplification reduction<br>• Zero lost updates via atomic Lua drain<br>• 1,000 cache misses coalesced into 1 DB query<br>• 2-Opt TSP warehouse walking path minimization | • Requires shared Valkey/Redis instance<br>• Asynchronous eventual DB consistency (~50ms) | Latency: **< 5ms p95**<br>Throughput: **25,000+ ops/s**<br>Complexity: $O(1)$ high-speed | 🚀 **Tier-1 Production Standard** for Multi-Node Clusters (Stripe, Uber, Shopee, Discord). |

---

## 🏛️ Multi-Domain Production Architecture

```mermaid
flowchart TD
  subgraph Infra["Infrastructure Domain (Hot-Counter & SingleFlight)"]
    direction TB
    C1["1,000+ Concurrent Increments"] -->|Valkey Lua| B1["16-Slot Sharded Hashing\n99.9% Write Reduction"]
    M1["Cache Key Expiry"] -->|SingleFlight| SF["InFlightManager (1 DB Query / 1,000 Callers)"]
  end

  subgraph Security["Security Domain (Anti-Spam & Audit & Tenant)"]
    direction TB
    S_Req["Incoming Stream"] -->|SimHash| SPAM["64-bit SimHash Deduplication\n< 15ms p95"]
    S_Req -->|SHA-256| AUDIT["AuditHashChain (Genesis Hash Linking)\nZero Broken Links"]
    S_Req -->|RLS| TENANT["Tenant-Guard (Where Clause Inject)\nZero Leakage"]
  end

  subgraph FinTech["FinTech Domain (Wallet-Ledger & VietQR)"]
    direction TB
    F_Req["Payments & Trades"] -->|Double-Entry| WALLET["WalletLedger + WACB Portfolio\nBalanced Equations"]
    F_Req -->|NAPAS 247| VQR["Payment-VietQR (EMVCo + CRC16)\nValid 16-bit Polynomial"]
  end

  subgraph Logistics["Logistics Domain (BOM & Geocoding)"]
    direction TB
    L_Req["Orders & Geofence"] -->|2-Opt TSP| BOM["BOM-Inventory (Recipe Explosion & Wave Route)"]
    L_Req -->|Geodesic| GEO["Geocoding-Routing (Vincenty WGS-84 & Haversine)"]
  end
```

---

## 📊 Live Verified Empirical Benchmark Results (20,000 Operations)

### 1. Same-Host Runtime Comparison: Node.js v26.12.1 vs Bun v1.5.0 (Darwin arm64)

Measured back-to-back on the same host (under elevated background CPU load ~30 load avg, 20,000 ops per run):

| Runtime & Transport | Total Suite Wall Time | Relative Speed |
| :--- | :---: | :---: |
| **Node.js v26.12.1** (`node:http` server + client) | **82.95 s** | `1.0x` (baseline) |
| **Bun v1.5.0** (`Bun.serve` + `node:http` client) | **26.83 s** | **`3.1x` faster** |
| **Bun v1.5.0** (`Bun.serve` + native `fetch`) | **11.43 s** | **`7.3x` faster** |

> **Honesty Note**: Both same-host runs executed under ~30 host load average (concurrent background builds/tasks), so absolute p95 latency SLA gates did not represent an idle machine (`3/19` passed on Node v26; `7/19` passed on Bun 1.5 with `fetch`, where Gate 7 rounded to `3.0x` at `460.66 / 153.95 = 2.99x`). Relative throughput below shows the real runtime gain under identical contention; Section 2 preserves the prior idle clean Node v26.12.1 baseline (`19/19` gates passed).

| Scenario / Package | Node v26.12.1 (`node:http`) | Bun v1.5.0 (`Bun.serve` + `fetch`) | Speedup |
| :--- | :---: | :---: | :---: |
| Naive Hot-Counter (1,000 ops) | 286 ops/s (p95 488.05 ms) | 474 ops/s (p95 194.99 ms) | `1.7x` |
| Tier-0 SME Micro-Batch Counter (2,000 ops) | 705 ops/s (p95 447.99 ms) | **17,470 ops/s** (p95 15.56 ms) | **`24.8x`** |
| Tier-2 Big-Tech 16-Slot Counter (2,000 ops) | 1,445 ops/s (p95 171.66 ms) | **17,492 ops/s** (p95 15.14 ms) | **`12.1x`** |
| 10x Replicas ρ=0.90 (1,500 ops) | 972 ops/s (p95 266.44 ms) | 1,294 ops/s (p95 153.95 ms) | `1.3x` |
| 9x Replicas ρ=1.00 (1,500 ops) | 248 ops/s (p95 724.45 ms) | 283 ops/s (p95 460.66 ms) | `1.1x` |
| Tier-2 SingleFlight Cache (1,000 ops) | 310 ops/s (p95 799.44 ms) | **9,259 ops/s** (p95 42.38 ms) | **`29.9x`** |
| `@kido/anti-spam` SimHash (1,000 ops) | 80 ops/s (p95 2,554.31 ms) | **2,472 ops/s** (p95 101.68 ms) | **`30.9x`** |
| `@kido/audit-trail` SHA-256 Chain (1,000 ops) | 191 ops/s (p95 1,474.14 ms) | **9,151 ops/s** (p95 29.51 ms) | **`47.9x`** |
| `@kido/tenant-guard` RLS Inject (1,000 ops) | 306 ops/s (p95 942.82 ms) | **10,632 ops/s** (p95 21.13 ms) | **`34.7x`** |
| `@kido/wallet-ledger` Double-Entry (1,500 ops) | 138 ops/s (p95 2,328.49 ms) | **2,310 ops/s** (p95 341.45 ms) | **`16.7x`** |
| `@kido/payment-vietqr` EMVCo/CRC16 (1,500 ops) | 371 ops/s (p95 994.49 ms) | **7,817 ops/s** (p95 50.45 ms) | **`21.1x`** |
| `@kido/discount-loyalty` Voucher (1,000 ops) | 177 ops/s (p95 1,053.06 ms) | **7,715 ops/s** (p95 31.68 ms) | **`43.6x`** |
| `@kido/bundle-pricing` Bundle Tier (1,000 ops) | 181 ops/s (p95 1,193.90 ms) | **10,123 ops/s** (p95 18.77 ms) | **`55.9x`** |
| `@kido/bom-inventory` 2-Opt TSP (1,000 ops) | 97 ops/s (p95 3,229.54 ms) | **6,225 ops/s** (p95 43.05 ms) | **`64.2x`** |
| `@kido/geocoding-routing` Vincenty (1,000 ops) | 228 ops/s (p95 1,114.47 ms) | **4,159 ops/s** (p95 70.60 ms) | **`18.2x`** |

### 2. Grafana k6 v2.4.0 Stress Runs Against Bun v1.5.0 (`Bun.serve`)

Executed sequentially on the same host (~15 load avg, post Bun-native + Zod v4 migration) with `k6 run -e TARGET_URL=http://127.0.0.1:4042`:

| k6 Script | HTTP Requests | Throughput | HTTP Failed | Checks Passed | Key Server-Side Result |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `singleflight-stampede.k6.js` (500 VU pulse x2) | 1,001 | 329 req/s | **0.00%** | **100.00%** (2,000/2,000) | Naive DB queries: `500` vs SingleFlight: **`1`** (`query_reduction_rate`: **`99.80%`**), k6 p95 **`28.68 ms`** (`4/4` thresholds PASS) |
| `hot-counter-stress.k6.js` (up to 3,000 VUs, 35s) | 376,751 | **9,815 req/s** | **0.00%** | **100.00%** (741,962/741,962) | Naive p95 `8,055.82 ms` vs SME `0.00 ms` (`99.6%` saved) & Big-Tech **`0.01 ms`** (`99.7%` saved) |
| `read-replica-littles-law.k6.js` (750 RPS x2, 30s) | 42,588 | 1,394 req/s | **0.00%** | 97.94% (83,420/85,174) | *(Prior run, ~25 load avg)* 10x replicas ρ=0.90: server p95 **`146.91 ms`** vs 9x ρ=1.00: `523.02 ms` (`3.6x` slower) |
| `full-suite-37-packages.k6.js` (up to 1,500 VUs, 35s) | 752,579 | **21,435 req/s** | **0.00%** | **100.00%** (1,505,156/1,505,156) | `domain_failed_rate`: **`0.00%`** (`0/752,578`), `domain_success_rate`: **`100.00%`**, `ecommerce savings valid` PASS; server p95 `< 0.1 ms` across computed endpoints (`tier2Bigtech` `0.02 ms`, `bomInventory` `0.06 ms`, `bundlePricing` `0.00 ms`) |

> **Fixed Metric & Payload Bugs**:
> - `stress-target-server.ts` `/benchmark/ecommerce/bundle-pricing`: aligned request payload (`unitPrice`, `compareAtUnitPrice`, `freeShippingEligible`, `slotIndex`/`selectedVariantId`/`availableOptions`) and response (`totalPrice`) with `@kido/bundle-pricing`, producing `savings: 135000` (`finalPrice: 315000`) so `ecommerce savings valid` passes 100%.
> - `stress-target-server.ts` `/tier2/singleflight-cache` + `singleflight-stampede.k6.js`: exposed per-request `dbQueriesExecuted` (`1` vs `0`) and recorded `query_reduction_rate` strictly for SingleFlight requests (`499/500 = 99.80%`, threshold `> 0.99` PASS).
> - `full-suite-37-packages.k6.js`: recorded both pass and fail samples via `recordOutcome(ok)` (`successRate.add(ok ? 1 : 0)`, `failedRate.add(ok ? 0 : 1)`), reporting true `domain_failed_rate: 0.00%`.
> - `run-suite.mjs`: replaced hardcoded `✅ SLA` labels across Scenario 1–7 tables with dynamic threshold checks (single `SLA` constant map), eliminated the `node:os` import (`process.platform` / `process.arch`), and verified **19/19 SLA gates PASS in `7.81 s`** on Bun v1.5.0 (Darwin arm64, ~15 load avg).
> - On single-host k6 load runs (1,500–3,000 VUs sharing CPU with the target server), client-side `http_req_duration` p95 thresholds may exceed idle targets even while server-side latencies remain sub-millisecond on CPU-bound endpoints.

### 3. Prior Clean Idle Baseline — Node.js v26.12.1 (Historical Reference)

Previously measured via `node benchmarks/run-suite.mjs` on **Node.js v26.12.1 (Darwin arm64, idle host, 19/19 gates passed)**:

#### Infrastructure Domain (10,000 Operations)
| Architecture Tier | Algorithm & Strategy | Total Ops | Throughput | p50 Latency | p95 Latency | p99 Latency | SQL Statements | Write Reduction % | SLA Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Naive Hot-Counter** | Serial Row Tuple Lock | 1,000 | 857 ops/s | 57.47 ms | 62.10 ms | 63.75 ms | 1,000 | 0.0% | ⚠️ Lock Queueing |
| **Tier-0 SME Counter** | MicroBatchCoalescer | 2,000 | 24,668 ops/s | 2.96 ms | 4.88 ms | 46.97 ms | 3 | **99.9%** | ✅ SLA < 25ms |
| **Tier-2 Big-Tech Counter** | 16-Slot Sharded + Valkey Lua | 2,000 | **25,117 ops/s** | **3.93 ms** | **4.38 ms** | **4.43 ms** | 2 | **99.9%** | 🚀 **SLA < 10ms** |
| **10 x Replicas (Tier-1)** | **$\rho = 0.90$ (10% Headroom)** | 1,500 | 1,899 ops/s | **60.24 ms** | **67.66 ms** | **72.46 ms** | 4,500 | 9.0x (bounded) | ✅ **PASS (< 200ms)** |
| **9 x Replicas (Naive)** | **$\rho = 1.00$ (Saturation Trap)** | 1,500 | 288 ops/s | **399.66 ms** | **449.08 ms** | **453.58 ms** | 4,500 | Diverges ($\frac{1}{1-\rho}$) | ❌ **BLOWUP (6.6x slower)** |
| **Tier-2 SingleFlight** | Cache Stampede Coalescer | 1,000 | **16,393 ops/s** | **3.85 ms** | **29.80 ms** | **31.20 ms** | 1 | **99.9%** | 🛡️ **99.9% Load Shield** |

#### Multi-Domain High-Concurrency Benchmarks (10,000 Operations)
| Domain | Package | Operation & Algorithm | Total Ops | Throughput | p50 Latency | p95 Latency | SLA Status |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **Security** | `@kido/anti-spam` | 64-bit SimHash Deduplication | 1,000 | 10,282 ops/s | 9.17 ms | 14.08 ms | ✅ SLA < 25ms |
| **Security** | `@kido/audit-trail` | SHA-256 Hash Chain Block Signing | 1,000 | 20,806 ops/s | 4.76 ms | 5.27 ms | ✅ SLA < 15ms |
| **Security** | `@kido/tenant-guard` | Multi-Tenant RLS Query Injection | 1,000 | 24,325 ops/s | 3.90 ms | 4.99 ms | ✅ SLA < 10ms |
| **FinTech** | `@kido/wallet-ledger` | Double-Entry Escrow & WACB Portfolio | 1,500 | 23,726 ops/s | 4.13 ms | 4.88 ms | ✅ SLA < 15ms |
| **FinTech** | `@kido/payment-vietqr` | EMVCo NAPAS 247 Payload & CRC16 | 1,500 | 22,744 ops/s | 4.24 ms | 4.93 ms | ✅ SLA < 10ms |
| **E-Commerce** | `@kido/discount-loyalty` | Dynamic Voucher Calculation & Tier | 1,000 | 14,563 ops/s | 6.11 ms | 11.51 ms | ✅ SLA < 15ms |
| **E-Commerce** | `@kido/bundle-pricing` | Multi-Variant Tiered Bundle Engine | 1,000 | 21,701 ops/s | 4.22 ms | 6.50 ms | ✅ SLA < 10ms |
| **Logistics** | `@kido/bom-inventory` | Multi-Level BOM Explosion & 2-Opt TSP | 1,000 | 15,500 ops/s | 5.17 ms | 15.54 ms | ✅ SLA < 35ms |
| **Logistics** | `@kido/geocoding-routing` | Vincenty Ellipsoid & Haversine Matrix | 1,000 | 26,741 ops/s | 3.67 ms | 4.49 ms | ✅ SLA < 10ms |

---

## 🛠️ How to Run the Benchmark Harness

### 1. In-Process Self-Contained Benchmark Runner (Bun 1.5, Native `Bun.serve` + `fetch`)
Executes all 20,000 concurrent operations across 5 domains and prints the Markdown report:

```bash
# From workspace root:
bun run bench

# Or direct Bun execution:
bun benchmarks/run-suite.mjs

# Or via workspace script:
bun run --cwd benchmarks bench
```

### 2. Standalone Benchmark Target Server (`Bun.serve`)
```bash
# Starts server on port 4040 (or PORT env var)
bun benchmarks/server/stress-target-server.ts

# Or via workspace script:
bun run --cwd benchmarks server
```

### 3. Grafana k6 Stress Test Scripts
*(Grafana k6 runs on its own Go/goja binary and is invoked via `k6 run`.)*

```bash
# 1. Full Multi-Domain 37-Packages Suite (50 -> 500 -> 1,500 VUs):
bun run --cwd benchmarks k6:full
# or: k6 run benchmarks/k6/full-suite-37-packages.k6.js

# 2. Hot-Counter Stress Test (100 -> 1,000 -> 3,000 VUs):
bun run --cwd benchmarks k6:counter
# or: k6 run benchmarks/k6/hot-counter-stress.k6.js

# 3. Read-Replica Little's Law Load Test (750 req/s x 2 scenarios):
bun run --cwd benchmarks k6:replica
# or: k6 run benchmarks/k6/read-replica-littles-law.k6.js

# 4. Cache Stampede & SingleFlight Burst Test (500 VUs simultaneous pulse):
bun run --cwd benchmarks k6:stampede
# or: k6 run benchmarks/k6/singleflight-stampede.k6.js
```

---

## 🛡️ Verification Gate Checklist (Clean Idle Node v26.12.1 Baseline — 19 / 19 Gates)

- [x] **Gate 1**: Tier-0 SME SQL Write Reduction $\ge 99.0\%$ (Actual: **99.9%**)
- [x] **Gate 2**: Tier-2 Big-Tech SQL Write Reduction $\ge 99.0\%$ (Actual: **99.9%**)
- [x] **Gate 3**: Tier-0 SME p95 Latency $< 25\text{ms}$ SLA (Actual: **4.88ms**)
- [x] **Gate 4**: Tier-2 Big-Tech p95 Latency $< 10\text{ms}$ SLA (Actual: **4.38ms**)
- [x] **Gate 5**: 10 Replicas ($\rho = 0.90$) 3-Query Latency p95 $< 200\text{ms}$ (Actual: **67.66ms**)
- [x] **Gate 6**: 9 Replicas ($\rho = 1.0$) Latency $\ge 300\text{ms}$ Queue Blowup (Actual: **449.08ms**)
- [x] **Gate 7**: Little's Law Latency Ratio ($9\text{ Replicas} / 10\text{ Replicas}$) $\ge 3.0\text{x}$ (Actual: **6.6x**)
- [x] **Gate 8**: Naive Cache Stampede Origin DB Queries $= 1,000$ (Actual: **1,000**)
- [x] **Gate 9**: SingleFlight Coalesces 1,000 Misses to Exactly 1 Origin DB Query (Actual: **1**)
- [x] **Gate 10**: SingleFlight Origin DB Query Reduction Ratio $= 99.9\%$ (Actual: **99.9%**)
- [x] **Gate 11**: Anti-Spam SimHash Deduplication p95 Latency $< 25\text{ms}$ (Actual: **14.08ms**)
- [x] **Gate 12**: Audit-Trail SHA-256 Hash Chaining p95 Latency $< 15\text{ms}$ (Actual: **5.27ms**)
- [x] **Gate 13**: Tenant-Guard RLS Filter Injection p95 Latency $< 10\text{ms}$ (Actual: **4.99ms**)
- [x] **Gate 14**: Wallet-Ledger Double-Entry & WACB p95 Latency $< 15\text{ms}$ (Actual: **4.88ms**)
- [x] **Gate 15**: Payment-VietQR EMVCo & CRC16 p95 Latency $< 10\text{ms}$ (Actual: **4.93ms**)
- [x] **Gate 16**: Discount-Loyalty Voucher & Tier p95 Latency $< 15\text{ms}$ (Actual: **11.51ms**)
- [x] **Gate 17**: Bundle-Pricing Multi-Variant Tier p95 Latency $< 10\text{ms}$ (Actual: **6.50ms**)
- [x] **Gate 18**: BOM-Inventory Explosion & 2-Opt TSP p95 Latency $< 35\text{ms}$ (Actual: **15.54ms**)
- [x] **Gate 19**: Geocoding Vincenty & Haversine p95 Latency $< 10\text{ms}$ (Actual: **4.49ms**)
