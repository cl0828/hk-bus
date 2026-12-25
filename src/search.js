import { LIVE_SEARCH_DEBOUNCE_MS } from "./constants.js";
import { excludedNote, fareText, fareTypeLabel, getFareType } from "./fares.js";
import { bindFavStars, favBadgeHtml, favGroupIdxSet, favRouteKeySet, favStarHtml, isFavGroup, isFavRoute } from "./favourites.js";
import { serviceOn } from "./services.js";
import { openBoard, openRoute } from "./state.js";
import { displayStopIdxs, groupCode, groupRoutesText, store } from "./store.js";
import { cleanName, coChips, esc, flat, fmtMin, hktNow, specialLabel, withinOneEdit } from "./utils.js";

// ---- IME-safe live search widget ----
export function searchFieldHtml(id, placeholder, value, ariaLabel) {
  return `<div class="searchwrap"><input id="${id}" type="text" placeholder="${esc(placeholder)}" value="${esc(value || "")}" aria-label="${esc(ariaLabel)}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="search"><button type="button" class="clearbtn" id="${id}-clear" aria-label="清除搜尋" style="display:${value ? "" : "none"}">✕</button></div>`;
}

export function bindLiveSearch(input, onQuery, onEnter) {
  const clearBtn = document.getElementById(input.id + "-clear");
  let composing = false, timer = null;
  const syncClear = () => { if (clearBtn) clearBtn.style.display = input.value && !composing ? "" : "none"; };
  const commit = () => { clearTimeout(timer); timer = null; onQuery(input.value); };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(commit, LIVE_SEARCH_DEBOUNCE_MS); };
  input.addEventListener("compositionstart", () => { composing = true; clearTimeout(timer); syncClear(); });
  input.addEventListener("compositionend", () => { composing = false; syncClear(); schedule(); });
  input.addEventListener("input", (e) => {
    syncClear();
    if (composing || e.isComposing) { clearTimeout(timer); return; }
    schedule();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || composing || e.isComposing) return;
    e.preventDefault();
    commit();
    if (onEnter) onEnter(input.value);
  });
  if (clearBtn) {
    clearBtn.addEventListener("mousedown", (e) => e.preventDefault());
    clearBtn.addEventListener("click", () => {
      input.value = "";
      syncClear();
      commit();
      input.blur();
    });
  }
  syncClear();
  return {
    setValue(v) { input.value = v; syncClear(); commit(); },
  };
}

// ---- Shared Smart HK Bus Route Keypad (Home, Custom Planner, Alight Reminder) ----
export function validKeypadChars(prefixRaw, candidateRouteUps = null) {
  const prefix = String(prefixRaw || "").trim().toUpperCase();
  const digits = new Set();
  const letters = new Set();
  const list = candidateRouteUps || store.ROUTES;
  for (const item of list) {
    const code = typeof item === "string" ? item : item.routeUp;
    if (!code || !code.startsWith(prefix) || code.length <= prefix.length) continue;
    const ch = code[prefix.length];
    if (ch >= "0" && ch <= "9") digits.add(ch);
    else if (ch >= "A" && ch <= "Z") letters.add(ch);
  }
  return { digits, letters: [...letters].sort() };
}

export function keypadToggleBtnHtml(id, open, ariaLabel = "巴士路線鍵盤") {
  return `<button type="button" class="iconbtn${open ? " on" : ""}" id="${id}" aria-expanded="${Boolean(open)}" aria-label="${esc(ariaLabel)}"><span class="ic" aria-hidden="true">🔢</span><span class="lb" aria-hidden="true">鍵盤</span></button>`;
}

