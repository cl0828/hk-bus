// Pure TD Traffic Notices (交通通告) parser & route/stop matcher.
// Shared by BOTH the browser fallback (src/notices.js) and the GitHub Actions
// pre-fetcher (scripts/build-notices.mjs / scripts/build-data.mjs).
import { cleanName, fetchText, fold, hktMidnight, hktParts, mapLimit } from "./utils.js";

export const TD_NOTICE_LISTINGS = [
  "https://www.td.gov.hk/tc/traffic_notices/index_type_1.html",
  ...[4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23].map(
    (d) => `https://www.td.gov.hk/tc/traffic_notices/index_type_3-district_${d}.html`,
  ),
];

export const NOTICE_FUTURE_SHOW_MS = 21 * 24 * 3600 * 1000;

export function cleanNoticeText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&hellip;/gi, "…")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\uFEFF/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function squeezeNoticeText(s) {
  let out = s;
  for (let i = 0; i < 3; i++) {
    out = out.replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, "$1$2");
  }
  return out
    .replace(/\s*([，。；：、（）])\s*/g, "$1")
    .replace(/第\s+([A-Za-z0-9])/g, "第$1")
    .replace(/([A-Za-z0-9])\s+號/g, "$1號")
    .replace(/(\d)\s+年/g, "$1年")
    .replace(/年\s+(\d)/g, "年$1")
    .replace(/(\d)\s+月/g, "$1月")
    .replace(/月\s+(\d)/g, "月$1")
    .replace(/(\d)\s+日/g, "$1日")
    .replace(/(\d)\s+時/g, "$1時")
    .replace(/時\s+(\d)/g, "時$1")
    .replace(/(\d)\s+分/g, "$1分")
    .replace(/\s+/g, " ")
    .trim();
}

const NOTICE_CO_MAP = {
  九巴: "KMB",
  龍運巴士: "LWB",
  龍運: "LWB",
  城巴: "CTB",
  嶼巴: "NLB",
  過海隧道巴士: "XB",
  過海隧巴: "XB",
  隧巴: "XB",
  過海巴士: "XB",
  過海路線: "XB",
  港鐵巴士: "MTR",
};

export function parseNoticeRoutes(text) {
  const out = [];
  const coRe = /(九巴|龍運巴士|龍運|城巴|嶼巴|過海隧道巴士|過海隧巴|隧巴|過海巴士|過海路線|港鐵巴士|專線小巴|小巴)/g;
  const mentions = [];
  for (let m = coRe.exec(text); m; m = coRe.exec(text)) {
    mentions.push({ co: NOTICE_CO_MAP[m[1] ?? ""] ?? "GMB", start: m.index, end: m.index + (m[1] ?? "").length });
  }
  const tokenRe = /^\s*第?\s*([A-Za-z]{0,2}\d{1,3}[A-Za-z]?)/;
  for (let i = 0; i < mentions.length; i++) {
    const mention = mentions[i];
    if (!mention || mention.co === "GMB" || mention.co === "MTR") continue;
    const sliceEnd = mentions[i + 1]?.start ?? Math.min(text.length, mention.end + 220);
    let rest = text.slice(mention.end, sliceEnd);
    if (!/^\s*第/.test(rest)) continue;
    const group = [];
    for (let guard = 0; guard < 40; guard++) {
      const tm = tokenRe.exec(rest);
      if (!tm) break;
      const route = (tm[1] ?? "").toUpperCase();
      if (!/^[A-Z]{0,2}\d{1,3}[A-Z]?$/.test(route)) break;
      rest = rest.slice(tm[0].length);
      rest = rest.replace(/^\s*號線?/, "");
      const dm = /^\s*（往(.+?)方向）/.exec(rest);
      let directionTc = null;
      if (dm) {
        directionTc = (dm[1] ?? "").trim();
        rest = rest.slice(dm[0].length);
      }
      group.push({ co: mention.co, route, directionTc });
      const sep = /^\s*[、，及和]\s*/.exec(rest);
      if (!sep) break;
      const afterSep = rest.slice(sep[0].length);
      if (!/^(?:第\s*)?[A-Za-z]{0,2}\d/.test(afterSep)) break;
      rest = afterSep;
      if (!rest.startsWith("第")) rest = `第${rest}`;
    }
    const last = group[group.length - 1];
    if (last?.directionTc && group.every((g, idx) => idx === group.length - 1 || !g.directionTc)) {
      for (const g of group) g.directionTc = last.directionTc;
    }
    for (const g of group) {
      if (!out.some((o) => o.co === g.co && o.route === g.route)) out.push(g);
    }
  }
  return out;
}

