import { bindAlightButtons } from "../alight.js";
import { bbiBadgeHtml, journeyBbiOfPlanOption, netFareOfPlanOption } from "../bbi.js";
import { LEG_COLORS } from "../constants.js";
import { bindFareChips, excludedNote, fareChipRowHtml, fareText } from "../fares.js";
import { favBadgeHtml, isFavGroup } from "../favourites.js";
import { addLocListener, drawMap, getLocStatus, getUserLoc, startLocWatch } from "../map.js";
import { noticeHtml } from "../notices.js";
import {
  computePlan,
  defaultPlanTime,
  endpointNameTc,
  endpointPoint,
  gpsEndpoint,
  planCompareRisks,
  planOptionKey,
  rankPlanOptions,
  resolveExactEndpoint,
  transferBuffers,
  walkSummary,
} from "../planner.js";
import { roadGeometry } from "../routing.js";
import { bindLiveSearch, bindRouteCards, findPlaces, searchFieldHtml, searchGroups } from "../search.js";
import { firstLastBadges, lastBusCountdownHtml, lastBusMins, peakBanner, peakInputLabel, peakNowBanner } from "../services.js";
import { openBoard, openMtrStation, registerCleanup, state, triggerRender, navigate } from "../state.js";
import { groupCode, groupRoutesText, store } from "../store.js";
import { clockOf, coChips, esc, parseHktDateTimeLocal } from "../utils.js";
import { districtRainAt, fetchWeather, getWeatherCache, signalBannerHtml, trafficHtml } from "../weather.js";
import { footerHtml } from "./about.js";
import { renderCustomPlan } from "./custom-plan.js";

const detailMapHandles = new Map();

function disposeAllDetailMaps() {
  for (const h of detailMapHandles.values()) {
    try { h.dispose(); } catch { /* ignore */ }
  }
  detailMapHandles.clear();
}

function notifyLayout() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("hkbus:layout"));
}

function placeHasDistinctEn(p) {
  return Boolean(p?.nameEn && p.nameEn.trim().toLowerCase() !== String(p.nameTc || "").trim().toLowerCase());
}

function endpointPickerHtml(id, label, ep, text) {
  if (ep) {
    const labelText = ep.type === "mtr"
      ? `🚇 ${ep.nameTc || `${ep.code}站`}`
      : ep.type === "place"
        ? `📍 ${ep.place.nameTc}（所有車站）`
        : store.GROUPS[ep.idx].nameTc;
    const sub = ep.type === "mtr"
      ? `港鐵站（${ep.code}）· 自動比較港鐵、巴士及電車`
      : ep.type === "place"
        ? (placeHasDistinctEn(ep.place) ? `${ep.place.nameEn} · 系統會比較附近全部車站` : "系統會比較附近全部車站")
        : store.GROUPS[ep.idx].nameEn;
    return `<div style="margin:10px 0"><div class="dim small bold">${label}</div>
      <div class="card" style="display:flex;align-items:center;gap:10px">
        <div style="flex:1;min-width:0"><span class="bold">${esc(labelText)}</span>${ep.type === "group" ? coChips(store.GROUPS[ep.idx].cos) : ""}
        <span class="enname" style="display:block">${esc(sub)}</span></div>
        <button class="btn2" id="${id}-epclear" aria-label="清除${label}">清除</button>
      </div></div>`;
  }
  const gpsBtn = id === "from"
    ? `<button type="button" class="iconbtn" id="from-gps" aria-label="使用目前位置作為起點"><span class="ic" aria-hidden="true">📍</span><span class="lb" aria-hidden="true">目前位置</span></button>`
    : "";
  return `<div style="margin:10px 0"><label class="dim small bold" for="${id}">${label}</label>
    <div class="searchrow">${searchFieldHtml(id, "車站、港鐵站、電車站編號或地點（如 金鐘、時代廣場）", text || "", label)}${gpsBtn}</div>
    ${id === "from" ? `<div id="from-gps-msg"></div>` : ""}
    <div id="${id}-list" class="picklist"></div></div>`;
}

let cachedMtrMod = null;
function ensureMtrPickerMod() {
  if (cachedMtrMod) return Promise.resolve(cachedMtrMod);
  return import("../mtr.js").then(async (m) => { await m.loadMtr(); cachedMtrMod = m; return m; }).catch(() => null);
}

function renderPickerSuggestions(id, setEp, setText) {
  const input = document.getElementById(id);
  const list = document.getElementById(`${id}-list`);
  if (!input || !list) return;
  const q = input.value.trim();
  if (!q) { list.innerHTML = ""; return; }
  if (!cachedMtrMod) {
    ensureMtrPickerMod().then((m) => { if (m && document.getElementById(id)?.value.trim() === q) renderPickerSuggestions(id, setEp, setText); });
  }
  const mtrHits = cachedMtrMod ? cachedMtrMod.searchMtrStations(q, 4) : [];
  const { place, candidates } = findPlaces(q);
  const found = searchGroups(q);
  const groups = found.groups.slice(0, 10);
  if (!mtrHits.length && !place && !candidates.length && !groups.length) {
    list.innerHTML = `<p class="dim small">找不到「${esc(q)}」相關車站或地點，請試其他名稱。</p>`;
    return;
  }
  list.innerHTML =
    mtrHits.map((st) => `<button data-mtrpick="${esc(st.code)}" aria-label="選擇港鐵 ${esc(st.tc)}站"><span class="kindbadge">港鐵站</span><span class="bold">🚇 ${esc(st.tc)}站</span><span class="dim small" style="margin-left:4px">${esc(st.code)}</span><span class="enname" style="display:block">${esc(st.en)}</span></button>`).join("")
    + (place ? `<button data-place="${esc(place.id)}" aria-label="選擇地點 ${esc(place.nameTc)}（所有車站），由系統揀最適合車站"><span class="bold accent">📍 ${esc(place.nameTc)}（所有車站）</span><span class="dim small" style="display:block">${placeHasDistinctEn(place) ? `${esc(place.nameEn)} · ` : ""}比較附近 600 米內車站</span></button>` : "")
    + candidates.map((pl) => `<button data-place="${esc(pl.id)}" aria-label="選擇地點 ${esc(pl.nameTc)}（所有車站）"><span class="bold accent">📍 ${esc(pl.nameTc)}（所有車站）</span></button>`).join("")
    + (found.fuzzy && groups.length ? `<p class="dim small">相近名稱嘅車站：</p>` : "")
    + groups.map((g) => {
      const code = g.cos.includes("TRAM") ? groupCode(g) : null;
      return `<button data-group="${g.idx}" aria-label="選擇車站 ${esc(g.nameTc)}">${isFavGroup(g) ? favBadgeHtml() : ""}<span class="bold">${esc(g.nameTc)}</span>${code ? `<span class="tramcode">${esc(code)}</span>` : ""}${coChips(g.cos)}<span class="enname" style="display:block">${esc(g.nameEn)}</span><span class="dim small" style="display:block">${esc(groupRoutesText(g))}</span></button>`;
    }).join("");
  list.querySelectorAll("[data-mtrpick]").forEach((b) => {
    b.addEventListener("click", () => {
      const st = cachedMtrMod?.mtrStation(b.dataset.mtrpick);
      if (!st) return;
      const ep = { type: "mtr", code: st.code, nameTc: `${st.tc}站`, nameEn: st.en, lat: st.lat, lng: st.lng };
      setEp(ep);
      setText(endpointNameTc(ep));
      triggerRender();
      if (state.planFrom && state.planTo) runPlan();
    });
  });
  list.querySelectorAll("[data-group]").forEach((b) => {
    b.addEventListener("click", () => {
      const ep = { type: "group", idx: +b.dataset.group };
      setEp(ep);
      setText(endpointNameTc(ep));
      triggerRender();
      if (state.planFrom && state.planTo) runPlan();
    });
  });
  list.querySelectorAll("[data-place]").forEach((b) => {
    b.addEventListener("click", () => {
      const ep = { type: "place", place: store.PLACES.find((x) => x.id === b.dataset.place) };
      setEp(ep);
      setText(endpointNameTc(ep));
      triggerRender();
      if (state.planFrom && state.planTo) runPlan();
    });
  });
}

