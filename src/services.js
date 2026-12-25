import { HK_HOLIDAYS, PEAK_ADVICE_TC, PEAK_DEFINITION_TC, WEEKDAY_TC } from "./constants.js";
import { clockOf, esc, fmtMin, hktMidnight, hktNow, hktParts } from "./utils.js";

// ---- Peak hour detection & banners ----
export function isPeakAt(date) {
  const p = hktParts(date);
  if (p.weekdayMon0 > 4 || HK_HOLIDAYS.has(p.ymd)) return false;
  return (p.minutes >= 450 && p.minutes < 570) || (p.minutes >= 1050 && p.minutes < 1170);
}

export function peakNowLabel() {
  const now = new Date();
  if (!isPeakAt(now)) return null;
  const p = hktParts(now);
  return `${WEEKDAY_TC[(p.weekdayMon0 + 1) % 7]} ${fmtMin(Math.floor(p.minutes))}`;
}

export function peakInputLabel(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value || "");
  if (!m) return null;
  if (HK_HOLIDAYS.has(`${m[1]}-${m[2]}-${m[3]}`)) return null;
  const weekday = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay();
  const mins = +m[4] * 60 + +m[5];
  if (weekday < 1 || weekday > 5 || !((mins >= 450 && mins < 570) || (mins >= 1050 && mins < 1170))) return null;
  return `${WEEKDAY_TC[weekday]} ${m[4]}:${m[5]}`;
}

export function peakBanner(heading, showDefinition) {
  return `<div class="peak" role="status">⚠️ <span class="accent">${esc(heading)}</span> — ${PEAK_ADVICE_TC}${showDefinition ? `<div class="dim small" style="font-weight:400;margin-top:4px">繁忙時段以${PEAK_DEFINITION_TC}計算；行程規劃嘅車程估算喺繁忙時段會調高約 18%，即時班次本身已反映路面情況。</div>` : ""}</div>`;
}

export const peakNowBanner = () => {
  const l = peakNowLabel();
  return l ? peakBanner(`而家係繁忙時段（${l}）`) : "";
};

// ---- Service pattern / labels / first-last ----
export function serviceOn(r, serviceDay) {
  return r.services.filter((s) => s.days[serviceDay] === "1");
}

export function serviceDaysLabel(days) {
  if (days.length === 7) return "每日";
  const names = ["一", "二", "三", "四", "五", "六", "日"];
  const parts = [];
  for (let i = 0; i < days.length; ) {
    let j = i;
    while (j + 1 < days.length && days[j + 1] === days[j] + 1) j++;
    const start = days[i], end = days[j];
    if (end - start >= 2) parts.push(`${names[start]}至${names[end]}`);
    else for (let k = start; k <= end; k++) parts.push(names[k]);
    i = j + 1;
  }
  return `星期${parts.join("、")}${days.includes(6) ? "及公眾假期" : ""}`;
}

