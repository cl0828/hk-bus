#!/usr/bin/env node
// hk-bus BBI (Bus-to-Bus Interchange / 轉乘優惠) compiler (v4.5).
// Runs in GitHub Actions (weekly + manual) or locally — never in a browser.
//
// Sources (all verified live HTTP 200 JSON endpoints):
//  * KMB / LWB: https://www.kmb.hk/storage/BBI_routeF1.js & BBI_routeB1.js
//  * Citybus:   https://www.citybus.com.hk/concessionApi/public/bbi/api/v1/scheme/tc/{2..95}
//
// Compiles all rules into a compact string-interned bbi.json (~250-350 KB gzipped)
// indexed by `${co}|${r1No}|${r1DestIdx}` for O(1) lazy-loaded browser lookups.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanName, fetchJson, mapLimit } from "../src/utils.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BBI_JSON = join(ROOT, "bbi.json");
const HEADERS = { "user-agent": "hk-bus-bbi-builder/4.5 (GitHub Actions; official open data)" };

// Type codes:
//  0 = free   (Leg 2 = $0; KMB 免費 / CTB L2)
//  1 = sub    (Leg 2 = max(0, leg2 - amt); KMB 減 $X / CTB FR)
//  2 = total  (Total = min(leg1 + leg2, amt); KMB 兩程合共 $X / CTB TF)
//  3 = pay    (Leg 2 = min(leg2, amt); KMB 付 $X / CTB FF)
//  4 = free1  (Leg 2 = max(0, leg2 - leg1); CTB L1)

const KMB_VALIDITY_MIN = { "^": 30, "#": 60, "*": 90, "@": 120, "": 150 };

function cleanDest(s) {
  return cleanName(String(s || "").replace(/\s+/g, " ").trim());
}

function cleanXchange(s) {
  const raw = cleanName(String(s || "").trim());
  if (!raw || raw.includes("任何能接駁") || raw === "--" || raw === "-") return "";
  // Strip trailing pole code like " (ST791)" or truncated " (ST5"
  return raw.replace(/\s*[（(][A-Z0-9\s-]*[)）]?\s*$/i, "").trim();
}

function parseKmbDiscount(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s.includes("免費")) return { type: 0, amt: 0 };
  let m = /減\s*\$([0-9.]+)/.exec(s);
  if (m) return { type: 1, amt: parseFloat(m[1]) };
  m = /兩程合共\s*\$([0-9.]+)/.exec(s);
  if (m) return { type: 2, amt: parseFloat(m[1]) };
  m = /付\s*\$([0-9.]+)/.exec(s);
  if (m) return { type: 3, amt: parseFloat(m[1]) };
  m = /回贈\s*\$([0-9.]+)/.exec(s);
  if (m) return { type: 1, amt: parseFloat(m[1]) };
  return null;
}

function parseNum(v) {
  if (v == null || v === "") return -1;
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : -1;
}

async function fetchKmbBbi() {
  const [f1, b1] = await Promise.all([
    fetchJson("https://www.kmb.hk/storage/BBI_routeF1.js", 45000, HEADERS),
    fetchJson("https://www.kmb.hk/storage/BBI_routeB1.js", 45000, HEADERS),
  ]);
  const out = [];
  for (const data of [f1, b1]) {
    if (!data || typeof data !== "object") continue;
    for (const [r1Raw, obj] of Object.entries(data)) {
      const r1No = String(r1Raw || "").trim().toUpperCase();
      const r1Dest = cleanDest(obj?.bus_arr?.[0]?.dest || "");
      const records = Array.isArray(obj?.Records) ? obj.Records : [];
      if (!r1No || !r1Dest || !records.length) continue;
      for (const rec of records) {
        const disc = parseKmbDiscount(rec.discount_max);
        if (!disc) continue;
        const r2No = String(rec.sec_routeno || "").trim().toUpperCase();
        const r2Dest = cleanDest(rec.sec_dest || "");
        if (!r2No) continue;
        const timeMin = KMB_VALIDITY_MIN[String(rec.validity ?? "").trim()] ?? 150;
        const maxChain = Math.max(1, parseInt(rec.success_cnt, 10) || 1);
        const stopHint = cleanXchange(rec.xchange);
        out.push({
          co: "KMB",
          r1No,
          r1Dest,
          r2No,
          r2Dest,
          type: disc.type,
          adult: Math.round(disc.amt * 10) / 10,
          child: -1,
          senior: -1,
          timeMin,
          maxChain,
          stopHint,
        });
      }
    }
  }
  return out;
}