function bindEndpointPicker(id, ep, setEp, getText, setText) {
  if (ep) {
    document.getElementById(`${id}-epclear`)?.addEventListener("click", () => {
      setEp(null);
      setText("");
      state.planResult = null;
      state.planError = "";
      state.planRunSeq++;
      triggerRender();
    });
    return;
  }
  const input = document.getElementById(id);
  if (!input) return;
  bindLiveSearch(
    input,
    (value) => { setText(value); renderPickerSuggestions(id, setEp, setText); },
    (value) => {
      const r = resolveExactEndpoint(value);
      if (r && !r.ambiguous) {
        setEp(r);
        setText(endpointNameTc(r));
        triggerRender();
        if (state.planFrom && state.planTo) runPlan();
      }
    },
  );
  if (getText().trim()) renderPickerSuggestions(id, setEp, setText);
}

function planWeatherHtml() {
  const cards = [];
  const fp = endpointPoint(state.planFrom);
  if (fp) cards.push({ role: "起點", ...fp });
  const tp = endpointPoint(state.planTo);
  if (tp) cards.push({ role: "目的地", ...tp });
  const shown = state.planResult?.options?.length
    ? rankPlanOptions(state.planResult.options, state.planSort, state.planResult.adverseWalk ?? state.planResult.raining)
    : [];
  const selected = state.compareKeys
    .map((k) => { const index = shown.findIndex((o) => planOptionKey(o) === k); return index >= 0 ? { index, opt: shown[index] } : null; })
    .filter(Boolean);
  for (const { index, opt } of selected) {
    if (opt.walkOnly) continue;
    const bus = opt.legs.filter((l) => l.kind === "bus");
    if (bus.length <= 1) continue;
    bus.slice(0, -1).forEach((l, i) =>
      cards.push({ role: bus.length > 2 ? `方案 ${index + 1} 轉車 ${i + 1}` : `方案 ${index + 1} 轉車`, nameTc: l.alightTc, lat: l.alightLat, lng: l.alightLng }),
    );
  }
  if (!getWeatherCache()) {
    fetchWeather()
      .then(() => {
        const z = document.getElementById("planweather");
        if (z && state.tab === "plan") z.innerHTML = planWeatherHtml();
      })
      .catch(() => {});
  }
  const signalHtml = signalBannerHtml(getWeatherCache()?.data);
  if (!cards.length) return signalHtml;
  return `${signalHtml}<div aria-label="起點轉車目的地天氣" style="margin:14px 0"><p class="small bold" style="margin:0">🌦️ 沿途天氣（天文台地區雨量）</p>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px">
    ${cards.map((c) => {
      const r = districtRainAt(c.lat, c.lng);
      return `<div class="card" style="margin:0;padding:10px 12px"><p class="dim small bold" style="margin:0">${esc(c.role)}</p>
        <p class="bold" style="margin:2px 0;overflow-wrap:anywhere">${esc(c.nameTc)} ${r ? r.icon : ""}</p>
        <p class="dim small" style="margin:0">${c.note ? esc(c.note) : r ? `${esc(r.district)} · ${esc(r.label)}` : "天氣資料載入中／未能取得"}</p></div>`;
    }).join("")}
    </div>${!selected.length && state.planResult?.options?.length ? `<p class="dim small">剔下面方案嘅「比較」，呢度會顯示嗰個方案嘅轉車天氣；剔兩個會並排顯示兩個。</p>` : ""}<p class="dim small">雨量係天文台地區數據，唔係逐個車站；比較方案時會一併考慮步行距離、落雨及酷熱／寒冷天氣風險。</p></div>`;
}

function planRainWalkRisk(o) {
  const walkM = o.legs.filter((l) => l.kind === "walk").reduce((sum, l) => sum + (l.distM || 0), 0);
  const ww = state.planResult?.walkWeather;
  const adverse = state.planResult?.adverseWalk ?? state.planResult?.raining;
  const effect = ww?.walkEffectTc || "會淋雨";
  const safe = ww?.safeNoteTc || "落雨穩陣";
  if (o.walkOnly) return adverse ? `全程步行 ${walkM} 米，${effect}` : `全程步行 ${walkM} 米`;
  if (!walkM) return adverse ? `唔使步行轉乘，${safe}` : "唔使步行轉乘";
  return adverse ? `步行 ${walkM} 米，${effect}` : `步行 ${walkM} 米`;
}