// Midnight-wrap normalization: separated after-midnight tail belongs to previous service day (specialLast),
// overnight-only routes rotate to 23:50–05:10 style spans.
export function normalizeServices(services, bands) {
  const intervalsOn = (d) => {
    const iv = bands.filter((b) => b.days[d] === "1").map((b) => [b.start, b.end]).sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [st, e] of iv) {
      const lastIv = out[out.length - 1];
      if (lastIv && st - lastIv[1] <= 45) lastIv[1] = Math.max(lastIv[1], e);
      else out.push([st, e]);
    }
    return out;
  };
  const earlyTail = (iv) => {
    const list = iv.filter(([st, e]) => st < 240 && e <= 360);
    return list.length ? [list[0][0], Math.max(...list.map((x) => x[1]))] : null;
  };
  const mainOf = (iv) => iv.find(([st, e]) => st >= 240 && st <= 1200 && e >= 1200) || null;
  const perDay = [];
  for (let d = 0; d < 7; d++) {
    const entries = services.filter((x) => x.days[d] === "1");
    if (!entries.length) { perDay.push(null); continue; }
    let first = Math.min(...entries.map((x) => x.first));
    let last = Math.max(...entries.map((x) => x.last));
    let specialLast;
    const iv = intervalsOn(d);
    const main = mainOf(iv);
    const early = earlyTail(iv);
    if (main && early && early[1] <= main[0] - 60) {
      const cand = entries.map((x) => x.first).filter((f) => f >= 240);
      first = cand.length ? Math.min(...cand) : main[0];
      last = Math.max(main[1], last >= 1200 ? last : 0);
    }
    if (iv.some(([st, e]) => e >= 1200 && st <= 1200)) {
      const niv = intervalsOn((d + 1) % 7);
      const nmain = mainOf(niv);
      const nearly = earlyTail(niv);
      if (nearly && nmain && nearly[1] <= nmain[0] - 60) {
        const sp = 1440 + nearly[1];
        if (sp > last) specialLast = sp;
      }
    }
    if (!main) {
      const late = iv.find(([st]) => st >= 1320);
      const earlyEnds = iv.filter(([st, e]) => st < 360 && e <= 720).map((x) => x[1]);
      if (late && earlyEnds.length) {
        first = late[0];
        last = 1440 + Math.max(Math.max(...earlyEnds), late[1] - 1440);
        specialLast = undefined;
      }
    }
    const allExact = entries.every((x) => Array.isArray(x.exact) && x.exact.length > 0);
    const exactList = allExact ? [...new Set(entries.flatMap((x) => x.exact))].sort((a, b) => a - b) : null;
    const exact = exactList && exactList.length <= 6 && specialLast == null ? exactList : null;
    perDay.push({
      first,
      last,
      ...(specialLast != null ? { specialLast } : {}),
      ...(exact ? { exact } : {}),
    });
  }
  const groups = new Map();
  perDay.forEach((x, d) => {
    if (!x) return;
    const key = `${x.first}|${x.last}|${x.specialLast ?? ""}|${x.exact ? x.exact.join("/") : ""}`;
    const g = groups.get(key);
    if (g) g.days.push(d);
    else groups.set(key, { days: [d], ...x });
  });
  return [...groups.values()].map((g) => ({
    days: Array.from({ length: 7 }, (_, d) => (g.days.includes(d) ? "1" : "0")).join(""),
    first: g.first,
    last: g.last,
    ...(g.specialLast != null ? { specialLast: g.specialLast } : {}),
    ...(g.exact ? { exact: g.exact } : {}),
  }));
}

export function serviceHoursSummary(services) {
  const perDay = Array.from({ length: 7 }, () => null);
  for (const s of services) {
    for (let d = 0; d < 7; d++) {
      if (s.days[d] !== "1") continue;
      const cur = perDay[d];
      if (!cur) perDay[d] = { first: s.first, last: s.last, specialLast: s.specialLast, exact: s.exact ? [...s.exact] : null };
      else {
        cur.first = Math.min(cur.first, s.first);
        cur.last = Math.max(cur.last, s.last);
        if (s.specialLast != null) cur.specialLast = Math.max(cur.specialLast ?? 0, s.specialLast);
        if (cur.exact && s.exact) {
          const merged = [...new Set([...cur.exact, ...s.exact])].sort((a, b) => a - b);
          cur.exact = merged.length <= 6 ? merged : null;
        } else {
          cur.exact = null;
        }
      }
    }
  }
  if (perDay.every((x) => x == null)) return "暫無班次資料（特別日子服務以營辦商公布為準）";
  const groups = new Map();
  perDay.forEach((x, d) => {
    if (!x) return;
    const key = `${x.first}-${x.last}-${x.specialLast ?? ""}-${x.exact ? x.exact.join("/") : ""}`;
    const g = groups.get(key);
    if (g) g.days.push(d);
    else groups.set(key, { days: [d], first: x.first, last: x.last, specialLast: x.specialLast, exact: x.exact });
  });
  const parts = [...groups.values()].map((g) => {
    const timeStr = g.exact?.length
      ? g.exact.map(fmtMin).join("、")
      : `${fmtMin(g.first)}${g.last !== g.first ? `–${fmtMin(g.last)}` : ""}`;
    return `${serviceDaysLabel(g.days)} ${timeStr}${g.specialLast != null && g.specialLast > g.last ? `（特別班次至 ${fmtMin(g.specialLast)}）` : ""}`;
  });
  if (!perDay[6]) parts.push("公眾假期不設服務");
  return parts.join(" · ");
}

