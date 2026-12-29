import {
  FARE_TYPE_KEY,
  FARE_TYPE_OPTIONS,
  HK_HOLIDAYS,
  PROJECTED_FARE_NOTE,
  RACECOURSE_ROUTES,
  RESIDENT_ROUTES,
} from "./constants.js";
import { registerDataResetHook } from "./state.js";
import { lsGet, lsSet } from "./storage.js";
import { effTotalStops, store } from "./store.js";
import { createLruMap, hktParts } from "./utils.js";

let fareType = "adult";
{
  const saved = lsGet(FARE_TYPE_KEY);
  if (saved === "child" || saved === "elderly") fareType = saved;
}

export const getFareType = () => fareType;
export function setFareType(next) {
  if (next === "adult" || next === "child" || next === "elderly") {
    fareType = next;
    lsSet(FARE_TYPE_KEY, fareType);
  }
}

export function twoDollarExcluded(route, co) {
  const r = String(route).toUpperCase();
  if (/^(A|NA)\d/.test(r)) return true;
  if (RACECOURSE_ROUTES.has(r) || r === "101R" || r === "102R") return true;
  if (r === "61R" || r === "88R") return true;
  if (r === "P960" || r === "P968") return true;
  if (/^H[1-9]$/.test(r) || r === "HK1") return true;
  if (/^(PB|PN)/.test(r)) return true;
  if (co === "NLB" && /S$/.test(r)) return true;
  return false;
}

export const halfFare = (adult) => Math.ceil((adult / 2) * 10) / 10;

export function convertFare(adult, route, co, type = fareType) {
  if (type === "adult") return adult;
  if (co === "TRAM") return type === "child" ? 1.6 : 1.5;
  if (type === "child") return RESIDENT_ROUTES.has(String(route).toUpperCase()) ? adult : halfFare(adult);
  if (twoDollarExcluded(route, co)) return halfFare(adult);
  if (adult < 2) return adult;
  if (adult <= 10) return 2;
  return Math.round(adult * 0.2 * 10) / 10;
}

export const fareText = (adult, route, co) => `$${convertFare(adult, route, co).toFixed(1)}`;
export const excludedNote = (route, co) => (fareType === "elderly" && twoDollarExcluded(route, co) ? "此路線不適用兩蚊兩折" : null);
export const fareTypeLabel = () => (FARE_TYPE_OPTIONS.find(([t]) => t === fareType) || FARE_TYPE_OPTIONS[0])[1];

export function convertedTotalOf(opt) {
  if (opt.walkOnly) return 0;
  if (opt.totalFare == null && !opt.mtrFaresByType) return null;
  const ft = getFareType();
  const mtrPart = opt.mtrFaresByType
    ? (opt.mtrFaresByType[ft] ?? opt.mtrFaresByType.adult ?? 0)
    : 0;
  const busLegs = (opt.legs || []).filter((l) => l.kind === "bus");
  if (!busLegs.length) return opt.mtrFaresByType ? Math.round(mtrPart * 10) / 10 : null;
  if (busLegs.every((l) => l.fare != null)) {
    const busPart = busLegs.reduce(
      (sum, l) => sum + (l.mtrFreeTransfer ? 0 : convertFare(l.fare, l.r.route, l.r.co)),
      0,
    );
    return Math.round((busPart + mtrPart) * 10) / 10;
  }
  if (opt.mtrFaresByType) return null;
  return convertFare(opt.totalFare, busLegs[0]?.r.route || "", busLegs[0]?.r.co || "");
}

export function fareStagesPrice(r, onSeq, offSeq) {
  const st = r.fareStages;
  if (!st || st.maxSeq !== r.stopIdxs.length || onSeq < 1 || offSeq <= onSeq) return null;
  const g = st.groups.find((x) => onSeq >= x.from && onSeq <= x.to);
  if (!g) return null;
  let price = null;
  for (const [fromOff, p] of g.off) {
    if (offSeq >= fromOff) price = p;
    else break;
  }
  return price != null && price > 0 ? price : null;
}