function noticeHour(ampm, h) {
  if (ampm === "下午" || ampm === "晚上") return h < 12 ? h + 12 : h;
  if (ampm === "凌晨" || ampm === "上午") return h === 12 ? 0 : h;
  return h;
}

export function noticeMs(ymd, minutes) {
  return hktMidnight(ymd).getTime() + minutes * 60000;
}

function fmtNoticeMin(min) {
  const m = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

export function parseNoticeDateTime(text, inheritYmd) {
  const [iy = "2026", im = "1"] = inheritYmd.split("-");
  let m = /^(\d{4})年(\d{1,2})月(\d{1,2})日(?:（星期.）)?\s*(凌晨|上午|中午|下午|晚上)?\s*(\d{1,2})?時?正?(?:(\d{1,2})分正?)?/.exec(text);
  if (m) {
    const minutes = m[5] ? noticeHour(m[4], Number(m[5])) * 60 + Number(m[6] ?? 0) : null;
    return {
      ymd: `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`,
      minutes,
      raw: m[0],
      end: m[0].length,
    };
  }
  m = /^(\d{1,2})月(\d{1,2})日(?:（星期.）)?\s*(凌晨|上午|中午|下午|晚上)?\s*(\d{1,2})?時?正?(?:(\d{1,2})分正?)?/.exec(text);
  if (m) {
    const minutes = m[4] ? noticeHour(m[3], Number(m[4])) * 60 + Number(m[5] ?? 0) : null;
    return {
      ymd: `${iy}-${String(m[1]).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`,
      minutes,
      raw: m[0],
      end: m[0].length,
    };
  }
  m = /^翌日\s*(凌晨|上午|中午|下午|晚上)?\s*(\d{1,2})時正?(?:(\d{1,2})分正?)?/.exec(text);
  if (m) {
    const next = new Date(hktMidnight(inheritYmd).getTime() + 24 * 3600 * 1000);
    const ymd = hktParts(next).ymd;
    return { ymd, minutes: noticeHour(m[1], Number(m[2])) * 60 + Number(m[3] ?? 0), raw: m[0], end: m[0].length };
  }
  m = /^(\d{1,2})日(?:（星期.）)?\s*(凌晨|上午|中午|下午|晚上)?\s*(\d{1,2})?時?正?(?:(\d{1,2})分正?)?/.exec(text);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 31) {
    const minutes = m[3] ? noticeHour(m[2], Number(m[3])) * 60 + Number(m[4] ?? 0) : null;
    return {
      ymd: `${iy}-${String(im).padStart(2, "0")}-${String(m[1]).padStart(2, "0")}`,
      minutes,
      raw: m[0],
      end: m[0].length,
    };
  }
  return null;
}

