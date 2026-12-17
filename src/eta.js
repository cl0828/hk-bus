import { annotateFirstLast, firstLastBadges } from "./services.js";
import { store } from "./store.js";
import { clockOf, createLruMap, esc, fetchJson, flat, freshEtas, isArrivingEta, mapLimit } from "./utils.js";

const etaFresh = (iso) => {
  const t = Date.parse(iso);
  const now = Date.now();
  return Number.isFinite(t) && t >= now - 60000 && t <= now + 150 * 60000;
};

// Stop-ETA responses are shared across routes/views within short TTLs (bounded LRUs).
const kmbStopEtaCache = createLruMap(250);
const ctbStopEtaCache = createLruMap(200);
const nlbStopEtaCache = createLruMap(150);

export function clearEtaCache() {
  kmbStopEtaCache.clear();
  ctbStopEtaCache.clear();
  nlbStopEtaCache.clear();
}

export function kmbStopEta(stopId) {
  const hit = kmbStopEtaCache.get(stopId);
  if (hit && Date.now() - hit.at < 20000) return hit.promise;
  const promise = fetchJson(`https://data.etabus.gov.hk/v1/transport/kmb/stop-eta/${stopId}`, 9000)
    .then((raw) => (Array.isArray(raw.data) ? raw.data : null))
    .catch(() => { kmbStopEtaCache.delete(stopId); return null; });
  kmbStopEtaCache.set(stopId, { at: Date.now(), promise });
  return promise;
}

function ctbStopEta(stopId, route) {
  const key = `${stopId}|${route}`;
  const hit = ctbStopEtaCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit.promise;
  const promise = fetchJson(
    `https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/${stopId}/${encodeURIComponent(route)}`,
    6000,
  )
    .then((raw) => (Array.isArray(raw.data) ? raw.data : null))
    .catch(() => { ctbStopEtaCache.delete(key); return null; });
  ctbStopEtaCache.set(key, { at: Date.now(), promise });
  return promise;
}

function nlbStopEta(nlbRouteId, stopId) {
  const key = `${nlbRouteId}|${stopId}`;
  const hit = nlbStopEtaCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit.promise;
  const promise = fetchJson(
    `https://rt.data.gov.hk/v2/transport/nlb/stop.php?action=estimatedArrivals&routeId=${encodeURIComponent(nlbRouteId)}&stopId=${encodeURIComponent(stopId)}&language=zh`,
    7000,
  )
    .then((raw) => (Array.isArray(raw?.estimatedArrivals) ? raw.estimatedArrivals : null))
    .catch(() => { nlbStopEtaCache.delete(key); return null; });
  nlbStopEtaCache.set(key, { at: Date.now(), promise });
  return promise;
}

export function parseNlbEtaTime(s) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(s || "").trim());
  return m ? `${m[1]}T${m[2]}+08:00` : null;
}