export function nlbFareForDate(r, weekdayFare, date) {
  const p = hktParts(date || Date.now());
  if (p.weekdayMon0 !== 6 && !HK_HOLIDAYS.has(p.ymd)) return { fare: weekdayFare, estimate: false };
  if (r.fare == null || r.fareHoliday == null || r.fare <= 0) return { fare: weekdayFare, estimate: false };
  return { fare: Math.round(weekdayFare * (r.fareHoliday / r.fare) * 10) / 10, estimate: true };
}

export function boardingFare(r, seq, date) {
  const total = r.stopIdxs.length;
  if (seq >= total || /落客站/.test(store.STOPS[r.stopIdxs[seq - 1]]?.nameTc || "")) return null;
  if (r.src === "tram") return r.fare != null && r.fare > 0 ? r.fare : null;
  if (r.src === "nlb") {
    const p = hktParts(date || Date.now());
    const isHoliday = p.weekdayMon0 === 6 || HK_HOLIDAYS.has(p.ymd);
    if (isHoliday && r.nlbFaresHoliday) {
      const fh = r.nlbFaresHoliday[seq - 1];
      if (fh != null && fh > 0) return fh;
    }
    const f = r.nlbFares ? r.nlbFares[seq - 1] : null;
    if (f != null && f > 0) return nlbFareForDate(r, f, date).fare;
    return r.fareHoliday != null && r.fareHoliday > 0 ? r.fareHoliday : null;
  }
  return fareStagesPrice(r, seq, total);
}

const legFareCache = createLruMap(25000);
export function clearFareCache() {
  legFareCache.clear();
}
registerDataResetHook(clearFareCache);

export function legFare(r, onSeq, offSeq, date) {
  if (!date) {
    const key = r.idx * 65536 + onSeq * 256 + offSeq;
    const hit = legFareCache.get(key);
    if (hit !== undefined) return hit;
    const v = legFareInner(r, onSeq, offSeq, null);
    legFareCache.set(key, v);
    return v;
  }
  return legFareInner(r, onSeq, offSeq, date);
}

function legFareInner(r, onSeq, offSeq, date) {
  if (r.src === "nlb") {
    const p = hktParts(date || Date.now());
    const isHoliday = p.weekdayMon0 === 6 || HK_HOLIDAYS.has(p.ymd);
    if (isHoliday && r.nlbFaresHoliday) {
      const fh = r.nlbFaresHoliday[onSeq - 1];
      if (fh != null && fh > 0) return { fare: fh, kind: "sectional", tapOut: false };
    }
    const f = r.nlbFares ? r.nlbFares[onSeq - 1] : null;
    if (f != null && f > 0) {
      const { fare, estimate } = nlbFareForDate(r, f, date);
      return { fare, kind: estimate ? "sectional-estimate" : "sectional", tapOut: false };
    }
    if (r.fareHoliday != null && r.fareHoliday > 0 && isHoliday) {
      return { fare: r.fareHoliday, kind: "full", tapOut: false };
    }
    return r.fare != null && r.fare > 0 ? { fare: r.fare, kind: "full", tapOut: false } : null;
  }
  const exact = fareStagesPrice(r, onSeq, offSeq);
  if (exact != null) {
    const toTerminus = fareStagesPrice(r, onSeq, r.stopIdxs.length);
    return { fare: exact, kind: "sectional", tapOut: toTerminus != null && exact < toTerminus };
  }
  const board = boardingFare(r, onSeq, date);
  const cap = board != null ? board : r.fare != null && r.fare > 0 ? r.fare : null;
  if (offSeq >= effTotalStops(r)) {
    return cap != null ? { fare: cap, kind: onSeq === 1 ? "full" : "sectional", tapOut: false } : null;
  }
  if (board != null) return { fare: board, kind: onSeq === 1 ? "full" : "sectional", tapOut: false };
  return cap != null ? { fare: cap, kind: "cap", tapOut: true } : null;
}

