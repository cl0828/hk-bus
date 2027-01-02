#!/usr/bin/env node
// hk-bus MTR Heavy Rail static data builder (v7.0) — runs in GitHub Actions or locally.
// Fetches official MTR Open Data CSVs (mtr_lines_and_stations.csv, mtr_lines_fares.csv,
// airport_express_fares.csv), merges verified station GPS/edge ride times from scripts/mtr-meta.json,
// and emits a compact lazy-loaded mtr.json (~95 KB raw / ~16 KB gzip).

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const META_PATH = join(ROOT, "scripts", "mtr-meta.json");
const OUT_PATH = join(ROOT, "mtr.json");

const LINES_CSV_URL = "https://opendata.mtr.com.hk/data/mtr_lines_and_stations.csv";
const FARES_CSV_URL = "https://opendata.mtr.com.hk/data/mtr_lines_fares.csv";
const AEL_FARES_CSV_URL = "https://opendata.mtr.com.hk/data/airport_express_fares.csv";
const HK_HOLIDAYS_1823_URL = "https://www.1823.gov.hk/common/ical/tc.json";

function parseCsv(text) {
  const rows = [];
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = [];
    let cur = "", inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQ = false;
        else cur += ch;
      } else if (ch === '"') {
        inQ = true;
      } else if (ch === ",") {
        cols.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    rows.push(cols);
  }
  const header = (rows.shift() || []).map((h) => h.trim());
  const colIdx = Object.fromEntries(header.map((h, i) => [h, i]));
  return { header, colIdx, rows };
}

async function fetchText(url, name) {
  const res = await fetch(url, {
    headers: { "user-agent": "hk-bus-mtr-builder/7.0 (official open data)" },
  });
  if (!res.ok) throw new Error(`${name} failed: HTTP ${res.status}`);
  return res.text();
}

const meta = JSON.parse(readFileSync(META_PATH, "utf8"));
const [linesTxt, faresTxt, aelTxt, holJson] = await Promise.all([
  fetchText(LINES_CSV_URL, "mtr_lines_and_stations.csv"),
  fetchText(FARES_CSV_URL, "mtr_lines_fares.csv"),
  fetchText(AEL_FARES_CSV_URL, "airport_express_fares.csv"),
  fetchText(HK_HOLIDAYS_1823_URL, "1823_holidays.json").then((t) => JSON.parse(t)).catch(() => null),
]);

// Dynamically derive official HK Lunar New Year's Eve overnight dates from HKSAR 1823 ("農曆年初一" minus 1 day).
// Avoids hardcoding dates and avoids ICU Chinese-calendar 4-min midnight drift (e.g. 2027-02-06 23:56 HKT new moon).
const dynamicSpecialHours = [...(meta.specialHours || [])];
const holidayYears = new Set();
const vevents = holJson?.vcalendar?.[0]?.vevent || [];
for (const ev of vevents) {
  const dtRaw = String(ev?.dtstart?.[0] || "");
  if (!/^\d{8}$/.test(dtRaw)) continue;
  holidayYears.add(dtRaw.slice(0, 4));
  if (!String(ev?.summary || "").includes("農曆年初一")) continue;
  const cny1 = new Date(`${dtRaw.slice(0, 4)}-${dtRaw.slice(4, 6)}-${dtRaw.slice(6, 8)}T12:00:00+08:00`);
  const eveYmd = new Date(cny1.getTime() - 86400000).toISOString().slice(0, 10);
  if (!dynamicSpecialHours.some((s) => s.date === eveYmd)) {
    dynamicSpecialHours.push({
      date: eveYmd,
      labelTc: "農曆除夕通宵服務",
      overnight: true,
      excludeLines: ["AEL", "DRL"],
      excludeDests: ["LOW", "LMC"],
      source: "1823",
    });
  }
}

const parsedLines = parseCsv(linesTxt);
const parsedFares = parseCsv(faresTxt);
const parsedAel = parseCsv(aelTxt);

// 1. Collect stations & line direction sequences
const stationMap = new Map(); // code -> { code, id, tc, en, lines: Set }
const dirSeqs = new Map(); // `${line}|${dir}` -> [{ seq, code }]