export function parseNoticePeriod(text, listingYmd) {
  let daily = null;
  const dw = /每日\s*(凌晨|上午|中午|下午|晚上)?\s*(\d{1,2})時(?:(\d{1,2})分)?至\s*(翌日)?\s*(凌晨|上午|中午|下午|晚上)?\s*(\d{1,2})時(?:(\d{1,2})分)?/.exec(text);
  if (dw) {
    let weekdays = null;
    const wdNames = ["一", "二", "三", "四", "五", "六", "日"];
    const range = /逢?星期([一二三四五六日])至(?:星期)?([一二三四五六日])/.exec(text);
    if (range) {
      const a = wdNames.indexOf(range[1] ?? "");
      const b = wdNames.indexOf(range[2] ?? "");
      if (a >= 0 && b >= a) weekdays = Array.from({ length: b - a + 1 }, (_, i) => a + i);
    }
    daily = {
      fromMin: noticeHour(dw[1], Number(dw[2])) * 60 + Number(dw[3] ?? 0),
      toMin: noticeHour(dw[5], Number(dw[6])) * 60 + Number(dw[7] ?? 0),
      weekdays,
    };
  }
  const listA = /(\d{4})年(\d{1,2})月([\d、，及和\s]+)日/.exec(text);
  const listB = /(\d{4})年(\d{1,2})月(\d{1,2})日(?:（星期.）)?(?:及|、|和)(\d{1,2})日/.exec(text);
  if (!daily && (listA || listB)) {
    const w = /(凌晨|上午|中午|下午|晚上)\s*(\d{1,2})時(?:(\d{1,2})分)?至\s*(翌日)?\s*(凌晨|上午|中午|下午|晚上)?\s*(\d{1,2})時(?:(\d{1,2})分)?/.exec(text);
    if (w) {
      daily = {
        fromMin: noticeHour(w[1], Number(w[2])) * 60 + Number(w[3] ?? 0),
        toMin: noticeHour(w[5], Number(w[6])) * 60 + Number(w[7] ?? 0),
        weekdays: null,
      };
    }
  }
  if ((listA || listB) && daily) {
    const daysA = listA ? (listA[3] ?? "").split(/[、，及和\s]+/).filter(Boolean).map(Number) : [];
    const useB = listB != null && daysA.filter((d) => d >= 1 && d <= 31).length < 2;
    const year = (useB ? listB : (listA ?? listB))?.[1] ?? "2026";
    const month = String((useB ? listB : (listA ?? listB))?.[2] ?? "1").padStart(2, "0");
    const days = useB ? [Number(listB?.[3]), Number(listB?.[4])] : daysA;
    const validDays = days.filter((d) => d >= 1 && d <= 31);
    if (validDays.length >= 2) {
      const dateList = validDays.map((d) => `${year}-${month}-${String(d).padStart(2, "0")}`);
      const first = dateList[0] ?? listingYmd;
      const last = dateList[dateList.length - 1] ?? listingYmd;
      const overnight = daily.toMin <= daily.fromMin;
      return {
        fromMs: noticeMs(first, daily.fromMin),
        toMs: noticeMs(last, daily.toMin) + (overnight ? 24 * 3600 * 1000 : 0),
        label: `${year}年${Number(month)}月${validDays.join("、")}日，每日${fmtNoticeMin(daily.fromMin)}至${overnight ? "翌日" : ""}${fmtNoticeMin(daily.toMin)}`,
        daily,
        dateList,
      };
    }
  }
  const ranges = [];
  let openEnded = null;
  const startRe = /\d{4}年\d{1,2}月\d{1,2}日/g;
  for (let sm = startRe.exec(text); sm; sm = startRe.exec(text)) {
    const start = parseNoticeDateTime(text.slice(sm.index), listingYmd);
    if (!start) continue;
    const after = text.slice(sm.index + start.end, sm.index + start.end + 60);
    const endMatch = /^\s*(?:起)?\s*(?:至|到)\s*/.exec(after);
    if (endMatch) {
      const end = parseNoticeDateTime(after.slice(endMatch[0].length), start.ymd);
      if (end) {
        const toMs = noticeMs(end.ymd, end.minutes ?? 23 * 60 + 59);
        const fromMs = noticeMs(start.ymd, start.minutes ?? 0);
        if (toMs > fromMs) {
          ranges.push({ fromMs, toMs, label: `${start.raw.trim()}至${end.raw.trim()}` });
          continue;
        }
      }
    }
    if (!openEnded && /起/.test(after.slice(0, 8)) && !daily) {
      openEnded = {
        fromMs: noticeMs(start.ymd, start.minutes ?? 0),
        toMs: null,
        label: `由${start.raw.trim()}起`,
        daily: null,
        dateList: null,
      };
    }
  }
  if (ranges.length > 0) {
    const wdNames = ["一", "二", "三", "四", "五", "六", "日"];
    const weekdayLabel =
      daily?.weekdays && daily.weekdays.length > 0 && daily.weekdays.length < 7
        ? `星期${wdNames[daily.weekdays[0] ?? 0]}至${wdNames[daily.weekdays[daily.weekdays.length - 1] ?? 0]}`
        : "";
    return {
      fromMs: Math.min(...ranges.map((r) => r.fromMs)),
      toMs: Math.max(...ranges.map((r) => r.toMs)),
      label: `${ranges[0]?.label ?? ""}${ranges.length > 1 ? "等時段" : ""}${daily ? `，${weekdayLabel}每日${fmtNoticeMin(daily.fromMin)}至${daily.toMin <= daily.fromMin ? "翌日" : ""}${fmtNoticeMin(daily.toMin)}` : ""}`,
      daily,
      dateList: null,
    };
  }
  if (openEnded) return openEnded;
  const until = /直至\s*/.exec(text);
  if (until) {
    const end = parseNoticeDateTime(text.slice(until.index + until[0].length), listingYmd);
    if (end) {
      return {
        fromMs: noticeMs(listingYmd, 0),
        toMs: noticeMs(end.ymd, end.minutes ?? 23 * 60 + 59),
        label: `直至${end.raw.trim()}`,
        daily,
        dateList: null,
      };
    }
  }
  return null;
}