export function renderRouteKeypad(zone, { open, query, inputId, keypadId = "buskeypad", routeNos = null, onChange }) {
  if (!zone) return;
  if (!open) {
    zone.innerHTML = "";
    return;
  }
  const q = String(query || "").trim().toUpperCase();
  const { digits, letters } = validKeypadChars(q, routeNos);
  const shownLetters = letters.length
    ? letters
    : (q ? [] : ["A", "B", "E", "H", "K", "M", "N", "P", "R", "S", "W", "X"].filter((l) => letters.includes(l)));
  zone.innerHTML = `<div class="keypad" id="${keypadId}" role="group" aria-label="巴士路線專用鍵盤">
    <div class="keypad-nums">
      ${["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => `<button type="button" class="kp-btn" data-kp="${d}" ${digits.has(d) ? "" : "disabled"}>${d}</button>`).join("")}
      <button type="button" class="kp-btn fn" data-kp="CLR" ${q ? "" : "disabled"} aria-label="清除搜尋">清除</button>
      <button type="button" class="kp-btn" data-kp="0" ${digits.has("0") ? "" : "disabled"}>0</button>
      <button type="button" class="kp-btn fn" data-kp="BS" ${q ? "" : "disabled"} aria-label="刪除最後一字">⌫</button>
    </div>
    <div class="keypad-letters">
      ${shownLetters.length
        ? shownLetters.map((l) => `<button type="button" class="kp-btn letter" data-kp="${l}">${l}</button>`).join("")
        : `<span class="dim small" style="grid-column:1/-1;text-align:center;padding:8px 0">無後續英文字母</span>`}
    </div>
  </div>`;
  zone.querySelectorAll("[data-kp]").forEach((b) => {
    b.addEventListener("click", () => {
      const k = b.dataset.kp;
      const cur = String(query || "");
      let next = cur;
      if (k === "CLR") next = "";
      else if (k === "BS") next = cur.slice(0, -1);
      else next = (cur + k).toUpperCase();
      const inp = inputId ? document.getElementById(inputId) : null;
      if (inp) inp.value = next;
      const clr = inputId ? document.getElementById(`${inputId}-clear`) : null;
      if (clr) clr.style.display = next ? "" : "none";
      onChange(next);
    });
  });
}

// ---- Fast precomputed search over groups / places / routes ----
export function searchGroups(q) {
  const fq = flat(q);
  if (!fq) return { groups: [], total: 0, fuzzy: false };
  const scored = [];
  const tokenRe = /^[A-Z0-9]+$/.test(fq) && /\d/.test(fq)
    ? new RegExp(`(^|[^A-Z0-9])${fq}([^A-Z0-9]|$)`, "i")
    : null;
  const { GROUPS, STOPS } = store;

  for (const g of GROUPS) {
    const tc = g.flatTc, en = g.flatEn;
    let score = -1;
    if (g.members.some((m) => STOPS[m].stopId.toUpperCase() === fq)) {
      score = 0;
    } else if (tokenRe) {
      if (tokenRe.test(g.nameTc) || tokenRe.test(g.nameEn)) score = 2;
      else if (g.members.some((m) => tokenRe.test(STOPS[m].nameTc) || tokenRe.test(STOPS[m].nameEn))) score = 3;
    } else if (tc === fq || en === fq) {
      score = 0;
    } else if (tc.startsWith(fq) || en.startsWith(fq)) {
      score = 1;
    } else if (tc.includes(fq) || en.includes(fq)) {
      score = 2;
    } else if (g.members.some((m) => STOPS[m].flatTc.includes(fq) || STOPS[m].flatEn.includes(fq))) {
      score = 3;
    }
    if (score >= 0) scored.push([score, g]);
  }

  const favSet = favGroupIdxSet();
  if (!scored.length && fq.length >= 2) {
    const fqPrefix = fq.slice(0, -1);
    for (const g of GROUPS) {
      const tc = g.flatTc, en = g.flatEn;
      if (
        withinOneEdit(fq, tc)
        || (fq.length >= 3 && tc.includes(fqPrefix) && withinOneEdit(fq, tc.slice(0, fq.length)))
        || withinOneEdit(fq, en)
      ) {
        scored.push([4, g]);
      }
    }
    scored.sort((a, b) => Number(favSet.has(b[1].idx)) - Number(favSet.has(a[1].idx)) || a[1].nameTc.localeCompare(b[1].nameTc, "zh-Hant"));
    return { groups: scored.map((x) => x[1]), total: scored.length, fuzzy: scored.length > 0 };
  }

  const own = scored.filter((x) => x[0] <= 2);
  const use = own.length ? own : scored;
  use.sort((a, b) => Number(favSet.has(b[1].idx)) - Number(favSet.has(a[1].idx)) || a[0] - b[0] || a[1].nameTc.localeCompare(b[1].nameTc, "zh-Hant"));
  return { groups: use.map((x) => x[1]), total: use.length, fuzzy: false };
}

function placeMatchScore(fq, p) {
  let best = -1;
  for (const fa of p._flatNames) {
    let s = -1;
    if (fa === fq) s = 100 + fa.length;
    else if (fq.length >= 3 && fq.includes(fa)) s = 50 + fa.length;
    else if (fa.length >= 3 && fa.includes(fq) && fq.length >= 2) s = 10 + fq.length;
    if (s > best) best = s;
  }
  return best;
}