for (const r of parsedLines.rows) {
  const line = r[parsedLines.colIdx["Line Code"]];
  const dir = r[parsedLines.colIdx["Direction"]];
  const code = r[parsedLines.colIdx["Station Code"]];
  const id = parseInt(r[parsedLines.colIdx["Station ID"]], 10);
  const tc = (r[parsedLines.colIdx["Chinese Name"]] || "").replace(/恒/g, "恆").replace(/茘/g, "荔");
  const en = r[parsedLines.colIdx["English Name"]] || "";
  const seq = parseFloat(r[parsedLines.colIdx["Sequence"]]) || 0;
  if (!line || !dir || !code || !Number.isFinite(id)) continue;

  let st = stationMap.get(code);
  if (!st) {
    st = { code, id, tc, en, lines: new Set() };
    stationMap.set(code, st);
  }
  st.lines.add(line);

  const dk = `${line}|${dir}`;
  if (!dirSeqs.has(dk)) dirSeqs.set(dk, []);
  dirSeqs.get(dk).push({ seq, code });
}

// Add Racecourse (RAC, ID 70) on EAL from mtr-meta.json (official fares exist in mtr_lines_fares.csv)
if (!stationMap.has("RAC") && meta.stations.RAC) {
  stationMap.set("RAC", {
    code: "RAC",
    id: meta.stations.RAC.id || 70,
    tc: meta.stations.RAC.tc || "馬場",
    en: meta.stations.RAC.en || "Racecourse",
    lines: new Set(["EAL"]),
  });
}

// Stable sorted station list
const stations = [...stationMap.values()]
  .sort((a, b) => a.id - b.id || a.code.localeCompare(b.code))
  .map((st) => {
    const m = meta.stations[st.code];
    if (!m) console.warn(`[warn] Missing mtr-meta.json coordinates for station ${st.code} (${st.tc})`);
    return [
      st.code,
      st.id,
      st.tc,
      st.en,
      m?.lat ?? 0,
      m?.lng ?? 0,
      [...st.lines].sort(),
      m?.aliases || [],
      m?.crossBorder ? 1 : m?.racecourseOnly ? 2 : 0, // flags: 1=crossBorder, 2=racecourseOnly
    ];
  });

const idxByCode = new Map(stations.map((s, i) => [s[0], i]));
const idxById = new Map(stations.map((s, i) => [s[1], i]));

// 2. Build lines object & rail edges
const lines = {};
const edgeSeen = new Set();
const edges = [];

const edgeMinOf = (line, a, b) =>
  meta.edgeMins[`${line}:${a}-${b}`] ?? meta.edgeMins[`${line}:${b}-${a}`] ?? 3;

for (const [lineCode, lm] of Object.entries(meta.lines)) {
  const dirs = {};
  for (const [dk, arr] of dirSeqs.entries()) {
    if (!dk.startsWith(`${lineCode}|`)) continue;
    const dir = dk.split("|")[1];
    const ordered = arr.slice().sort((a, b) => a.seq - b.seq).map((x) => x.code);
    dirs[dir] = ordered;
    for (let i = 0; i + 1 < ordered.length; i++) {
      const a = ordered[i], b = ordered[i + 1];
      const ai = idxByCode.get(a), bi = idxByCode.get(b);
      if (ai == null || bi == null) continue;
      const ek = `${lineCode}|${Math.min(ai, bi)}|${Math.max(ai, bi)}`;
      if (edgeSeen.has(ek)) continue;
      edgeSeen.add(ek);
      edges.push([ai, bi, lineCode, edgeMinOf(lineCode, a, b)]);
    }
  }
  // Add Racecourse bypass edges on EAL (SHT <-> RAC <-> UNI)
  if (lineCode === "EAL" && idxByCode.has("RAC")) {
    const shtI = idxByCode.get("SHT"), racI = idxByCode.get("RAC"), uniI = idxByCode.get("UNI");
    if (shtI != null && racI != null) edges.push([shtI, racI, "EAL", edgeMinOf("EAL", "SHT", "RAC")]);
    if (racI != null && uniI != null) edges.push([racI, uniI, "EAL", edgeMinOf("EAL", "RAC", "UNI")]);
  }
  lines[lineCode] = {
    tc: lm.tc,
    en: lm.en,
    color: lm.color,
    openAir: Boolean(lm.openAir),
    firstClass: Boolean(lm.firstClass),
    noTwoDollar: Boolean(lm.noTwoDollar),
    first: lm.first,
    last: lm.last,
    headwayPeak: lm.headwayPeak,
    headwayOff: lm.headwayOff,
    dirs,
  };
}