export async function liveEtasAtStop(r, stop) {
  try {
    if (r.src === "nlb") {
      if (!r.nlbRouteId) return { etas: [], remarks: [], ok: true, none: true };
      const arrivals = await nlbStopEta(r.nlbRouteId, stop.stopId);
      if (!arrivals) return { etas: [], remarks: [], ok: false };
      const rows = [];
      for (const d of arrivals) {
        const iso = parseNlbEtaTime(d.estimatedArrivalTime);
        if (!iso || !etaFresh(iso)) continue;
        const rmkParts = [];
        if (d.routeVariantName) rmkParts.push(String(d.routeVariantName).trim());
        if (d.noGPS === 1) rmkParts.push("預定班次");
        rows.push({ eta: iso, rmk: rmkParts.join(" · ") });
      }
      return { etas: freshEtas(rows, Date.now()), remarks: [], ok: true };
    }
    if (r.src === "ctb") {
      const data = await ctbStopEta(stop.stopId, r.route);
      if (!data) return { etas: [], remarks: [], ok: false };
      let rows = data.filter((d) => d.dir === r.bound);
      if (!rows.some((d) => d.eta && etaFresh(d.eta))) {
        const destRows = data.filter(
          (d) => flat(d.dest_tc) === r.destFlatTc || (r.destEn && flat(d.dest_en) === r.destFlatEn),
        );
        if (destRows.length) rows = destRows;
      }
      return {
        etas: freshEtas(
          rows.filter((d) => d.eta && etaFresh(d.eta)).map((d) => ({ eta: d.eta, rmk: d.rmk_tc || "" })),
          Date.now(),
        ),
        remarks: [...new Set(rows.filter((d) => !d.eta && d.rmk_tc).map((d) => d.rmk_tc))],
        ok: true,
      };
    }
    const data = await kmbStopEta(stop.stopId);
    if (!data) return { etas: [], remarks: [], ok: false };
    const rows = data.filter((d) => d.route === r.route && d.dir === r.bound && (d.service_type ?? 1) === r.serviceType);
    return {
      etas: freshEtas(
        rows.filter((d) => d.eta && etaFresh(d.eta)).map((d) => ({ eta: d.eta, rmk: d.rmk_tc || "" })),
        Date.now(),
      ),
      remarks: [...new Set(rows.filter((d) => !d.eta && d.rmk_tc).map((d) => d.rmk_tc))],
      ok: true,
    };
  } catch {
    return { etas: [], remarks: [], ok: false };
  }
}

export async function liveRouteEtas(r) {
  const bySeq = new Map();
  if (r.src === "nlb" && !r.nlbRouteId) return { state: "none", bySeq };
  if (r.src === "kmb") {
    try {
      const raw = await fetchJson(
        `https://data.etabus.gov.hk/v1/transport/kmb/route-eta/${encodeURIComponent(r.route)}/${r.serviceType}`,
        15000,
      );
      if (!Array.isArray(raw.data)) return { state: "unavailable", bySeq };
      for (const d of raw.data) {
        if (d.dir !== r.bound || d.seq == null) continue;
        const cur = bySeq.get(d.seq) || { etas: [], remark: null };
        if (!d.eta) {
          if (d.rmk_tc && !cur.remark) cur.remark = d.rmk_tc;
        } else if (etaFresh(d.eta)) {
          cur.etas.push({ eta: d.eta, rmk: d.rmk_tc || "" });
        }
        bySeq.set(d.seq, cur);
      }
      for (const v of bySeq.values()) v.etas.sort((a, b) => a.eta.localeCompare(b.eta));
      const need = r.stopIdxs
        .map((si, i) => ({ si, seq: i + 1 }))
        .filter(({ seq }) => (bySeq.get(seq)?.etas.length ?? 0) < 3);
      await mapLimit(need, 12, async ({ si, seq }) => {
        const res = await liveEtasAtStop(r, store.STOPS[si]);
        if (!res.etas.length) return;
        const cur = bySeq.get(seq) || { etas: [], remark: null };
        const byTime = new Map(cur.etas.map((e) => [e.eta, e]));
        for (const e of res.etas) if (!byTime.has(e.eta)) byTime.set(e.eta, e);
        cur.etas = [...byTime.values()].sort((a, b) => a.eta.localeCompare(b.eta));
        bySeq.set(seq, cur);
      });
      return { state: "ok", bySeq };
    } catch {
      return { state: "unavailable", bySeq };
    }
  }
  let failures = 0, partial = false;
  const deadline = Date.now() + 8000;
  await mapLimit(
    r.stopIdxs.map((si, i) => ({ si, seq: i + 1 })),
    12,
    async ({ si, seq }) => {
      const remain = deadline - Date.now();
      if (remain <= 0) {
        partial = true;
        failures++;
        bySeq.set(seq, { etas: [], remark: null });
        return;
      }
      let tId = null;
      const res = await Promise.race([
        liveEtasAtStop(r, store.STOPS[si]),
        new Promise((resolve) => { tId = setTimeout(() => resolve({ etas: [], remarks: [], ok: false, timedOut: true }), remain); }),
      ]).finally(() => { if (tId) clearTimeout(tId); });
      if (res.timedOut) partial = true;
      if (!res.ok) failures++;
      bySeq.set(seq, { etas: res.etas, remark: res.remarks[0] || null });
    },
  );
  if (failures > 0 && failures < r.stopIdxs.length) partial = true;
  return { state: failures === r.stopIdxs.length && r.stopIdxs.length ? "unavailable" : "ok", bySeq, partial };
}