export function findPlaces(q) {
  const fq = flat(q);
  if (fq.length < 2) return { place: null, candidates: [] };
  const scored = store.PLACES
    .map((p) => ({ p, s: placeMatchScore(fq, p) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s);
  if (!scored.length) return { place: null, candidates: [] };
  const top = scored[0];
  const tied = scored.filter((x) => x.s >= top.s - 5 && x.p.id !== top.p.id);
  if (top.s < 50 && tied.length) return { place: null, candidates: [top.p, ...tied.map((x) => x.p)].slice(0, 6) };
  return { place: top.p, candidates: [] };
}

export function searchRoutes(q) {
  const qUp = q.toUpperCase().replace(/\s+/g, "");
  const fq = flat(q);
  const isAlnum = /^[A-Z0-9]+$/.test(qUp);
  const nameOk = /[\u4e00-\u9fff]/.test(q) ? q.length >= 2 : qUp.replace(/[^A-Z]/g, "").length >= 3;
  const isTramQuery = /^(電車|香港電車|叮叮|TRAM|TRAMS|DING|DINGDING)$/.test(qUp) || fq === "電車" || fq === "叮叮";

  const hits = store.ROUTES.filter((r) =>
    (isTramQuery && r.co === "TRAM")
    || r.routeUp === qUp
    || (isAlnum && r.routeUp.startsWith(qUp))
    || (nameOk && (r.origFlatTc.includes(fq) || r.destFlatTc.includes(fq) || r.origFlatEn.includes(fq) || r.destFlatEn.includes(fq))),
  );

  // Use cached O(1) favourite key set instead of reading localStorage inside sort!
  const favRouteKeys = favRouteKeySet();
  const hasFav = (r) => favRouteKeys.has(`${r.co}|${r.route}|${cleanName(r.destTc)}`);
  hits.sort(
    (a, b) =>
      Number(hasFav(b)) - Number(hasFav(a))
      || Number(b.routeUp === qUp) - Number(a.routeUp === qUp)
      || a.route.localeCompare(b.route, "en", { numeric: true })
      || a.co.localeCompare(b.co)
      || a.bound.localeCompare(b.bound)
      || a.serviceType - b.serviceType,
  );

  // Merge service variants of the same direction; longest variant opens on tap.
  // Skip merging for Hong Kong Tramways (TRAM), where each of the 12 directions is a distinct main line.
  const merged = [];
  const groups = [];
  for (const r of hits) {
    const g = r.co === "TRAM"
      ? null
      : groups.find(
          (x) => x.route.co === r.co && x.route.route === r.route && x.route.bound === r.bound
            && (x.dests.includes(r.destTc) || x.origs.includes(r.origTc)),
        );
    if (!g) {
      const entry = { route: r, counts: [displayStopIdxs(r).length], variants: 1, origs: [r.origTc], dests: [r.destTc] };
      groups.push(entry);
      merged.push(r);
      r.variantNoteTc = null;
    } else {
      g.variants++;
      const cnt = displayStopIdxs(r).length;
      if (!g.counts.includes(cnt)) g.counts.push(cnt);
      if (!g.origs.includes(r.origTc)) g.origs.push(r.origTc);
      if (!g.dests.includes(r.destTc)) g.dests.push(r.destTc);
      if (r.stopIdxs.length > g.route.stopIdxs.length) {
        const at = merged.indexOf(g.route);
        g.route = r;
        if (at >= 0) merged[at] = r;
        r.variantNoteTc = null;
      }
    }
  }
  for (const g of groups) {
    if (g.variants < 2) continue;
    const counts = [...g.counts].sort((a, b) => a - b);
    const extraOrigs = g.origs.filter((o) => o !== g.route.origTc);
    const extraDests = g.dests.filter((d) => d !== g.route.destTc);
    const bits = [];
    if (extraOrigs.length) bits.push(`特別班次${extraOrigs.join("／")}開`);
    if (extraDests.length) bits.push(`特別班次往${extraDests.join("／")}`);
    bits.push(`已合併 ${g.variants} 個班次版本${counts.length > 1 ? `（${counts.join("／")} 站，停站略有不同）` : ""}`);
    g.route.variantNoteTc = bits.join(" · ");
  }
  return merged;
}

export function groupCardHtml(g, extra) {
  const code = groupCode(g);
  const dirText = groupRoutesText(g);
  return `<div class="card"><div class="favrow">${favStarHtml({ id: `stop|${g.idx}`, kind: "stop", groupIdx: g.idx, nameTc: g.nameTc, nameEn: g.nameEn, dirTc: dirText || undefined })}<button class="tapblock" data-group="${g.idx}" aria-label="車站 ${esc(g.nameTc)}，查看即時班次">
    <span class="kindbadge">車站</span>${isFavGroup(g) ? favBadgeHtml() : ""}<span class="stopname">${esc(g.nameTc)}</span>${code ? (g.cos.includes("TRAM") ? `<span class="tramcode" title="電車站編號">${esc(code)}</span>` : ` <span class="dim small">(${esc(code)})</span>`) : ""}${coChips(g.cos)}
    <span class="enname" style="display:block">${esc(g.nameEn)}</span>
    ${extra || ""}
    <span class="dim small" style="display:block;margin-top:2px">${esc(dirText)}</span>
  </button></div></div>`;
}

export function bindGroupCards(root, backLabel, onFavChanged) {
  if (!root) return;
  root.querySelectorAll("[data-group]").forEach((b) =>
    b.addEventListener("click", () => openBoard(+b.dataset.group, backLabel || "返回搜尋", true)),
  );
  bindFavStars(root, onFavChanged);
}

export function routeCardHtml(r, opts = null) {
  const todays = serviceOn(r, hktNow().serviceDay);
  const svcSet = todays.length ? todays : r.services;
  const svc = svcSet.length
    ? `首班 ${fmtMin(Math.min(...svcSet.map((x) => x.first)))} · 尾班 ${fmtMin(Math.max(...svcSet.map((x) => x.specialLast ?? x.last)))}`
    : "";
  const ft = getFareType();
  const ex = excludedNote(r.route, r.co);
  const dimStyle = opts?.dimmed ? ' style="opacity:.56"' : "";
  const statusBadge = opts?.statusBadge || "";
  return `<div class="card"${dimStyle}><button class="tapblock" data-route="${r.idx}" aria-label="路線 ${esc(r.route)} 往 ${esc(r.destTc)}">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap"><div><span class="kindbadge">路線</span>${isFavRoute(r) ? favBadgeHtml() : ""}<span class="routeno">${esc(r.route)}</span>${r.co === "TRAM" ? `<span class="co co-TRAM">${r.bound === "E" ? "東行" : "西行"}</span>` : coChips(r.cos)}${r.circular ? `<span class="special" style="background:var(--border);color:var(--text)">循環線</span>` : ""}${specialLabel(r) ? `<span class="special">${specialLabel(r)}</span>` : ""}</div>${statusBadge}</div>
    <span class="stopname" style="display:block;text-decoration:none;margin-top:2px">${esc(r.origTc)} → ${esc(r.destTc)}</span>
    <span class="enname" style="display:block">${esc(r.origEn)} → ${esc(r.destEn)}</span>
    ${r.specialNoteTc ? `<span class="small bold warn-text" style="display:block">${esc(r.specialNoteTc)}</span>` : ""}
    <span class="fareline" style="display:block">${r.fare != null && r.fare > 0 ? `${r.src === "tram" ? "劃一" : "全程"}${ft !== "adult" ? `（${fareTypeLabel()}）` : ""} ${fareText(r.fare, r.route, r.co)}${r.fareHoliday != null && r.fareHoliday > 0 && r.fareHoliday !== r.fare ? `（星期日／公眾假期 ${fareText(r.fareHoliday, r.route, r.co)}）` : ""}${ex ? ` · <span class="warn-text bold">${ex}，長者半價</span>` : ""}` : r.fareHoliday != null && r.fareHoliday > 0 ? `星期日／公眾假期 ${fareText(r.fareHoliday, r.route, r.co)}` : "車費不詳"}${r.journeyMin != null ? ` · 全程約 ${r.journeyMin} 分鐘` : " · 全程時間不詳"}${svc ? ` · ${svc}` : ""}</span>
    ${r.variantNoteTc ? `<span class="dim small" style="display:block">${esc(r.variantNoteTc)}</span>` : ""}
  </button></div>`;
}

export function bindRouteCards(root, backLabel) {
  if (!root) return;
  root.querySelectorAll("[data-route]").forEach((b) =>
    b.addEventListener("click", () => openRoute(+b.dataset.route, b.dataset.seq ? +b.dataset.seq : null, backLabel)),
  );
}