export function noticeStatusAt(period, atMs) {
  if (period.toMs != null && atMs > period.toMs) return "expired";
  if (atMs < period.fromMs) return "future";
  const parts = hktParts(atMs);
  if (period.dateList && period.daily) {
    const { fromMin, toMin } = period.daily;
    const overnight = toMin <= fromMin;
    const todayListed = period.dateList.includes(parts.ymd);
    if (todayListed && parts.minutes >= fromMin && (overnight || parts.minutes < toMin)) return "active";
    if (overnight && parts.minutes < toMin) {
      const yesterday = hktParts(atMs - 24 * 3600 * 1000).ymd;
      if (period.dateList.includes(yesterday)) return "active";
    }
    return "scheduled";
  }
  if (period.daily) {
    const { fromMin, toMin, weekdays } = period.daily;
    const overnight = toMin <= fromMin;
    const weekdayOk = (wd) => weekdays == null || weekdays.includes(wd);
    if (!overnight) {
      return weekdayOk(parts.weekdayMon0) && parts.minutes >= fromMin && parts.minutes < toMin ? "active" : "scheduled";
    }
    if (parts.minutes >= fromMin && weekdayOk(parts.weekdayMon0)) return "active";
    if (parts.minutes < toMin && weekdayOk((parts.weekdayMon0 + 6) % 7)) return "active";
    return "scheduled";
  }
  return "active";
}

function splitNoticeSegments(body) {
  const segments = [];
  for (const sentence of body.split("。")) {
    const parts = sentence.split(
      /(?=(?:\([IVX]+\)|\([ivx]+\)|[A-Z]\.|[a-z]\)|\d+\)|暫停使用巴士|臨時遷移巴士|遷移巴士站|巴士站遷移|巴士改道|公共運輸服務安排|公共運輸安排|運輸安排[:：]|巴士站位置))/,
    );
    for (const p of parts) {
      const t = p.trim();
      if (t.length >= 6) segments.push(t);
    }
  }
  return segments;
}