// Evaluate a Tram (or single-span) route's current operating status for the Last-Tram banner & card pills:
// Accounts for r.journeyMin after terminus lastMin so routes whose final tram is still serving
// intermediate stops are shown as "in_transit" (尾班行駛中) instead of misleadingly marked "ended".
// returns { state: "running" | "closing" | "in_transit" | "ended" | "not_started", firstMin, lastMin, finishMin, minsLeft }
export function tramRouteServiceStatus(r, nowParts = hktNow(), closingWindowMin = 45) {
  if (!r || !r.services?.length) {
    return { state: "running", firstMin: null, lastMin: null, finishMin: null, minsLeft: null };
  }
  const rideSpan = r.journeyMin != null && r.journeyMin > 0 ? r.journeyMin : 45;
  const mins = nowParts.minutes;
  // After-midnight tail (00:00–04:29) belongs to previous service day (e.g. 24:06 = 1446, 24:45 = 1485)
  if (mins < 270) {
    const yDay = HK_HOLIDAYS.has(nowParts.ymd) ? 6 : (nowParts.weekdayMon0 + 6) % 7;
    const ySvcs = r.services.filter((s) => s.days[yDay] === "1");
    const svcs = ySvcs.length ? ySvcs : r.services;
    const firstMin = Math.min(...svcs.map((s) => s.first));
    const lastMin = Math.max(...svcs.map((s) => s.specialLast ?? s.last));
    const finishMin = lastMin + rideSpan;
    const curMin = mins + 1440;
    if (curMin <= lastMin) {
      const minsLeft = lastMin - curMin;
      return { state: minsLeft <= closingWindowMin ? "closing" : "running", firstMin, lastMin, finishMin, minsLeft };
    }
    if (curMin <= finishMin) {
      return { state: "in_transit", firstMin, lastMin, finishMin, minsLeft: finishMin - curMin };
    }
    return { state: "ended", firstMin, lastMin, finishMin, minsLeft: 0 };
  }
  const todays = serviceOn(r, nowParts.serviceDay);
  const svcs = todays.length ? todays : r.services;
  const firstMin = Math.min(...svcs.map((s) => s.first));
  const lastMin = Math.max(...svcs.map((s) => s.specialLast ?? s.last));
  const finishMin = lastMin + rideSpan;
  if (mins < firstMin) return { state: "not_started", firstMin, lastMin, finishMin, minsLeft: null };
  if (mins > finishMin) return { state: "ended", firstMin, lastMin, finishMin, minsLeft: 0 };
  if (mins > lastMin) return { state: "in_transit", firstMin, lastMin, finishMin, minsLeft: finishMin - mins };
  const minsLeft = lastMin - mins;
  return { state: minsLeft <= closingWindowMin ? "closing" : "running", firstMin, lastMin, finishMin, minsLeft };
}