function planCompareHtml(shown) {
  const [ia, ib] = state.compareKeys.map((k) => shown.findIndex((o) => planOptionKey(o) === k));
  const a = shown[ia], b = shown[ib];
  if (!state.compareOpen || !a || !b) return "";
  const labelA = `方案 ${ia + 1}`, labelB = `方案 ${ib + 1}`;
  const routesOf = (o) => o.legs
    .filter((l) => l.kind === "bus" || l.kind === "mtr")
    .map((l) => (l.kind === "mtr" ? `港鐵 ${l.lineTc}` : l.r.co === "TRAM" ? `電車（往${l.r.destTc}）` : l.r.route))
    .join(" → ") || "步行直達";
  const walkOf = (o) => o.legs.filter((l) => l.kind === "walk").reduce((sum, l) => sum + (l.distM || 0), 0);
  const fareA = netFareOfPlanOption(a), fareB = netFareOfPlanOption(b);
  const nearTie = Math.abs(a.totalMin - b.totalMin) <= 2;
  const arriveDiffMin = Math.abs(a.arrive.getTime() - b.arrive.getTime()) / 60000;
  const rows = [
    ["路線", routesOf(a), routesOf(b), null],
    ["出發 → 到達", `${clockOf(a.depart)} → ${clockOf(a.arrive)}`, `${clockOf(b.depart)} → ${clockOf(b.arrive)}`, arriveDiffMin <= 2 || a.arrive.getTime() === b.arrive.getTime() ? null : a.arrive < b.arrive ? 0 : 1],
    ["行程時間（出發→到達）", `約 ${a.durationMin} 分鐘`, `約 ${b.durationMin} 分鐘`, a.durationMin === b.durationMin ? null : a.durationMin < b.durationMin ? 0 : 1],
    ["總時間（連出發前等車）", `約 ${a.totalMin} 分鐘`, `約 ${b.totalMin} 分鐘`, nearTie || a.totalMin === b.totalMin ? null : a.totalMin < b.totalMin ? 0 : 1],
    ["車費", a.walkOnly ? "免費" : fareA != null ? `${a.legs.some((l) => l.fareKind === "cap") ? "≤" : ""}$${fareA.toFixed(1)}` : "車費不詳", b.walkOnly ? "免費" : fareB != null ? `${b.legs.some((l) => l.fareKind === "cap") ? "≤" : ""}$${fareB.toFixed(1)}` : "車費不詳", fareA == null || fareB == null || fareA === fareB ? null : fareA < fareB ? 0 : 1],
    ["轉乘", a.walkOnly ? "不用搭車" : a.transfers === 0 ? "直達" : `${a.transfers} 次`, b.walkOnly ? "不用搭車" : b.transfers === 0 ? "直達" : `${b.transfers} 次`, a.transfers === b.transfers ? null : a.transfers < b.transfers ? 0 : 1],
    ["步行距離", `約 ${walkOf(a)} 米`, `約 ${walkOf(b)} 米`, walkOf(a) === walkOf(b) ? null : walkOf(a) < walkOf(b) ? 0 : 1],
    ["出發前等車", `約 ${a.waitMin} 分鐘`, `約 ${b.waitMin} 分鐘`, a.waitMin === b.waitMin ? null : a.waitMin < b.waitMin ? 0 : 1],
    ["天氣／步行風險", planRainWalkRisk(a), planRainWalkRisk(b), walkOf(a) === walkOf(b) ? null : walkOf(a) < walkOf(b) ? 0 : 1],
  ];
  const ww = state.planResult?.walkWeather;
  const adverse = state.planResult?.adverseWalk ?? state.planResult?.raining;
  const risks = [...planCompareRisks(a, labelA, fareA, ww), ...planCompareRisks(b, labelB, fareB, ww)];
  const severe = (o) => transferBuffers(o).some((x) => x != null && x < 3) && o.legs.some((l) => l.kind === "bus" && l.isLast);
  const fareTextOf = (o, f) => (o.walkOnly ? "免費" : f != null ? `$${f.toFixed(1)}` : "車費不詳");
  let verdict;
  if (nearTie) {
    const head = `時間差唔多（只差約 ${Math.abs(a.totalMin - b.totalMin)} 分鐘，喺班次／步行估算誤差之內）。`;
    if (a.walkOnly !== b.walkOnly) {
      const walkLabel = a.walkOnly ? labelA : labelB;
      const busLabel = a.walkOnly ? labelB : labelA;
      const walkM = walkOf(a.walkOnly ? a : b);
      verdict = adverse
        ? `${head}${ww?.shortCondTc || "而家落雨"}，建議${busLabel} 搭車，唔使行 ${walkM} 米（${ww?.walkEffectTc || "會淋雨"}）。`
        : `${head}${walkLabel} 步行免費、唔使等車，時間又穩陣；建議${walkLabel}，唔想行先揀${busLabel}。`;
    } else if (a.transfers !== b.transfers) {
      const directLabel = a.transfers < b.transfers ? labelA : labelB;
      const otherLabel = a.transfers < b.transfers ? labelB : labelA;
      verdict = `${head}${directLabel} ${(a.transfers < b.transfers ? a : b).transfers === 0 ? "直達唔使轉車" : "轉乘較少"}，穩陣啲；建議${directLabel}，除非${otherLabel} 車費平好多。`;
    } else if (fareA != null && fareB != null && fareA !== fareB) {
      const cheapLabel = fareA < fareB ? labelA : labelB;
      verdict = `${head}${cheapLabel} 平啲（${fareTextOf(a, fareA)} 對 ${fareTextOf(b, fareB)}）；建議${cheapLabel}。`;
    } else {
      verdict = `${head}車費同轉乘都差唔多，揀步行少啲嗰個就得。`;
    }
  } else {
    const fastIsA = a.totalMin < b.totalMin;
    const fastLabel = fastIsA ? labelA : labelB;
    const slowLabel = fastIsA ? labelB : labelA;
    const fast = fastIsA ? a : b;
    const slow = fastIsA ? b : a;
    const saved = Math.abs(a.totalMin - b.totalMin);
    if (severe(fast) && !severe(slow)) {
      verdict = `${fastLabel} 快約 ${saved} 分鐘，但要趕轉乘尾班車，接唔到就冇車；${slowLabel} 穩陣啲，建議${slowLabel}，趕時間先搏${fastLabel}。`;
    } else {
      const fareNote = fareA != null && fareB != null && fareA !== fareB ? `車費 ${fareTextOf(a, fareA)} 對 ${fareTextOf(b, fareB)}。` : "";
      const transferNote = fast.transfers > slow.transfers ? `不過${fastLabel} 要轉乘，${slowLabel} ${slow.transfers === 0 ? "直達" : "轉乘較少"}，輕鬆啲。` : "";
      verdict = `${fastLabel} 快約 ${saved} 分鐘。${fareNote}${transferNote}趕時間揀${fastLabel}${transferNote ? `，輕鬆揀${slowLabel}` : ""}。`;
    }
  }
  const stale = state.planResult.evaluatedAt && Date.now() - state.planResult.evaluatedAt > 180000;
  return `<div class="card" id="plan-compare"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><h3 style="margin:0">路線比較</h3><button class="accent bold" id="compareclose" aria-label="關閉比較，返回方案列表">返回方案列表</button></div>
    <p class="dim small">每行較好嗰個標綠色 ✓；總時間相差唔過 2 分鐘當差唔多，唔標邊個贏。點欄位標題查看嗰個方案詳情。</p>
    <table class="compare" aria-label="兩個行程方案比較"><thead><tr><th style="width:26%;color:var(--dim)">比較</th>
    <th><button class="accent bold" data-compareopen="${ia}" aria-label="查看方案 ${ia + 1} 詳情" style="text-decoration:underline">方案 ${ia + 1}</button></th>
    <th><button class="accent bold" data-compareopen="${ib}" aria-label="查看方案 ${ib + 1} 詳情" style="text-decoration:underline">方案 ${ib + 1}</button></th></tr></thead>
    <tbody>${rows.map(([label, va, vb, win]) => `<tr><th style="color:var(--dim)">${esc(label)}</th><td class="${win === 0 ? "win" : ""}">${esc(va)}${win === 0 ? " ✓" : ""}</td><td class="${win === 1 ? "win" : ""}">${esc(vb)}${win === 1 ? " ✓" : ""}</td></tr>`).join("")}</tbody></table>
    <div style="margin-top:12px;border-top:1px solid var(--border);padding-top:10px" role="status" aria-label="比較總結">
      <p class="bold" style="margin:0">總結</p>
      <p class="small" style="margin:4px 0;line-height:1.65">${esc(verdict)}</p>
      <p class="small" style="margin:4px 0;line-height:1.65">${esc(adverse
        ? `${ww?.shortCondTc || "而家落雨"}：${labelA} 步行約 ${walkOf(a)} 米，${labelB} 步行約 ${walkOf(b)} 米 — 步行較少嗰個較穩陣${walkOf(a) !== walkOf(b) ? `，即係${walkOf(a) < walkOf(b) ? labelA : labelB}` : ""}。`
        : `步行風險：${labelA} 約 ${walkOf(a)} 米，${labelB} 約 ${walkOf(b)} 米；如果落雨、酷熱或寒冷，步行較少嗰個較穩陣。`)}</p>
      ${risks.length ? `<p class="small bold warn-text" style="margin:8px 0 2px">留意</p><ul class="small" style="margin:2px 0;padding-left:20px;line-height:1.65">${risks.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
      ${stale ? `<p class="small bold warn-text" role="alert">⚠️ 呢啲方案係 ${clockOf(new Date(state.planResult.evaluatedAt))} 搜尋嘅，即時班次可能已過時；出發前撳上面「↻ 重新搜尋」。</p>` : ""}
    </div></div>`;
}

function planCardHtml(opt, index, shown) {
  const transitLegs = opt.legs.filter((l) => l.kind === "bus" || l.kind === "mtr");
  const busLegs = opt.legs.filter((l) => l.kind === "bus");
  const walkLegs = opt.legs.filter((l) => l.kind === "walk" && l.walkKind === "transfer");
  const startWalk = opt.legs.find((l) => l.kind === "walk" && l.walkKind === "place-start");
  const endWalk = opt.legs.find((l) => l.kind === "walk" && l.walkKind === "place-end");
  const basisLabel = opt.walkOnly ? "步行" : opt.basis === "live" ? "即時班次" : opt.basis === "mixed" ? "即時＋時間表" : "時間表預估";
  const tags = [];
  if (state.planSort === "fastest" && opt.totalMin === Math.min(...shown.map((o) => o.totalMin))) tags.push(`<span class="tag accent">最快</span>`);
  if (state.planSort === "cheapest" && (netFareOfPlanOption(opt) ?? Infinity) === Math.min(...shown.map((o) => netFareOfPlanOption(o) ?? Infinity))) tags.push(`<span class="tag accent">最平</span>`);
  if (opt.walkOnly) tags.push(`<span class="tag">🚶 步行直達 · 不用搭車</span>`);
  else if (opt.transfers >= 2) tags.push(`<span class="tag">轉車兩次</span>`);

  const hasEndpointWalk = startWalk != null || endWalk != null;
  if (!opt.walkOnly && opt.transfers === 0) tags.push(`<span class="tag">直達 · 不用轉車</span>`);
  else if (!opt.walkOnly && walkLegs.length === 0) tags.push(`<span class="tag">${hasEndpointWalk ? "轉車同站" : "轉車不用行"}</span>`);
  else if (!opt.walkOnly && walkLegs.length) {
    const totalDist = walkLegs.reduce((s, l) => s + (l.distM || 0), 0);
    const totalMin = walkLegs.reduce((s, l) => s + (l.walkMin || 0), 0);
    const label = opt.transfers >= 2 ? (walkLegs.length >= 2 ? "兩次轉車都要行一段路" : "其中一次轉車要行一段路") : "轉車要行一段路";
    tags.push(`<span class="tag">${label}${totalDist ? ` · ${walkLegs.length > 1 ? "合共" : ""}約 ${totalDist} 米` : ""}${totalMin ? ` · ${totalMin} 分鐘` : ""}</span>`);
  }
  if (!opt.walkOnly && startWalk) tags.push(`<span class="tag">🚶 步行去上車站${startWalk.distM != null ? ` · 約 ${startWalk.distM} 米` : ""}${startWalk.walkMin != null ? ` · ${startWalk.walkMin} 分鐘` : ""}</span>`);
  if (!opt.walkOnly && endWalk) tags.push(`<span class="tag">🚶 步行去目的地${endWalk.distM != null ? ` · 約 ${endWalk.distM} 米` : ""}${endWalk.walkMin != null ? ` · ${endWalk.walkMin} 分鐘` : ""}</span>`);
  if (opt.mtrBusFreeNote) tags.push(`<span class="tag green">🏷️ ${esc(opt.mtrBusFreeNote)}</span>`);
  if (opt.mtrFareInfo?.promoLabel) tags.push(`<span class="tag green">${esc(opt.mtrFareInfo.promoLabel)}</span>`);
  if (busLegs[0]?.isFirst) tags.push(`<span class="tag green">頭班車</span>`);
  if (transitLegs.some((l) => l.isLast)) tags.push(`<span class="tag red">尾班車 · 錯過就冇車</span>`);
  if (opt.noticeWarnings.some((w) => w.kind === "suspended")) tags.push(`<span class="tag red">⚠️ 車站暫停使用</span>`);
  else if (opt.noticeWarnings.length) tags.push(`<span class="tag amber">⚠️ 服務提示／通告</span>`);
  if (opt.late) tags.push(`<span class="tag red">未能準時到達</span>`);
  if (opt.rainWalk) tags.push(`<span class="tag ${state.planResult?.walkWeather?.kind === "hot" ? "amber" : "green"}">${esc(state.planResult?.walkWeather?.walkTagTc || "落雨需步行轉乘")}</span>`);
  const buffers = transferBuffers(opt);
  const tightBuffer = buffers.find((b) => b != null && b < 3);
  if (tightBuffer != null) tags.push(`<span class="tag amber">⚠️ 轉車時間緊迫 · 緩衝約 ${tightBuffer} 分鐘</span>`);

  const firstLeg = transitLegs[0], lastLeg = transitLegs[transitLegs.length - 1];
  const transferLine = opt.transfers > 0
    ? transitLegs.slice(0, -1).map((l, i) => {
        const next = transitLegs[i + 1];
        const label = opt.transfers >= 2 ? `第${["一", "二"][i] || i + 1}次轉車` : "轉車";
        const buf = buffers[i];
        const bufText = buf != null ? `（緩衝約 ${buf} 分鐘${buf < 3 ? "，時間緊迫" : ""}）` : "";
        return (next && next.boardTc !== l.alightTc ? `${label}：${l.alightTc} → ${next.boardTc}` : `${label}：${l.alightTc}`) + bufText;
      }).join(" · ")
    : "";
  const lastLegs = transitLegs.filter((l) => l.isLast && l.dep && lastBusMins(l.dep.toISOString(), true) != null);
  const optKey = planOptionKey(opt);
  const checked = state.compareKeys.includes(optKey);
  const disabled = state.compareKeys.length >= 2 && !checked;
  const bbi = journeyBbiOfPlanOption(opt);
  const totalConverted = netFareOfPlanOption(opt);

  return `<div class="card" data-plan-card="${index}" id="plan-card-${index}">
    ${shown.length > 1 ? `<label class="cmpcheck"><input type="checkbox" data-compare="${index}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""} aria-label="比較呢個方案（${esc(transitLegs.map((l) => (l.kind === "mtr" ? l.lineTc : l.r.route)).join(" 轉 "))}，${clockOf(opt.depart)} 出發）">比較${disabled ? `<span class="dim small" style="font-weight:400">（已揀 2 個）</span>` : ""}</label>` : ""}
    <div aria-label="方案特點">${tags.join("")}</div>
    ${lastLegs.map((l) => lastBusCountdownHtml(l.dep.toISOString(), true, "開出")).join("")}
    <div class="planhead">
      <span class="times">${clockOf(opt.depart)} → ${clockOf(opt.arrive)}</span>
      <span class="fare ${!opt.walkOnly && totalConverted == null ? "unknown" : ""}">${opt.walkOnly ? "免費" : totalConverted != null ? `${opt.legs.some((l) => l.fareKind === "cap") ? "≤" : ""}$${totalConverted.toFixed(1)}` : "車費不詳"}</span>
    </div>
    ${bbiBadgeHtml(bbi)}
    <p class="small" style="margin:2px 0">出發至到達約 ${opt.durationMin} 分鐘${opt.waitMin > 0 ? `<span class="dim"> · 連出發前等車合共約 ${opt.totalMin} 分鐘（等車約 ${opt.waitMin} 分鐘）</span>` : ""}</p>
    <p class="small" style="margin:4px 0">
      ${transitLegs.map((l, i) => `${i > 0 ? `<span class="dim"> → </span>` : ""}${l.kind === "mtr"
        ? `<button type="button" data-planmtr="${esc(l.fromCode)}" style="min-height:0;padding:0;vertical-align:middle"><span class="mtr-pill" style="--mtr-c:${esc(l.color)}">🚇 ${esc(l.lineTc)}</span></button>`
        : `<button data-route="${l.routeIdx}" data-seq="${l.boardSeq}" style="min-height:0" aria-label="路線 ${esc(l.r.route)}，查看沿途車站"><span class="routeno" style="font-size:17px">${esc(l.r.route)}</span></button>${l.r.co === "TRAM" ? `<span class="co co-TRAM">${l.r.bound === "E" ? "東行" : "西行"}</span><span class="dim small" style="margin-left:4px">往${esc(l.r.destTc)}</span>` : coChips(l.r.cos)}`}`).join("")}
      <span class="dim" style="display:block;overflow-wrap:anywhere">${opt.walkOnly
        ? `🚶 由「${esc(opt.legs[0].boardTc)}」行去「${esc(opt.legs[0].alightTc)}」 · 約 ${opt.legs[0].distM} 米 · 約 ${opt.legs[0].walkMin} 分鐘`
        : `${esc(firstLeg.boardTc)} 上車 · ${esc(lastLeg.alightTc)} 落車`}</span>
      ${transferLine ? `<span class="dim" style="display:block;overflow-wrap:anywhere">${esc(transferLine)}</span>` : ""}
      ${startWalk ? `<span class="bold" style="display:block;overflow-wrap:anywhere">🚶 ${clockOf(opt.depart)} 開始步行：由「${esc(startWalk.boardTc)}」行去「${esc(startWalk.alightTc)}」上車 · 約 ${startWalk.distM} 米 · 約 ${startWalk.walkMin} 分鐘${startWalk.walkBasis !== "routed" ? "（估算）" : ""}</span>` : ""}
      ${endWalk ? `<span class="bold" style="display:block;overflow-wrap:anywhere">🚶 喺「${esc(endWalk.boardTc)}」落車，再行去「${esc(endWalk.alightTc)}」 · 約 ${endWalk.distM} 米 · 約 ${endWalk.walkMin} 分鐘${endWalk.walkBasis !== "routed" ? "（估算）" : ""}</span>` : ""}
    </p>
    ${opt.firstClass ? `<div class="mtr-firstclass small" style="margin:6px 0">🎫 東鐵頭等合計 <strong>$${opt.firstClass.totalFare.toFixed(1)}</strong> <span class="dim">（+${opt.firstClass.premium.toFixed(1)} · ${esc(opt.firstClass.ealFromTc)}→${esc(opt.firstClass.ealToTc)}）</span></div>` : ""}
    ${opt.nextDeps.length > 1 ? `<div class="deps">${opt.nextDeps.map((d, i) => {
      const gap = i > 0 ? Math.round((d.getTime() - opt.nextDeps[i - 1].getTime()) / 60000) : 0;
      return `<div>${i === 0 ? "班次 " : "&emsp;&emsp;"}${clockOf(d)}${i === 0 ? ` · ${basisLabel}` : ` <span class="gap">（+${gap} 分鐘）</span>`}${firstLastBadges(opt.nextDepFlags[i])}</div>`;
    }).join("")}</div>` : ""}
    ${opt.noticeWarnings.map((w) => `<p class="small bold ${w.kind === "suspended" ? "red-text" : "warn-text"}" role="alert">⚠️ ${esc(w.summaryTc || `${w.route} 有特別通告`)}</p>`).join("")}
    ${opt.trafficAlerts.length ? `<p class="small red-text" role="alert">沿途有交通消息（${esc(opt.trafficAlerts.map((a) => a.headingTc).join("、"))}），展開詳情查看。</p>` : ""}
    <button class="accent bold small" data-detail="${index}" aria-expanded="false">詳情（地圖、每程車費、轉乘、步行）</button>
    <div id="plandetail-${index}"></div>
  </div>`;
}

function planResultsHtml() {
  const adverse = state.planResult.adverseWalk ?? state.planResult.raining;
  const shown = rankPlanOptions(state.planResult.options, state.planSort, adverse);
  state.planResult._shown = shown;
  const ww = state.planResult.walkWeather;
  const weatherBannerCls = ww?.kind === "hot" ? "peak" : ww?.kind === "cold" ? "weather" : "rain";
  const weatherBannerText = ww?.bannerTc
    || (state.planResult.raining ? `起點／目的地現正落雨${state.planResult.rainDistricts?.length ? `（${state.planResult.rainDistricts.join("、")}）` : ""}：已優先列出直達或同站轉乘方案，步行較少嘅方案會排前啲（包括地點去車站嘅步行）；步行轉乘只會在無其他合理選擇時顯示，並會標明需步行淋雨。` : "");
  return `
    ${fareChipRowHtml()}
    ${state.planResult.peakHeading ? peakBanner(state.planResult.peakHeading, true) : ""}
    ${adverse && weatherBannerText ? `<p class="${weatherBannerCls}" role="status">${esc(weatherBannerText)}</p>` : ""}
    ${state.planResult.messageTc ? `<p class="card bold" role="status">${esc(state.planResult.messageTc)}</p>` : ""}
    ${!shown.length && !state.planResult.messageTc ? `<p class="dim">在所選時間找不到直達、轉車一次或轉車兩次的可行方案（可能已過尾班車，或當日沒有服務）。請試其他時間、車站或地點。</p>` : ""}
    ${shown.length && state.planResult.evaluatedAt && Date.now() - state.planResult.evaluatedAt > 180000
      ? `<div class="peak" role="alert" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center"><span style="flex:1;min-width:200px">⚠️ 呢啲方案係 ${clockOf(new Date(state.planResult.evaluatedAt))} 搜尋嘅，即時班次可能已過時；請重新搜尋先出發。</span><button type="button" class="btn" id="planrefresh" aria-label="重新搜尋行程（保留起點同目的地）">↻ 重新搜尋</button></div>`
      : shown.length ? `<div style="display:flex;justify-content:flex-end;margin:8px 0"><button type="button" class="btn2 accent" id="planrefresh" aria-label="重新搜尋行程（保留起點同目的地）">↻ 重新搜尋</button></div>` : ""}
    ${shown.length > 1 ? `<p class="dim small">剔兩個方案嘅「比較」，再撳下面「比較 (2/2)」並排睇。</p>` : ""}
    ${planCompareHtml(shown)}
    ${shown.map((o, i) => planCardHtml(o, i, shown)).join("")}
    ${state.compareKeys.length && !state.compareOpen ? `<div class="comparebar"><div class="inner"><button class="go" id="comparego" ${state.compareKeys.length < 2 ? "disabled" : ""} aria-label="比較已揀方案（${state.compareKeys.length}/2）">比較 (${state.compareKeys.length}/2)${state.compareKeys.length < 2 ? " · 揀多一個" : ""}</button><button class="dim bold" id="compareclear" aria-label="清除比較選擇">清除</button></div></div>` : ""}
    ${state.compareKeys.length && !state.compareOpen ? `<div style="height:96px" aria-hidden="true"></div>` : ""}
    ${state.planResult.noServiceCount > 0 ? `<p class="dim small">另有 ${state.planResult.noServiceCount} 個方案因當日無服務、已過尾班車或資料不足而未有列出。</p>` : ""}
    <p class="dim small">車費按上落車站分段收費計（冇分段資料嘅程數標明「上限估算」，合計以 ≤ 顯示，實際可能較平）。行車時間按運輸署資料估算，「即時班次」出發時間來自即時數據。</p>`;
}

// Partial update of #planresults + #planweather (preserves scroll position and endpoint inputs)
function updatePlanResultsArea() {
  disposeAllDetailMaps();
  const weatherZone = document.getElementById("planweather");
  if (weatherZone) weatherZone.innerHTML = planWeatherHtml();
  const zone = document.getElementById("planresults");
  if (!zone) return;
  zone.innerHTML = state.planResult ? planResultsHtml() : "";
  bindFareChips(() => updatePlanResultsArea());
  bindPlanCards();
  notifyLayout();
}

function bindPlanCards() {
  const zone = document.getElementById("planresults");
  if (!zone || !state.planResult?._shown) return;
  bindRouteCards(zone, "返回行程規劃");
  zone.querySelectorAll("[data-planmtr]").forEach((b) => {
    b.addEventListener("click", () => openMtrStation(b.dataset.planmtr, "返回行程規劃"));
  });
  zone.querySelectorAll("[data-compare]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const i = +cb.dataset.compare;
      const k = planOptionKey(state.planResult._shown[i]);
      state.compareOpen = false;
      state.compareKeys = state.compareKeys.includes(k)
        ? state.compareKeys.filter((x) => x !== k)
        : state.compareKeys.length >= 2
          ? state.compareKeys
          : [...state.compareKeys, k];
      updatePlanResultsArea();
    });
  });
  document.getElementById("planrefresh")?.addEventListener("click", () => { if (state.planFrom && state.planTo) runPlan(); });
  document.getElementById("comparego")?.addEventListener("click", () => {
    state.compareOpen = true;
    updatePlanResultsArea();
    document.getElementById("plan-compare")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  document.getElementById("compareclear")?.addEventListener("click", () => { state.compareKeys = []; updatePlanResultsArea(); });
  document.getElementById("compareclose")?.addEventListener("click", () => { state.compareOpen = false; updatePlanResultsArea(); });
  zone.querySelectorAll("[data-compareopen]").forEach((b) => {
    b.addEventListener("click", () => {
      const idx = +b.dataset.compareopen;
      state.compareOpen = false;
      updatePlanResultsArea();
      const detailBtn = document.querySelector(`[data-detail="${idx}"]`);
      if (detailBtn && detailBtn.getAttribute("aria-expanded") !== "true") detailBtn.click();
      document.getElementById(`plan-card-${idx}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  });
  zone.querySelectorAll("[data-detail]").forEach((b) => {
    b.addEventListener("click", async () => {
      const idx = +b.dataset.detail;
      const opt = state.planResult._shown[idx];
      const detail = document.getElementById(`plandetail-${idx}`);
      const open = detail.innerHTML !== "";
      b.setAttribute("aria-expanded", String(!open));
      b.textContent = open ? "詳情（地圖、每程車費、轉乘、步行）" : "收起詳情";
      if (open) {
        detailMapHandles.get(idx)?.dispose();
        detailMapHandles.delete(idx);
        detail.innerHTML = "";
        return;
      }
      detail.innerHTML = `<p class="dim small">載入地圖同詳情中…</p>`;
      const busLegs = opt.legs.filter((l) => l.kind === "bus");
      const mtrLegs = opt.legs.filter((l) => l.kind === "mtr");
      const lines = [], legend = [];
      for (let i = 0; i < busLegs.length; i++) {
        const leg = busLegs[i];
        const r = leg.r;
        const points = [];
        for (let s = leg.boardSeq; s <= leg.alightSeq; s++) {
          const st = store.STOPS[r.stopIdxs[s - 1]];
          points.push({ lat: st.lat, lng: st.lng });
        }
        const segments = await roadGeometry(points);
        for (const seg of segments) lines.push({ path: seg.path, color: LEG_COLORS[i % 3], dashed: seg.basis === "straight", weight: 5 });
        legend.push(`<span><span class="sw" style="background:${LEG_COLORS[i % 3]}"></span>${esc(r.route)}</span>`);
      }
      if (mtrLegs.length) {
        const mtrMod = await ensureMtrPickerMod();
        for (const ml of mtrLegs) {
          const pts = (ml.stops || []).map((c) => mtrMod?.mtrStation(c)).filter((s) => s?.lat && s?.lng).map((s) => [s.lat, s.lng]);
          if (pts.length >= 2) lines.push({ path: pts, color: ml.color || "#53B7E8", dashed: false, weight: 5 });
          legend.push(`<span><span class="sw" style="background:${esc(ml.color || "#53B7E8")}"></span>🚇 ${esc(ml.lineTc)}</span>`);
        }
      }
      if (!document.getElementById(`plandetail-${idx}`)) return;
      for (const leg of opt.legs.filter((l) => l.kind === "walk")) {
        const path = leg.walkPath
          ? leg.walkPath.map(([lng, lat]) => [lat, lng])
          : [[leg.boardLat, leg.boardLng], [leg.alightLat, leg.alightLng]];
        lines.push({ path, color: "#ffb000", dashed: true, weight: 4 });
      }
      const pins = [];
      let pinNo = 1;
      opt.legs.forEach((leg, i) => {
        if (i === 0) pins.push({ lat: leg.boardLat, lng: leg.boardLng, label: String(pinNo++), title: `上車：${leg.boardTc}`, big: true });
        const next = opt.legs[i + 1];
        if (next && !(next.boardTc === leg.alightTc && leg.kind === "bus" && next.kind === "bus")) {
          pins.push({ lat: leg.alightLat, lng: leg.alightLng, label: String(pinNo++), title: `${leg.kind === "walk" ? "步行到" : "落車／轉車"}：${leg.alightTc}` });
        }
      });
      const lastLeg = opt.legs[opt.legs.length - 1];
      pins.push({ lat: lastLeg.alightLat, lng: lastLeg.alightLng, label: String(pinNo), title: `落車：${lastLeg.alightTc}` });
      const detailBbi = journeyBbiOfPlanOption(opt);
      detail.innerHTML = `
        <h3 style="margin:10px 0 2px;font-size:16px">車站位置地圖 <span class="dim small" style="font-weight:400">彩色線 = 巴士行車路線（沿道路）· 黃色虛線 = 實際步行路線</span></h3>
        <div class="legend">${legend.join("")}${opt.legs.some((l) => l.kind === "walk") ? `<span><span class="sw" style="background:#ffb000"></span>步行</span>` : ""}</div>
        <div class="map" id="jmap-${idx}"></div>
        <div class="chips"><button class="btn2" id="jreset-${idx}">重設地圖</button></div>
        <div>${pins.map((p) => `<div class="small"><span class="seq">${esc(p.label)}</span> ${esc(p.title)}</div>`).join("")}</div>
        <div style="margin-top:10px">${opt.legs.map((leg) => leg.kind === "walk"
          ? `<div class="walkleg">${leg.walkKind === "walk-only" ? `步行直達（${walkSummary(leg)}）` : leg.walkKind === "place-start" ? `由地點步行去上車站（${walkSummary(leg)}）` : leg.walkKind === "place-end" ? `落車後步行去地點（${walkSummary(leg)}）` : `步行轉乘（${walkSummary(leg)}）`}：${leg.boardGroupIdx != null ? `<button class="stopname" style="font-size:15px;min-height:0" data-board="${leg.boardGroupIdx}">${esc(leg.boardTc)}</button>` : esc(leg.boardTc)} → ${leg.alightGroupIdx != null ? `<button class="stopname" style="font-size:15px;min-height:0" data-board="${leg.alightGroupIdx}">${esc(leg.alightTc)}</button>` : esc(leg.alightTc)} <a href="https://www.google.com/maps/dir/?api=1&origin=${leg.boardLat},${leg.boardLng}&destination=${leg.alightLat},${leg.alightLng}&travelmode=walking" target="_blank" rel="noopener noreferrer" class="bold" style="display:block;margin-top:4px;width:fit-content">步行導航 ↗</a></div>`
          : leg.kind === "mtr"
            ? `<div class="leg" style="border-left:4px solid ${esc(leg.color || "#53B7E8")};padding-left:10px">
                <button type="button" data-planmtr="${esc(leg.fromCode)}" style="min-height:0;padding:0"><span class="mtr-pill" style="--mtr-c:${esc(leg.color || "#53B7E8")}">🚇 ${esc(leg.lineTc)}</span></button>
                <span class="dim small">${clockOf(leg.dep)} 上車${leg.plat ? `（${esc(leg.plat)}號月台 · 往${esc(leg.dirDestTc)}）` : `（往${esc(leg.dirDestTc)}）`}</span>
                ${leg.isLast ? `<span class="badge last">尾班車</span>` : ""}
                <div>${esc(leg.boardTc)} → ${esc(leg.alightTc)} · ${clockOf(leg.arr)} 到達 · ${leg.stopsTravelled} 站（約 ${leg.rideMin} 分鐘） <button type="button" class="btn2 alight-mini" data-mtralight="${esc(leg.lineCode)}|${esc(leg.fromCode)}|${esc(leg.toCode)}" aria-label="設定港鐵 ${esc(leg.lineTc)} 喺${esc(leg.alightTc)}落車提醒">落車提醒</button></div>
              </div>`
            : `<div class="leg">
              <button data-route="${leg.routeIdx}" data-seq="${leg.boardSeq}" style="min-height:0" aria-label="路線 ${esc(leg.r.route)}，查看沿途車站"><span class="routeno">${esc(leg.r.route)}</span></button>${leg.r.co === "TRAM" ? `<span class="co co-TRAM">${leg.r.bound === "E" ? "東行" : "西行"}</span>` : coChips(leg.r.cos)}
              <span class="dim small">${clockOf(leg.dep)} 上車${leg.basis === "scheduled" ? "（時間表預估）" : ""}</span>
              ${leg.isFirst ? `<span class="badge first">頭班車</span>` : ""}${leg.isLast ? `<span class="badge last">尾班車</span>` : ""}
              ${leg.fare != null ? `<span style="float:right">${leg.mtrFreeTransfer ? "$0.0（免費轉乘）" : fareText(leg.fare, leg.r.route, leg.r.co)}${!leg.mtrFreeTransfer && excludedNote(leg.r.route, leg.r.co) ? ` <span class="small warn-text bold">${excludedNote(leg.r.route, leg.r.co)}</span>` : ""} <span class="dim small">${leg.fareKind === "sectional" ? (leg.fareTapOut ? "分段 · 需落車再拍卡" : "分段") : leg.fareKind === "sectional-estimate" ? "分段估算" : leg.fareKind === "cap" ? "上限估算" : "全程估算"}</span></span>` : ""}
              <div>${leg.boardGroupIdx != null ? `<button class="stopname" style="font-size:15px;min-height:0" data-board="${leg.boardGroupIdx}">${esc(leg.boardTc)}</button>` : esc(leg.boardTc)} → ${leg.alightGroupIdx != null ? `<button class="stopname" style="font-size:15px;min-height:0" data-board="${leg.alightGroupIdx}">${esc(leg.alightTc)}</button>` : esc(leg.alightTc)} · ${clockOf(leg.arr)} 落車 · ${leg.stopsTravelled} 站${leg.alightSeq ? ` <button type="button" class="btn2 alight-mini" data-alight="${leg.routeIdx}|${leg.alightSeq}" aria-label="設定 ${esc(leg.r.route)} 喺${esc(leg.alightTc)}落車提醒">落車提醒</button>` : ""}</div>
              ${leg.isLast ? `<div class="small bold red-text" role="alert">呢班係 ${esc(leg.r.route)} 今日嘅尾班車，錯過咗就冇車，請預早到站。${lastBusCountdownHtml(leg.dep.toISOString(), true, "開出")}</div>` : ""}
            </div>`).join("")}
        </div>
        ${!opt.fareComplete ? `<p class="dim small">部分車程未有車費資料，合計只包括已知車費。</p>` : ""}
        ${detailBbi && detailBbi.totalSaved > 0 ? bbiBadgeHtml(detailBbi) : opt.bbiNote ? `<p class="dim small">同公司轉乘可能享有巴士轉乘優惠（BBI），實際折扣以營辦商公佈為準。</p>` : ""}
        ${opt.noticeWarnings.map((w) => noticeHtml({ kind: w.kind, status: "active", affectedStopTc: w.stopTc, periodLabel: w.periodLabel, summaryTc: w.summaryTc, url: w.url }, true)).join("")}
        ${trafficHtml(opt.trafficAlerts)}`;
      const handle = drawMap(`jmap-${idx}`, pins, lines, { alwaysLoc: true });
      if (handle) detailMapHandles.set(idx, handle);
      document.getElementById(`jreset-${idx}`)?.addEventListener("click", () => handle?.refit());
      bindRouteCards(detail, "返回行程規劃");
      bindAlightButtons(detail);
      detail.querySelectorAll("[data-planmtr]").forEach((bb) => {
        bb.addEventListener("click", () => openMtrStation(bb.dataset.planmtr, "返回行程規劃"));
      });
      detail.querySelectorAll("[data-mtralight]").forEach((bb) => {
        bb.addEventListener("click", () => {
          const [lc, fc, tc] = bb.dataset.mtralight.split("|");
          state.alightMode = "mtr";
          state.alightMtrLine = lc;
          state.alightMtrFrom = fc;
          state.alightMtrTo = tc;
          navigate({ name: "home" }, "remind");
        });
      });
      detail.querySelectorAll("[data-board]").forEach((bb) =>
        bb.addEventListener("click", () => openBoard(+bb.dataset.board, "返回行程規劃", true)),
      );
    });
  });
}