function noticeSegmentKind(segment) {
  const hasBusStop = /巴士站|巴士總站|上落客點|上落客處/.test(segment);
  if (/泊車位|停車位/.test(segment) && !hasBusStop) return null;
  if (/的士站/.test(segment) && !/巴士/.test(segment)) return null;
  if (/的士站[^，。；]{0,16}停用/.test(segment) && !/巴士站[^，。；]{0,16}(?:停用|暫停使用)/.test(segment)) return null;
  if (/暫停使用|臨時停用|停用|取消車站|不停靠|不停站/.test(segment) && (hasBusStop || /車站/.test(segment))) {
    if (/遷移|搬站/.test(segment) && !/暫停使用巴士|停用[^，。；]{0,12}巴士站|巴士站[^，。；]{0,12}停用/.test(segment)) {
      return "relocated";
    }
    return "suspended";
  }
  if (/遷移|搬站|搬遷/.test(segment) && (hasBusStop || /巴士/.test(segment))) return "relocated";
  if (/改道|改經/.test(segment) && parseNoticeRoutes(segment).length > 0) return "diversion";
  return null;
}

function noticeLocationText(segment) {
  const cut = segment.search(/遷移至|遷移往|請使用|可使用|改用|遷移後/);
  const head = cut > 0 ? segment.slice(0, cut) : segment;
  return head.replace(/（往.+?方向）/g, "");
}

function noticeLandmarkText(segment) {
  const loc = noticeLocationText(segment);
  const phrases = [];
  for (const re of [/近([^，。；、]{2,20})/g, /([^，。；、]{2,16})對面/g, /位於([^，。；、]{2,28}?)的(?:巴士站|巴士總站)/g]) {
    for (let m = re.exec(loc); m; m = re.exec(loc)) {
      if (m[1]) phrases.push(m[1]);
    }
  }
  return phrases.join(" ");
}

export function parseBusNotice(id, title, listingYmd, html) {
  let body = squeezeNoticeText(cleanNoticeText(html));
  const squeezedTitle = squeezeNoticeText(title);
  const titleAt = body.indexOf(squeezedTitle);
  if (titleAt >= 0) body = body.slice(titleAt + squeezedTitle.length);
  body = body.replace(/交通通告\s*$/, "").trim();
  if (body.length < 30) return null;
  const segments = splitNoticeSegments(body);
  const arrangements = [];
  const seen = new Set();
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i] ?? "";
    if (/張貼通告|張貼告示|交通標誌|駕駛人士請|請遵照現場|小心駕駛|互相忍讓/.test(segment) && !/遷移|停用|改道/.test(segment)) {
      continue;
    }
    const kind = noticeSegmentKind(segment);
    if (!kind) continue;
    if (segment.length < 25 && parseNoticeRoutes(segment).length === 0) continue;
    let routes = parseNoticeRoutes(segment);
    if (routes.length === 0 && segments[i + 1]) routes = parseNoticeRoutes(segments[i + 1] ?? "");
    if (routes.length === 0 && segments[i - 1]) routes = parseNoticeRoutes(segments[i - 1] ?? "");
    if (routes.length === 0) routes = parseNoticeRoutes(body);
    routes = routes.filter((r) => r.co !== "MTR");
    if (routes.length === 0) continue;
    const before = body.slice(0, body.indexOf(segment));
    const period =
      parseNoticePeriod(segment, listingYmd)
      ?? parseNoticePeriod(before, listingYmd)
      ?? parseNoticePeriod(body, listingYmd)
      ?? {
        fromMs: noticeMs(listingYmd, 0),
        toMs: null,
        label: `由${listingYmd.replace(/^(\d{4})-(\d{2})-(\d{2})$/, (_, y, mo, d) => `${y}年${Number(mo)}月${Number(d)}日`)}起`,
        daily: null,
        dateList: null,
      };
    const summaryTc = segment
      .replace(/^(?:\([IVX]+\)|\([ivx]+\)|[A-Z]\.|[a-z]\)|\d+\)|[ivx]+\))\s*/, "")
      .replace(/^.*?公眾人士請注意[，：]?/, "")
      .replace(/^(?:駕駛人士請注意|現公布)[，：]?/, "")
      .slice(0, 220);
    const key = `${kind}|${routes.map((r) => `${r.co}${r.route}`).join(",")}|${noticeLocationText(segment).slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    arrangements.push({
      kind,
      routes,
      locationText: noticeLocationText(segment),
      landmarkText: noticeLandmarkText(segment),
      summaryTc,
      period,
    });
    if (arrangements.length >= 6) break;
  }
  if (arrangements.length === 0) return null;
  return {
    id,
    title: squeezedTitle,
    url: `https://www.td.gov.hk/tc/traffic_notices/index_id_${id}.html`,
    arrangements,
  };
}