export function serviceLabel(r, nowParts = hktNow(), seq = null) {
  if (r.services.length === 0) return r.specialNoteTc || "暫無班次資料";
  const total = r.stopIdxs?.length || 1;
  const offsetMin = seq != null
    ? (total > 1 && r.journeyMin != null && seq > 1
        ? Math.round((r.journeyMin * (seq - 1)) / (total - 1))
        : Math.max(0, (seq - 1) * 2))
    : (r.journeyMin != null && r.journeyMin > 0 ? r.journeyMin : 30);
  const bufferMin = 25;
  const yDay = HK_HOLIDAYS.has(nowParts.ymd) ? 6 : (nowParts.weekdayMon0 + 6) % 7;
  const yInTransit = r.services.some(
    (s) => s.days[yDay] === "1" && (s.specialLast ?? s.last) + offsetMin + bufferMin >= nowParts.minutes + 1440,
  );
  if (yInTransit) return "暫無班次資料";

  const todays = serviceOn(r, nowParts.serviceDay);
  if (!todays.length) return "今日不設服務";
  const first = Math.min(...todays.map((s) => s.first));
  const last = Math.max(...todays.map((s) => s.specialLast ?? s.last));
  if (nowParts.minutes < first + offsetMin - 30) {
    if (nowParts.minutes < 270 && first - nowParts.minutes > 60) {
      return `尾班車已過（頭班 ${fmtMin(first)}）`;
    }
    return "稍後開出";
  }
  if (nowParts.minutes > last + offsetMin + bufferMin && last <= 1440) return "尾班車已過";
  return "暫無班次資料";
}

// Conservative check for whether a route is outside service hours at a given stop seq
// ("no_service" | "not_started" | "ended" | "active").
// Allows a 20-min pre-departure window before the first bus and a per-stop ride offset + 25-min
// traffic buffer after the last bus so riders boarding early or riding a delayed last bus are never blocked.
export function stopServiceStatus(r, seq, nowParts = hktNow()) {
  if (!r || !r.services?.length) return "active";
  const total = r.stopIdxs.length;
  const offsetMin = total > 1 && r.journeyMin != null && seq > 1
    ? Math.round((r.journeyMin * (seq - 1)) / (total - 1))
    : Math.max(0, (seq - 1) * 2);
  const bufferMin = 25;

  // Check if yesterday's after-midnight service could still be reaching this stop right now
  const yDay = HK_HOLIDAYS.has(nowParts.ymd) ? 6 : (nowParts.weekdayMon0 + 6) % 7;
  const yActive = r.services.some(
    (s) => s.days[yDay] === "1" && (s.specialLast ?? s.last) + offsetMin + bufferMin >= nowParts.minutes + 1440,
  );
  if (yActive) return "active";

  const todays = serviceOn(r, nowParts.serviceDay);
  if (!todays.length) return "no_service";

  // Route may have split peak windows (e.g. AM 07:30-08:30 and PM 17:30-18:30);
  // active if current time falls inside ANY of today's windows for this stop.
  const inAnyWindow = todays.some((s) => {
    const start = s.first - 20;
    const effLast = s.specialLast ?? s.last;
    if (effLast > 1440) return nowParts.minutes >= start;
    return nowParts.minutes >= start && nowParts.minutes <= effLast + offsetMin + bufferMin;
  });
  if (inAnyWindow) return "active";

  const latestEnd = Math.max(...todays.map((s) => s.specialLast ?? s.last));
  if (latestEnd <= 1440 && nowParts.minutes > latestEnd + offsetMin + bufferMin) return "ended";
  return "not_started";
}

export function isStopServiceEnded(r, seq, nowParts = hktNow()) {
  return stopServiceStatus(r, seq, nowParts) !== "active";
}

export function routeAlightStatus(r, nowParts = hktNow()) {
  if (!r || !r.services?.length || r.stopIdxs.length < 2) return { active: true, reason: "" };
  const statuses = [];
  for (let seq = 2; seq <= r.stopIdxs.length; seq++) {
    const st = stopServiceStatus(r, seq, nowParts);
    if (st === "active") return { active: true, reason: "" };
    statuses.push(st);
  }
  if (statuses.every((s) => s === "no_service")) return { active: false, reason: "今日不設服務" };
  if (statuses.every((s) => s === "ended")) return { active: false, reason: "今日尾班車已過" };
  return { active: false, reason: "現時非服務時間" };
}