// 3. Build compact 98 x 98 integer-tenth O-D fare tables (0 = unavailable/same station)
const N = stations.length;
const adt = new Array(N * N).fill(0);
const chd = new Array(N * N).fill(0);
const eld = new Array(N * N).fill(0);
const joy = new Array(N * N).fill(0);

const toTenth = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10) : 0;
};

let domesticCount = 0;
for (const r of parsedFares.rows) {
  const fromId = parseInt(r[parsedFares.colIdx.SRC_STATION_ID], 10);
  const toId = parseInt(r[parsedFares.colIdx.DEST_STATION_ID], 10);
  const fi = idxById.get(fromId);
  const ti = idxById.get(toId);
  if (fi == null || ti == null || fi === ti) continue;
  const off = fi * N + ti;
  const fa = toTenth(r[parsedFares.colIdx.OCT_ADT_FARE]);
  if (fa > 0) {
    adt[off] = fa;
    chd[off] = toTenth(r[parsedFares.colIdx.OCT_CON_CHILD_FARE]) || Math.round(fa / 2);
    eld[off] = toTenth(r[parsedFares.colIdx.OCT_CON_ELDERLY_FARE]) || 20;
    joy[off] = toTenth(r[parsedFares.colIdx.OCT_JOYYOU_SIXTY_FARE]) || 20;
    domesticCount++;
  }
}

// Merge Airport Express official Octopus fares (both directions; $2 scheme does NOT apply on AEL)
let aelCount = 0;
for (const r of parsedAel.rows) {
  const fromId = parseInt(r[parsedAel.colIdx.ST_FROM_ID], 10);
  const toId = parseInt(r[parsedAel.colIdx.ST_TO_ID], 10);
  const fi = idxById.get(fromId);
  const ti = idxById.get(toId);
  if (fi == null || ti == null || fi === ti) continue;
  const fa = toTenth(r[parsedAel.colIdx.OCT_ADT_FARE]);
  const fc = toTenth(r[parsedAel.colIdx.OCT_CHD_FARE]) || Math.round(fa / 2);
  if (fa > 0) {
    for (const [a, b] of [[fi, ti], [ti, fi]]) {
      const off = a * N + b;
      // Only overwrite if domestic table had 0 (AIR / AWE pairs)
      if (!adt[off]) {
        adt[off] = fa;
        chd[off] = fc;
        eld[off] = fa; // AEL excluded from $2 scheme
        joy[off] = fa;
        aelCount++;
      }
    }
  }
}

const interchanges = (meta.interchanges || [])
  .map((x) => {
    const ai = idxByCode.get(x.a), bi = idxByCode.get(x.b);
    return ai != null && bi != null ? [ai, bi, x.walkMin, x.paidArea ? 1 : 0] : null;
  })
  .filter(Boolean);

const payload = {
  builtAt: new Date().toISOString(),
  stationCount: N,
  lineCount: Object.keys(lines).length,
  lines,
  stations,
  edges,
  interchanges,
  earlyBirdExits: meta.earlyBirdExits || [],
  promos: meta.promos || [],
  specialHours: dynamicSpecialHours,
  specialHoursCoveredYears: [...holidayYears].sort(),
  fares: { n: N, adt, chd, eld, joy },
};

if (N < 95 || Object.keys(lines).length !== 10 || domesticCount < 8000) {
  throw new Error(`Invalid MTR dataset built: stations=${N}, lines=${Object.keys(lines).length}, fares=${domesticCount}`);
}

const json = JSON.stringify(payload);
writeFileSync(OUT_PATH, json);
console.log(
  `mtr.json written: builtAt=${payload.builtAt} lines=${payload.lineCount} stations=${N}`
  + ` edges=${edges.length} interchanges=${interchanges.length} fares=${domesticCount}(+${aelCount} AEL)`
  + ` size=${(json.length / 1024).toFixed(1)} KB`,
);