async function fetchCtbScheme(id) {
  const url = `https://www.citybus.com.hk/concessionApi/public/bbi/api/v1/scheme/tc/${id}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1200 * attempt));
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) continue;
      const arr = await res.json();
      if (Array.isArray(arr)) return arr;
    } catch { /* retry on ECONNRESET / timeout */ }
  }
  return [];
}

async function fetchCtbBbi() {
  const ids = Array.from({ length: 94 }, (_, i) => i + 2);
  const out = [];
  // Polite concurrency=2 + 250ms spacing avoids triggering citybus.com.hk WAF connection resets
  await mapLimit(ids, 2, async (id) => {
    await new Promise((r) => setTimeout(r, 250));
    const arr = await fetchCtbScheme(id);
    if (!arr.length) return;
      for (const rec of arr) {
        const p1 = String(rec.firstProvider || "").trim().toUpperCase();
        const p2 = String(rec.secondProvider || "").trim().toUpperCase();
        if (!["CTB", "NWFB"].includes(p1) || !["CTB", "NWFB"].includes(p2)) continue;
        const r1No = String(rec.firstRoute || "").trim().toUpperCase();
        const r2No = String(rec.secondRoute || "").trim().toUpperCase();
        const r1Dest = cleanDest(rec.firstDirection || "");
        const r2Dest = cleanDest(rec.secondDirection || "");
        if (!r1No || !r2No) continue;
        const code = String(rec.discount || "").trim().toUpperCase();
        let type = -1, adult = -1, child = -1, senior = -1;
        if (code === "L2") {
          type = 0; adult = 0; child = 0; senior = 0;
        } else if (code === "L1") {
          type = 4; adult = 0; child = 0; senior = 0;
        } else if (code === "FR") {
          type = 1;
          adult = parseNum(rec.discountAmount?.adult);
          child = parseNum(rec.discountAmount?.child);
          senior = parseNum(rec.discountAmount?.senior);
        } else if (code === "TF") {
          type = 2;
          adult = parseNum(rec.totalFare?.adult);
          child = parseNum(rec.totalFare?.child);
          senior = parseNum(rec.totalFare?.senior);
        } else if (code === "FF") {
          type = 3;
          adult = parseNum(rec.discountAmount?.adult);
          child = parseNum(rec.discountAmount?.child);
          senior = parseNum(rec.discountAmount?.senior);
        }
        if (type < 0 || (type !== 0 && type !== 4 && adult < 0)) continue;
        const timeMin = Math.max(30, parseInt(rec.timeLimit, 10) || 120);
        const stopHint = cleanXchange(rec.stopName || "");
        out.push({
          co: "CTB",
          r1No,
          r1Dest,
          r2No,
          r2Dest,
          type,
          adult,
          child,
          senior,
          timeMin,
          maxChain: 1,
          stopHint,
        });
      }
  });
  return out;
}

export function compileBbiPayload(entries) {
  const dests = [""];
  const destIdxMap = new Map([["", 0]]);
  const internDest = (s) => {
    const k = String(s || "");
    if (!destIdxMap.has(k)) { destIdxMap.set(k, dests.length); dests.push(k); }
    return destIdxMap.get(k);
  };

  const stops = [""];
  const stopIdxMap = new Map([["", 0]]);
  const internStop = (s) => {
    const k = String(s || "");
    if (!stopIdxMap.has(k)) { stopIdxMap.set(k, stops.length); stops.push(k); }
    return stopIdxMap.get(k);
  };

  const rules = {};
  const seenByKey = new Map();

  for (const e of entries) {
    const d1 = internDest(e.r1Dest);
    const d2 = internDest(e.r2Dest);
    const st = internStop(e.stopHint);
    const key = `${e.co}|${e.r1No}|${d1}`;
    let seen = seenByKey.get(key);
    if (!seen) { seen = new Set(); seenByKey.set(key, seen); rules[key] = []; }
    const sig = `${e.r2No}|${d2}|${e.type}|${e.adult}|${e.child}|${e.senior}|${e.timeMin}|${e.maxChain}|${st}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    // Compact 7-element tuple for KMB (omits -1/-1 child/senior), 9-element when explicit child/senior exists (CTB)
    const tuple = e.child >= 0 || e.senior >= 0
      ? [e.r2No, d2, e.type, e.adult, e.timeMin, e.maxChain, st, e.child, e.senior]
      : [e.r2No, d2, e.type, e.adult, e.timeMin, e.maxChain, st];
    rules[key].push(tuple);
  }

  return {
    builtAt: new Date().toISOString(),
    dests,
    stops,
    rules,
  };
}