export function firstLastDetail(r, seq, etaMs) {
  const none = { isFirst: false, isLast: false, firstDiffMs: Infinity, lastDiffMs: Infinity };
  if (!r.services.length || !Number.isFinite(etaMs)) return none;
  const total = r.stopIdxs.length;
  const offsetMin = total > 1 && r.journeyMin != null && seq > 1 ? Math.round((r.journeyMin * (seq - 1)) / (total - 1)) : 0;
  const tolMs = (seq <= 1 ? 6 : 7) * 60000;
  let isFirst = false, isLast = false, firstDiffMs = Infinity, lastDiffMs = Infinity;
  for (const dayOffset of [0, -1]) {
    const p = hktParts(etaMs + dayOffset * 86400000);
    const midnight = hktMidnight(p.ymd).getTime();
    let dayFirst = null, dayLast = null;
    for (const svc of serviceOn(r, p.serviceDay)) {
      if (svc.first < 240 && svc.last >= 1200 && svc.specialLast == null) continue;
      if (dayFirst == null || svc.first < dayFirst) dayFirst = svc.first;
      const effLast = svc.specialLast ?? svc.last;
      if (dayLast == null || effLast > dayLast) dayLast = effLast;
    }
    if (dayFirst != null) {
      const d = Math.abs(etaMs - (midnight + (dayFirst + offsetMin) * 60000));
      firstDiffMs = Math.min(firstDiffMs, d);
      if (d <= tolMs) isFirst = true;
    }
    if (dayLast != null) {
      const d = Math.abs(etaMs - (midnight + (dayLast + offsetMin) * 60000));
      lastDiffMs = Math.min(lastDiffMs, d);
      if (d <= tolMs) isLast = true;
    }
  }
  return { isFirst, isLast, firstDiffMs, lastDiffMs };
}

export function firstLastForEta(r, seq, etaMs) {
  const d = firstLastDetail(r, seq, etaMs);
  return { isFirst: d.isFirst, isLast: d.isLast };
}

export function annotateFirstLast(r, seq, etas) {
  const details = etas.map((e) => firstLastDetail(r, seq, Date.parse(e.eta)));
  const remarkLast = etas.findIndex((e) => /最後班次/.test(e.rmk || "") && !/已過/.test(e.rmk || ""));
  const remarkFirst = etas.findIndex((e) => /(頭班車|首班車)/.test(e.rmk || "") && !/已過/.test(e.rmk || ""));
  const closest = (key, diff) => {
    let best = -1;
    details.forEach((d, i) => {
      if (d[key] && (best < 0 || d[diff] < details[best][diff])) best = i;
    });
    return best;
  };
  const firstIdx = remarkFirst >= 0 ? remarkFirst : closest("isFirst", "firstDiffMs");
  const lastIdx = remarkLast >= 0 ? remarkLast : closest("isLast", "lastDiffMs");
  return etas.map((_, i) => ({ isFirst: i === firstIdx, isLast: i === lastIdx }));
}

export const firstLastBadges = (f) =>
  `${f?.isFirst ? `<span class="badge first">頭班車</span>` : ""}${f?.isLast ? `<span class="badge last">尾班車</span>` : ""}`;

export function lastBusMins(iso, isLast, nowMs = Date.now()) {
  if (!isLast) return null;
  const mins = Math.round((Date.parse(iso) - nowMs) / 60000);
  return Number.isFinite(mins) && mins <= 60 && mins >= -3 ? mins : null;
}

export function lastBusCountdownHtml(iso, isLast, verb, routeLabel) {
  const mins = lastBusMins(iso, isLast);
  if (mins == null) return "";
  const prefix = routeLabel ? `${esc(routeLabel)} ` : "";
  return `<span class="lastcount" role="alert">⏰ ${prefix}尾班車倒數：${mins <= 0 ? `即將${verb || "到站"}` : `仲有 ${mins} 分鐘`}（${clockOf(iso)} ${verb || "到站"}）· 錯過就冇車</span>`;
}

export function lastEtaHtml(etas, r, seq, verb) {
  const flags = r && seq ? annotateFirstLast(r, seq, etas || []) : [];
  const hit = (etas || []).find((e, i) => lastBusMins(e.eta, flags[i]?.isLast) != null);
  return hit ? lastBusCountdownHtml(hit.eta, true, verb) : "";
}