export function etaStatusHtml(id, autoSecs) {
  return `<div class="etastatus dim small" role="status"><span id="${id}">載入即時班次中…</span><button type="button" class="refreshbtn" id="refreshbtn" aria-label="重新整理班次">↻ 重新整理</button><span class="dim" style="font-size:12px">每 ${autoSecs || 45} 秒自動更新</span></div>`;
}

export function clocksHtml(etas, r, seq) {
  if (!etas.length) return "";
  const first = Date.parse(etas[0].eta);
  const top3 = etas.slice(0, 3);
  const flags = r && seq ? annotateFirstLast(r, seq, top3) : [];
  return `<div class="clocks">${top3.map((e, i) => {
    const gap = Math.round((Date.parse(e.eta) - first) / 60000);
    const fl = r && seq ? firstLastBadges(flags[i]) : "";
    let rmk = e.rmk || "";
    if (flags[i]?.isLast) rmk = rmk.replace(/(?:^|\s*[·・,，]\s*)(?:最後班次|尾班車)(?=\s*[·・,，]|$)/g, "");
    if (flags[i]?.isFirst) rmk = rmk.replace(/(?:^|\s*[·・,，]\s*)(?:頭班車|首班車)(?=\s*[·・,，]|$)/g, "");
    rmk = rmk.replace(/^[·・,，\s]+|[·・,，\s]+$/g, "");
    return `<div class="${i === 0 ? "first" : ""}">${clockOf(e.eta)}${i > 0 && gap > 0 ? `<span class="gap">+${gap} 分鐘</span>` : ""}${rmk ? `<span class="gap">${esc(rmk)}</span>` : ""}${fl}</div>`;
  }).join("")}</div>`;
}

// 🚌 marks: one per bus at its next stop (ETA-inferred, not GPS).
export function computeBusMarks(bySeq, totalStops, nowMs) {
  const marks = new Map();
  const firsts = [];
  for (let seq = 1; seq <= totalStops; seq++) {
    const etas = freshEtas(bySeq.get(seq)?.etas || [], nowMs);
    if (etas.length) firsts.push({ seq, eta: etas[0].eta, t: Date.parse(etas[0].eta) });
  }
  const arriving = firsts.filter((f) => isArrivingEta(f.eta, nowMs));
  const groups = [];
  for (const a of arriving) {
    const g = groups[groups.length - 1];
    const prev = g?.[g.length - 1];
    if (g && prev && a.seq === prev.seq + 1 && a.t - prev.t >= -60000 && a.t - prev.t <= 180000) g.push(a);
    else groups.push([a]);
  }
  const arrivingSeqs = new Set(arriving.map((a) => a.seq));
  for (const g of groups) marks.set(g[0].seq, { eta: g[0].eta, arriving: true });
  const candidates = [];
  firsts.forEach((f, i) => {
    const prev = i > 0 ? firsts[i - 1] : null;
    if (!prev) { candidates.push(f); return; }
    if (prev.seq === f.seq - 1 && f.t < prev.t - 90000) candidates.push(f);
    else if (prev.seq < f.seq - 1 && f.t < prev.t - 180000) candidates.push(f);
  });
  const inferred = candidates.filter((c, i) => {
    if (arrivingSeqs.has(c.seq)) return false;
    const end = candidates[i + 1]?.seq ?? Infinity;
    return !groups.some((g) => g[0].seq >= c.seq && g[0].seq < end);
  });
  for (const c of inferred.slice(0, 3)) {
    if (!marks.has(c.seq)) marks.set(c.seq, { eta: c.eta, arriving: isArrivingEta(c.eta, nowMs) });
  }
  return marks;
}