export const fareKindLabel = (f) =>
  f.kind === "sectional"
    ? (f.tapOut ? "分段 · 需落車再拍卡" : "分段")
    : f.kind === "sectional-estimate"
      ? "分段估算"
      : f.kind === "cap"
        ? "上限估算"
        : "全程估算";

export function frontFare(r) {
  if (r.src === "nlb") return null;
  const total = r.stopIdxs.length;
  const full = fareStagesPrice(r, 1, total);
  const early = fareStagesPrice(r, 1, 2);
  if (full == null || early == null || early >= full) return null;
  let until = 2;
  for (let off = 3; off < total; off++) {
    if (fareStagesPrice(r, 1, off) === early) until = off;
    else break;
  }
  return { fare: early, untilSeq: until, untilTc: store.STOPS[r.stopIdxs[until - 1]].nameTc };
}

export function sectionalSummary(r) {
  const changes = [];
  let prev = null;
  r.stopIdxs.forEach((si, i) => {
    const f = boardingFare(r, i + 1);
    if (f != null && prev != null && f !== prev) changes.push(`由${store.STOPS[si].nameTc}起 ${fareText(f, r.route, r.co)}`);
    if (f != null) prev = f;
  });
  return changes;
}

export function fareChipHtml() {
  const label = fareTypeLabel();
  return `<span class="farechipwrap"><button type="button" class="farechip" data-farechip aria-haspopup="true" aria-expanded="false" aria-label="車費類別：${label}，點按更改">${label} ▾</button><span class="faremenu" role="group" aria-label="車費類別" style="display:none">${FARE_TYPE_OPTIONS.map(([t, l]) => `<button type="button" data-faretype="${t}" class="${fareType === t ? "on" : ""}" aria-pressed="${fareType === t}">${l}</button>`).join("")}</span></span>`;
}

export function fareChipRowHtml() {
  return `<div class="farechiprow">${fareChipHtml()}<span class="dim small farenote">${PROJECTED_FARE_NOTE}</span></div>`;
}

export function bindFareChips(onChange) {
  document.querySelectorAll("[data-farechip]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const menu = chip.nextElementSibling;
      const open = menu.style.display !== "none";
      document.querySelectorAll(".faremenu").forEach((m) => { m.style.display = "none"; });
      document.querySelectorAll("[data-farechip]").forEach((c) => c.setAttribute("aria-expanded", "false"));
      if (!open) {
        menu.style.display = "flex";
        chip.setAttribute("aria-expanded", "true");
      }
    });
  });
  document.querySelectorAll("[data-faretype]").forEach((b) => {
    b.addEventListener("click", () => {
      setFareType(b.dataset.faretype);
      const label = fareTypeLabel();
      document.querySelectorAll(".faremenu").forEach((m) => { m.style.display = "none"; });
      document.querySelectorAll("[data-farechip]").forEach((c) => {
        c.textContent = `${label} ▾`;
        c.setAttribute("aria-expanded", "false");
        c.setAttribute("aria-label", `車費類別：${label}，點按更改`);
      });
      document.querySelectorAll("[data-faretype]").forEach((btn) => {
        const active = btn.dataset.faretype === fareType;
        btn.classList.toggle("on", active);
        btn.setAttribute("aria-pressed", String(active));
      });
      const y = window.scrollY;
      onChange();
      window.scrollTo(0, y);
    });
  });
}

if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    if (!e.target.closest || !e.target.closest(".farechipwrap")) {
      document.querySelectorAll(".faremenu").forEach((m) => { m.style.display = "none"; });
      document.querySelectorAll("[data-farechip]").forEach((c) => c.setAttribute("aria-expanded", "false"));
    }
  });
}
