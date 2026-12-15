#!/usr/bin/env node
// hk-bus TD Traffic Notices pre-fetcher (v4.0) — runs in GitHub Actions.
//
// Scrapes and parses official Transport Department (td.gov.hk) traffic notices
// server-side using the shared parser in ../src/notices-parser.js and writes a
// compact notices.json beside index.html. Phones then make 1 tiny same-origin
// request instead of 100+ HTML requests to td.gov.hk on every open.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBusNoticesFromTd } from "../src/notices-parser.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOTICES_JSON = join(ROOT, "notices.json");
const HEARTBEAT_MS = 4 * 3600 * 1000;

const notices = await loadBusNoticesFromTd({
  "user-agent": "hk-bus-notices-builder/4.4 (GitHub Actions; official open data)",
});

// Skip rewriting when TD notices haven't changed and the existing snapshot is still fresh (<4h),
// avoiding noisy hourly commits while catching any new/updated notice within an hour.
if (existsSync(NOTICES_JSON)) {
  try {
    const prev = JSON.parse(readFileSync(NOTICES_JSON, "utf8"));
    const ageMs = Date.now() - Date.parse(prev.fetchedAt || "");
    if (Array.isArray(prev.notices) && JSON.stringify(prev.notices) === JSON.stringify(notices) && Number.isFinite(ageMs) && ageMs < HEARTBEAT_MS) {
      console.log(`notices.json unchanged (${notices.length} notices, age ${Math.round(ageMs / 60000)} min); skipping rewrite.`);
      process.exit(0);
    }
  } catch { /* fall through and write fresh notices.json */ }
}

const payload = {
  fetchedAt: new Date().toISOString(),
  notices,
};

writeFileSync(NOTICES_JSON, JSON.stringify(payload));
console.log(`notices.json written: fetchedAt=${payload.fetchedAt} notices=${notices.length}`);