export async function runPlan() {
  state.planError = "";
  const resolveSide = (ep, text, label) => {
    if (ep) return { ep };
    const q = (text || "").trim();
    if (!q) return { ep: null, label, missing: true };
    const r = resolveExactEndpoint(q);
    if (r && !r.ambiguous) return { ep: r, resolved: true };
    return { ep: null, label, text: q, ambiguous: !!(r && r.ambiguous) };
  };
  const rf = resolveSide(state.planFrom, state.planFromText, "起點站");
  const rt = resolveSide(state.planTo, state.planToText, "目的地站");
  if (rf.resolved) { state.planFrom = rf.ep; state.planFromText = endpointNameTc(rf.ep); }
  if (rt.resolved) { state.planTo = rt.ep; state.planToText = endpointNameTc(rt.ep); }
  if (!state.planFrom || !state.planTo) {
    const parts = [];
    for (const r of [rf, rt]) {
      if (r.ep) continue;
      if (r.text) {
        parts.push(
          r.ambiguous
            ? `「${r.text}」有多個車站／地點，請喺${r.label}下面嘅建議揀一個。`
            : `搵唔到「${r.text}」，請喺${r.label}下面嘅建議揀車站或地點，或改用其他名稱。`,
        );
      }
    }
    const missing = [rf, rt].filter((r) => !r.ep && r.missing).map((r) => r.label);
    state.planError = parts.length
      ? parts.join("") + (missing.length ? `請同時選擇${missing.join("和")}。` : "")
      : missing.length === 1
        ? `請先選擇${missing[0]}（車站或地點）。`
        : "請先選擇起點和目的地（車站或地點）。";
    triggerRender();
    return;
  }
  if (state.planMode !== "now") {
    const when = parseHktDateTimeLocal(state.planTimeVal);
    if (Number.isNaN(when.getTime())) {
      state.planError = "時間格式不正確，請重新選擇出發／到達時間。";
      triggerRender();
      return;
    }
    if (when.getTime() < Date.now() - 2 * 60000) {
      state.planError = state.planMode === "arrive"
        ? "到達時間已經過去，請選擇稍後的到達時間。"
        : "出發時間已經過去，請選擇稍後的出發時間，或改用「現在出發」。";
      triggerRender();
      return;
    }
  }
  const seq = ++state.planRunSeq;
  state.compareKeys = [];
  state.compareOpen = false;
  state.planPending = true;
  triggerRender();
  const started = Date.now();
  const tick = setInterval(() => {
    const z = document.getElementById("planpending");
    if (z) z.textContent = `正在比較直達、轉車一次同轉車兩次路線同即時班次…已用 ${Math.floor((Date.now() - started) / 1000)} 秒`;
  }, 500);
  try {
    const computed = await computePlan({
      planFrom: state.planFrom,
      planTo: state.planTo,
      planMode: state.planMode,
      planTimeVal: state.planTimeVal,
      planModes: state.planModes,
    });
    if (seq !== state.planRunSeq) return;
    const peakLabel = state.planMode === "now" ? null : peakInputLabel(state.planTimeVal);
    state.planResult = {
      ...computed,
      evaluatedAt: Date.now(),
      peakHeading: peakLabel ? `${state.planMode === "leave" ? "出發時間" : "到達時間"} ${peakLabel} 屬繁忙時段` : null,
    };
  } catch (err) {
    console.error(err);
    if (seq === state.planRunSeq) state.planError = "規劃失敗，請稍後再試。";
  } finally {
    clearInterval(tick);
    if (seq === state.planRunSeq) {
      state.planPending = false;
      if (state.tab === "plan" && state.view.name === "home") triggerRender();
    }
  }
}