export async function loadBusNoticesFromTd(headers) {
  const now = Date.now();
  const listings = await mapLimit(TD_NOTICE_LISTINGS, 8, async (url) => {
    try { return await fetchText(url, 15000, headers); } catch { return ""; }
  });
  const candidates = new Map();
  const linkRe = /href="\/tc\/traffic_notices\/index_id_(\d+)\.html"[^>]*>([^<]+)<\/a>(?:&nbsp;|\s)*\((\d{2})\.(\d{2})\.(\d{4})\)/g;
  for (const html of listings) {
    linkRe.lastIndex = 0;
    for (let m = linkRe.exec(html); m; m = linkRe.exec(html)) {
      const id = m[1] ?? "";
      const title = squeezeNoticeText(cleanNoticeText(m[2] ?? ""));
      const ymd = `${m[5]}-${m[4]}-${m[3]}`;
      const startMs = noticeMs(ymd, 0);
      if (startMs < now - 200 * 24 * 3600 * 1000 || startMs > now + 75 * 24 * 3600 * 1000) continue;
      if (!/巴士站|巴士總站|遷移|搬站|停用|暫停使用|改道|運輸安排|交通及運輸/.test(title)) continue;
      if (/小巴站|的士站/.test(title) && !/巴士/.test(title)) continue;
      if (!candidates.has(id)) candidates.set(id, { title, ymd });
    }
  }
  const entries = [...candidates.entries()];
  const parsed = await mapLimit(entries, 16, async ([id, meta]) => {
    try {
      const html = await fetchText(`https://www.td.gov.hk/tc/traffic_notices/index_id_${id}.html`, 12000, headers);
      return parseBusNotice(id, meta.title, meta.ymd, html);
    } catch {
      return null;
    }
  });
  // Drop already-expired arrangements to keep notices.json compact
  return parsed
    .filter((n) => n !== null)
    .map((n) => ({ ...n, arrangements: n.arrangements.filter((a) => a.period.toMs == null || a.period.toMs >= now - 86400000) }))
    .filter((n) => n.arrangements.length > 0);
}

// Build O(1) lookup index: routeNo -> [{ notice, arrangement, ref }]
export function indexNoticesByRoute(notices) {
  const byRoute = new Map();
  for (const notice of notices || []) {
    for (const arrangement of notice.arrangements || []) {
      for (const ref of arrangement.routes || []) {
        let bucket = byRoute.get(ref.route);
        if (!bucket) { bucket = []; byRoute.set(ref.route, bucket); }
        bucket.push({ notice, arrangement, ref });
      }
    }
  }
  return byRoute;
}

function noticeCoCompatible(noticeCo, routeCo) {
  if (noticeCo === routeCo) return true;
  if (noticeCo === "XB") return routeCo === "KMB" || routeCo === "CTB";
  return (noticeCo === "KMB" || noticeCo === "LWB") && (routeCo === "KMB" || routeCo === "LWB");
}

function flatNoticeName(s) {
  return fold(cleanName(s)).replace(/[\s·,，、()（）\-–—/]/g, "");
}