// Run CLI when invoked directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let kmb = [], ctb = [];
  try {
    kmb = await fetchKmbBbi();
    console.log(`KMB/LWB BBI fetched: ${kmb.length} records`);
  } catch (err) {
    console.error("KMB BBI fetch failed:", err?.message || err);
  }
  try {
    ctb = await fetchCtbBbi();
    console.log(`CTB BBI fetched: ${ctb.length} records`);
  } catch (err) {
    console.error("CTB BBI fetch failed:", err?.message || err);
  }

  if (kmb.length < 10000 && existsSync(BBI_JSON)) {
    console.warn("KMB BBI incomplete; preserving existing bbi.json.");
    process.exit(0);
  }
  if (!kmb.length && !ctb.length) {
    throw new Error("Both KMB and Citybus BBI feeds failed");
  }

  // If one operator's feed temporarily failed/rate-limited, preserve its rules from existing bbi.json
  let prevCtbEntries = [];
  if (!ctb.length && existsSync(BBI_JSON)) {
    try {
      const prev = JSON.parse(readFileSync(BBI_JSON, "utf8"));
      for (const [k, tuples] of Object.entries(prev.rules || {})) {
        if (!k.startsWith("CTB|")) continue;
        const [, r1No, d1Idx] = k.split("|");
        const r1Dest = prev.dests?.[+d1Idx] || "";
        for (const t of tuples) {
          prevCtbEntries.push({
            co: "CTB",
            r1No,
            r1Dest,
            r2No: t[0],
            r2Dest: prev.dests?.[t[1]] || "",
            type: t[2],
            adult: t[3],
            timeMin: t[4],
            maxChain: t[5],
            stopHint: prev.stops?.[t[6]] || "",
            child: t.length > 7 ? t[7] : -1,
            senior: t.length > 8 ? t[8] : -1,
          });
        }
      }
      if (prevCtbEntries.length) console.log(`Preserved ${prevCtbEntries.length} existing CTB BBI records.`);
    } catch { /* ignore */ }
  }

  const payload = compileBbiPayload([...kmb, ...(ctb.length ? ctb : prevCtbEntries)]);
  const json = JSON.stringify(payload);
  writeFileSync(BBI_JSON, json);
  console.log(
    `bbi.json written: keys=${Object.keys(payload.rules).length} dests=${payload.dests.length}`
    + ` stops=${payload.stops.length} rawKB=${Math.round(Buffer.byteLength(json) / 1024)}`,
  );
}