function planSubModeToggleHtml() {
  return `<div class="seg seg2" role="group" aria-label="行程規劃模式">
    <button type="button" data-plansubmode="auto" class="${state.planSubMode === "auto" ? "on" : ""}" aria-pressed="${state.planSubMode === "auto"}">自動規劃</button>
    <button type="button" data-plansubmode="custom" class="${state.planSubMode === "custom" ? "on" : ""}" aria-pressed="${state.planSubMode === "custom"}">自訂轉車</button>
  </div>`;
}

function bindPlanSubModeToggle($app) {
  $app.querySelectorAll("[data-plansubmode]").forEach((b) => {
    b.addEventListener("click", () => {
      if (state.planSubMode === b.dataset.plansubmode) return;
      state.planSubMode = b.dataset.plansubmode;
      triggerRender({ scrollTop: true });
    });
  });
}

export function renderPlan($app) {
  disposeAllDetailMaps();
  registerCleanup(disposeAllDetailMaps);
  if (state.planSubMode === "custom") {
    renderCustomPlan($app, planSubModeToggleHtml());
    bindPlanSubModeToggle($app);
    notifyLayout();
    return;
  }
  if (!state.planTimeVal) state.planTimeVal = defaultPlanTime();
  const peakLabel = state.planMode === "now" ? null : peakInputLabel(state.planTimeVal);
  const peakHeading = peakLabel ? `${state.planMode === "leave" ? "出發時間" : "到達時間"} ${peakLabel} 屬繁忙時段` : null;

  $app.innerHTML = `
    ${peakNowBanner()}
    ${planSubModeToggleHtml()}
    <h2>由起點搵最佳巴士／港鐵／電車</h2>
    <p class="dim small">起點同目的地可以揀巴士／港鐵／電車站，或者揀「地點（所有車站）」— 系統會自動比較附近全部交通工具，亦可自選只搭特定交通工具。</p>
    ${endpointPickerHtml("from", "起點站", state.planFrom, state.planFromText)}
    <div style="text-align:center"><button class="btn2 accent" id="swap" aria-label="交換起點和目的地">⇅ 交換</button></div>
    ${endpointPickerHtml("to", "目的地站", state.planTo, state.planToText)}
    <div class="seg seg3" role="group" aria-label="出發時間方式">
      ${[["now", "現在出發"], ["leave", "出發時間"], ["arrive", "到達時間"]].map(([m, label]) =>
        `<button data-timemode="${m}" class="${state.planMode === m ? "on" : ""}" aria-pressed="${state.planMode === m}">${label}</button>`).join("")}
    </div>
    ${state.planMode !== "now" ? `<input type="datetime-local" id="plantime" value="${esc(state.planTimeVal)}" aria-label="${state.planMode === "leave" ? "出發時間" : "到達時間"}">` : ""}
    ${!state.planResult && peakHeading ? peakBanner(peakHeading, true) : ""}
    <div class="seg seg3" role="group" aria-label="排序方式">
      ${[["fastest", "最快"], ["cheapest", "最平"], ["transfers", "最少轉乘"]].map(([s, label]) =>
        `<button data-sort="${s}" class="${state.planSort === s ? "on" : ""}" aria-pressed="${state.planSort === s}">${label}</button>`).join("")}
    </div>
    <div class="modefilter" role="group" aria-label="交通工具篩選">
      ${[["bus", "🚌 巴士"], ["mtr", "🚇 港鐵"], ["tram", "🚋 電車"]].map(([k, label]) =>
        `<button type="button" data-planmode="${k}" class="${state.planModes[k] ? "on" : ""}" aria-pressed="${state.planModes[k]}">${label}</button>`).join("")}
    </div>
    <div id="planweather">${planWeatherHtml()}</div>
    ${(!state.planFrom || !state.planTo) && !state.planPending ? `<p class="dim small" role="status">${state.planFrom ? "揀埋目的地就會自動搜尋最佳巴士／港鐵／電車。" : state.planTo ? "揀埋起點就會自動搜尋最佳巴士／港鐵／電車。" : "揀好起點同目的地就會自動搜尋最佳巴士／港鐵／電車。"}</p>` : ""}
    ${state.planPending ? `<p class="dim small" style="text-align:center" role="status" id="planpending">正在比較直達、轉車一次同轉車兩次路線同即時班次…</p>` : ""}
    ${state.planError ? `<p class="err" role="alert">${esc(state.planError)}</p>` : ""}
    <div id="planresults">${state.planResult ? planResultsHtml() : ""}</div>
    ${footerHtml()}`;

  bindPlanSubModeToggle($app);
  bindEndpointPicker("from", state.planFrom, (ep) => { state.planFrom = ep; }, () => state.planFromText, (v) => { state.planFromText = v; });
  bindEndpointPicker("to", state.planTo, (ep) => { state.planTo = ep; }, () => state.planToText, (v) => { state.planToText = v; });
  let removeFromGpsLoc = null;
  registerCleanup(() => { if (removeFromGpsLoc) { removeFromGpsLoc(); removeFromGpsLoc = null; } });
  const applyGpsOrigin = () => {
    const msg = document.getElementById("from-gps-msg");
    const status = getLocStatus();
    const loc = getUserLoc();
    if (status === "denied") {
      if (msg) msg.innerHTML = `<p class="dim small" role="status" style="margin:4px 0">未有開啟定位，未能使用目前位置。請喺瀏覽器／電話設定允許定位後再試。</p>`;
      return true;
    }
    if (status === "unavailable") {
      if (msg) msg.innerHTML = `<p class="dim small" role="status" style="margin:4px 0">此裝置未能提供定位，請手動輸入起點車站或地點。</p>`;
      return true;
    }
    if (!loc || status !== "ok") {
      if (msg) msg.innerHTML = `<p class="dim small" role="status" style="margin:4px 0">正在取得你的位置…</p>`;
      return false;
    }
    const ep = gpsEndpoint(loc.lat, loc.lng);
    if (!ep) return true;
    state.planFrom = ep;
    state.planFromText = ep.place.nameTc;
    triggerRender();
    if (state.planFrom && state.planTo) runPlan();
    return true;
  };
  document.getElementById("from-gps")?.addEventListener("click", () => {
    startLocWatch();
    if (applyGpsOrigin()) return;
    if (removeFromGpsLoc) { removeFromGpsLoc(); removeFromGpsLoc = null; }
    removeFromGpsLoc = addLocListener(() => {
      if (state.tab !== "plan" || state.view.name !== "home" || state.planSubMode !== "auto" || state.planFrom) {
        if (removeFromGpsLoc) { removeFromGpsLoc(); removeFromGpsLoc = null; }
        return;
      }
      if (applyGpsOrigin() && removeFromGpsLoc) {
        removeFromGpsLoc();
        removeFromGpsLoc = null;
      }
    });
  });
  document.getElementById("swap").addEventListener("click", () => {
    [state.planFrom, state.planTo] = [state.planTo, state.planFrom];
    [state.planFromText, state.planToText] = [state.planToText, state.planFromText];
    if (!(state.planFrom && state.planTo)) { state.planResult = null; state.compareKeys = []; state.compareOpen = false; }
    triggerRender();
    if (state.planFrom && state.planTo) runPlan();
  });
  $app.querySelectorAll("[data-timemode]").forEach((b) => {
    b.addEventListener("click", () => {
      state.planMode = b.dataset.timemode;
      triggerRender();
      if (state.planFrom && state.planTo) runPlan();
    });
  });
  const timeInput = document.getElementById("plantime");
  if (timeInput) {
    timeInput.addEventListener("change", () => {
      state.planTimeVal = timeInput.value;
      if (state.planFrom && state.planTo) runPlan();
      else triggerRender();
    });
  }
  $app.querySelectorAll("[data-sort]").forEach((b) => {
    b.addEventListener("click", () => {
      state.planSort = b.dataset.sort;
      $app.querySelectorAll("[data-sort]").forEach((btn) => {
        const on = btn.dataset.sort === state.planSort;
        btn.classList.toggle("on", on);
        btn.setAttribute("aria-pressed", String(on));
      });
      if (state.planFrom && state.planTo && !state.planResult) runPlan();
      else updatePlanResultsArea();
    });
  });
  $app.querySelectorAll("[data-planmode]").forEach((b) => {
    b.addEventListener("click", () => {
      const k = b.dataset.planmode;
      const next = { ...state.planModes, [k]: !state.planModes[k] };
      // Enforce at least 1 transport mode active
      if (!next.bus && !next.mtr && !next.tram) return;
      state.planModes = next;
      b.classList.toggle("on", next[k]);
      b.setAttribute("aria-pressed", String(next[k]));
      if (state.planFrom && state.planTo) runPlan();
    });
  });

  bindFareChips(() => updatePlanResultsArea());
  bindPlanCards();
  notifyLayout();

  if (state.planResult?.evaluatedAt && state.planResult.options?.length) {
    const wait = state.planResult.evaluatedAt + 180000 - Date.now();
    if (wait > 0) {
      const staleTimer = setTimeout(() => {
        if (state.tab === "plan" && state.view.name === "home") updatePlanResultsArea();
      }, wait + 500);
      registerCleanup(() => clearTimeout(staleTimer));
    }
  }
}