export function noticeStopScore(stopNameTc, arrangement) {
  const f = flatNoticeName(stopNameTc);
  if (f.length < 2) return 0;
  const loc = flatNoticeName(arrangement.locationText);
  const landmark = flatNoticeName(arrangement.landmarkText);
  const variants = new Set([f]);
  variants.add(f.replace(/(巴士總站|總站)$/, ""));
  for (const token of cleanName(stopNameTc).split(/[,，、\-–—/()（）\s]+/)) {
    const t = flatNoticeName(token);
    if (t.length >= 2 && !/^(巴士總站|總站|巴士站|轉車站|公共運輸交匯處)$/.test(t)) variants.add(t);
  }
  const variantScores = [];
  for (const v of variants) {
    if (v.length < 2) continue;
    let score = 0;
    if (loc.includes(v)) score += v.length + (v === f ? 2 : 0);
    if (landmark.includes(v)) score += v.length * 2;
    if (score > 0) variantScores.push(score);
  }
  variantScores.sort((a, b) => b - a);
  let best = (variantScores[0] ?? 0) + (variantScores[1] ?? 0) / 2;
  if (best === 0) {
    for (const len of [3, 2]) {
      const prefix = f.slice(0, len);
      if (prefix.length === len && landmark.includes(prefix)) {
        best = Math.max(best, len * 3);
        break;
      }
    }
  }
  if (best === 0) {
    for (const v of variants) {
      if (v.length >= 3 && landmark.includes(v.slice(0, 2))) {
        best = 6;
        break;
      }
    }
  }
  return best;
}

export function matchNoticesForRoute(noticesOrIndex, route, stops, atMs) {
  const candidates =
    noticesOrIndex instanceof Map
      ? noticesOrIndex.get(String(route.route).toUpperCase()) || []
      : (noticesOrIndex || []).flatMap((notice) =>
          (notice.arrangements || [])
            .map((arrangement) => {
              const ref = arrangement.routes.find((r) => r.route === route.route && noticeCoCompatible(r.co, route.co));
              return ref ? { notice, arrangement, ref } : null;
            })
            .filter(Boolean),
        );
  if (!candidates.length) return [];

  const out = [];
  const seenArr = new Set();
  for (const { notice, arrangement, ref } of candidates) {
    if (!noticeCoCompatible(ref.co, route.co)) continue;
    if (seenArr.has(arrangement)) continue;
    seenArr.add(arrangement);
    if (ref.directionTc) {
      const dir = flatNoticeName(ref.directionTc);
      const dest = flatNoticeName(route.destTc);
      const orig = flatNoticeName(route.origTc);
      const destHit = dest.includes(dir) || dir.includes(dest);
      const origHit = orig.includes(dir) || dir.includes(orig);
      if (origHit && !destHit) continue;
    }
    const status = noticeStatusAt(arrangement.period, atMs);
    if (status === "expired") continue;
    if (status === "future" && arrangement.period.fromMs - atMs > NOTICE_FUTURE_SHOW_MS) continue;
    let stopSeqs = [];
    let affectedStopTc = null;
    if (arrangement.kind !== "diversion" && stops.length > 0) {
      const scored = stops
        .map((s) => ({ ...s, score: noticeStopScore(s.nameTc, arrangement) }))
        .filter((s) => s.score >= 4)
        .sort((a, b) => b.score - a.score);
      const top = scored[0];
      if (top) {
        const winners = scored.filter((s) => s.score >= top.score - 2);
        if (winners.length <= 4) {
          stopSeqs = winners.map((s) => s.seq);
          affectedStopTc = [...new Set(winners.map((s) => cleanName(s.nameTc)))].join("、");
        }
      }
    }
    out.push({
      id: notice.id,
      title: notice.title,
      url: notice.url,
      kind: arrangement.kind,
      status,
      summaryTc: arrangement.summaryTc,
      periodLabel: arrangement.period.label,
      affectedStopTc,
      stopSeqs,
    });
  }
  const rank = (n) =>
    (n.status === "active" ? 0 : n.status === "scheduled" ? 3 : 6)
    + (n.kind === "suspended" ? 0 : n.kind === "relocated" ? 1 : 2);
  out.sort((a, b) => rank(a) - rank(b));
  return out.slice(0, 6);
}

export function suspendedSeqs(notices) {
  const seqs = new Set();
  for (const n of notices) {
    if (n.kind === "suspended" && n.status === "active") {
      for (const s of n.stopSeqs) seqs.add(s);
    }
  }
  return seqs;
}
