import { HK_DISTRICT_CENTROIDS, HKO_SIGNAL_TC, TRAFFIC_LABEL } from "./constants.js";
import { esc, fetchJson, fetchText, haversineM } from "./utils.js";

let weatherCache = null;
let weatherHtmlStr = "";
let trafficCache = null;

export const getWeatherCache = () => weatherCache;
export const getWeatherHtml = () => weatherHtmlStr;

const SEVERE_SIGNAL_CODES = new Set(["TC8NE", "TC8NW", "TC8SE", "TC8SW", "TC9", "TC10", "WRAINB"]);

export function isSevereHkoSignal(codes) {
  return Array.isArray(codes) && codes.some((c) => SEVERE_SIGNAL_CODES.has(c));
}

export function signalBannerHtml(w, { dismissible = false } = {}) {
  if (!w?.signalTc) return "";
  const severe = Boolean(w.severeSignal || isSevereHkoSignal(w.signalCodes));
  const msg = severe
    ? `🚨 <strong>天文台現正發出${esc(w.signalTc)}</strong> — 大部分日間巴士路線可能已暫停或即將暫停服務，請先查閱營辦商最新特別服務安排。`
    : `⚠️ <strong>天文台現正發出${esc(w.signalTc)}</strong> — 巴士服務可能受影響（改道、班次疏落或暫停），請預留額外時間，並留意營辦商公布。`;
  return `<div class="signalbar${severe ? " severe" : ""}" role="alert"><p style="margin:0;flex:1">${msg}</p>${dismissible ? `<button type="button" id="signaldismiss" aria-label="關閉天氣提示">✕</button>` : ""}</div>`;
}

async function fetchWeatherSignal() {
  try {
    const raw = await fetchJson("https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=tc", 10000);
    const items = [];
    let hotWarning = false;
    let coldWarning = false;
    let thunderstormWarning = false;
    for (const v of Object.values(raw || {})) {
      if (!v || v.actionCode === "CANCEL") continue;
      const code = v.code;
      if (code === "WHOT") hotWarning = true;
      else if (code === "WCOLD") coldWarning = true;
      else if (code === "WTS") thunderstormWarning = true;
      const name = HKO_SIGNAL_TC[code];
      if (name && !items.some((x) => x.name === name)) items.push({ code, name });
    }
    items.sort((a, b) => Number(!b.name.includes("暴雨")) - Number(!a.name.includes("暴雨")));
    const signalCodes = items.map((x) => x.code);
    return {
      signalTc: items.map((x) => x.name).join("、"),
      signalCodes,
      severeSignal: isSevereHkoSignal(signalCodes),
      hotWarning,
      coldWarning,
      thunderstormWarning,
    };
  } catch {
    return { signalTc: "", signalCodes: [], severeSignal: false, hotWarning: false, coldWarning: false, thunderstormWarning: false };
  }
}

export async function fetchWeather() {
  if (weatherCache && Date.now() - weatherCache.at < 5 * 60000) return weatherCache.data;
  const [raw, sig] = await Promise.all([
    fetchJson("https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=tc", 15000),
    fetchWeatherSignal(),
  ]);
  const rainData = raw.rainfall?.data || [];
  let maxRain = 0;
  const wet = [];
  for (const d of rainData) {
    const mx = d.max ?? 0;
    if (mx > maxRain) maxRain = mx;
    if (mx > 0) wet.push(d.place);
  }
  const warningTc = (raw.warningMessage || []).join(" ");
  const raining = maxRain >= 2 || wet.length >= 3 || warningTc.includes("暴雨") || sig.signalTc.includes("暴雨");
  const temp = (raw.temperature?.data || []).find((d) => d.place === "香港天文台") || (raw.temperature?.data || [])[0];
  const tempC = temp ? temp.value : null;
  const hotWarning = Boolean(sig.hotWarning || warningTc.includes("酷熱天氣警告"));
  const coldWarning = Boolean(sig.coldWarning || warningTc.includes("寒冷天氣警告"));
  const thunderstormWarning = Boolean(sig.thunderstormWarning || warningTc.includes("雷暴警告"));
  const hot = hotWarning || (tempC != null && tempC >= 33);
  const cold = coldWarning || (tempC != null && tempC <= 12);
  const data = {
    tempC,
    raining,
    hot,
    cold,
    hotWarning,
    coldWarning,
    thunderstormWarning,
    warningTc,
    signalTc: sig.signalTc,
    signalCodes: sig.signalCodes,
    severeSignal: sig.severeSignal,
    districts: rainData.map((d) => ({ place: d.place, rainMm: d.max ?? 0 })).filter((d) => d.place),
    rainSummaryTc: raining
      ? `過去一小時錄得雨量（最高 ${maxRain} 毫米）${wet.length ? `：${wet.slice(0, 4).join("、")}等地區` : ""}`
      : maxRain > 0
        ? `過去一小時局部地區錄得雨量（最高 ${maxRain} 毫米）${wet.length ? `：${wet.slice(0, 4).join("、")}` : ""}`
        : "過去一小時全港未錄得雨量",
  };
  weatherCache = { at: Date.now(), data };
  return data;
}

export function bindSignalDismiss() {
  document.getElementById("signaldismiss")?.addEventListener("click", () => {
    try { sessionStorage.setItem("hkbus-signal-dismissed", weatherCache?.data?.signalTc || ""); } catch { /* ignore */ }
    weatherHtmlStr = weatherHtmlStr.replace(/<div class="signalbar[^"]*"[\s\S]*?<\/div>/, "");
    const z = document.getElementById("weatherzone");
    if (z) z.innerHTML = weatherHtmlStr;
  });
}

export async function loadWeather() {
  try {
    const w = await fetchWeather();
    let dismissed = null;
    try { dismissed = sessionStorage.getItem("hkbus-signal-dismissed"); } catch { /* ignore */ }
    const signalHtml = w.signalTc && dismissed !== w.signalTc ? signalBannerHtml(w, { dismissible: true }) : "";
    weatherHtmlStr = signalHtml
      + `<div class="weather"><span class="accent bold">香港天文台</span> ${w.tempC != null ? `${w.tempC}°C` : ""} · ${esc(w.rainSummaryTc)}${w.warningTc ? `<div class="small" style="margin-top:4px">${esc(w.warningTc)}</div>` : ""}${w.raining || w.hot || w.cold ? `<div class="dim small" style="margin-top:4px">${w.raining ? "起點或目的地落雨" : w.hot ? "天氣酷熱" : "天氣寒冷"}時，行程規劃會優先建議直達、同站轉乘或步行較少嘅方案。</div>` : ""}</div>`;
  } catch {
    weatherHtmlStr = "";
  }
  // Update weather strip in place only so typing / IME composition is never interrupted.
  const zone = document.getElementById("weatherzone");
  if (zone) {
    zone.innerHTML = weatherHtmlStr;
    bindSignalDismiss();
  }
}

export function districtRainAt(lat, lng, weatherData = weatherCache?.data) {
  const districts = weatherData?.districts;
  if (!districts?.length || lat == null || lng == null) return null;
  let best = null;
  for (const [place, la, ln] of HK_DISTRICT_CENTROIDS) {
    const d = haversineM(lat, lng, la, ln);
    if (!best || d < best.d) best = { place, d };
  }
  const row =
    districts.find((x) => x.place === best.place)
    || districts.find((x) => x.place.replace(/區$/, "") === best.place.replace(/區$/, ""));
  if (!row) return null;
  return {
    district: best.place,
    rainMm: row.rainMm,
    icon: row.rainMm >= 2 ? "🌧️" : row.rainMm > 0 ? "🌦️" : "☁️",
    label:
      row.rainMm >= 2
        ? `有雨（過去一小時 ${row.rainMm} 毫米）`
        : row.rainMm > 0
          ? `微雨（過去一小時 ${row.rainMm} 毫米）`
          : "過去一小時未錄得雨量",
  };
}

export function rainAtPoints(points, weatherData = weatherCache?.data) {
  if (!weatherData) return { raining: false, districts: [], maxRainMm: 0 };
  if (!weatherData.districts?.length) {
    return { raining: Boolean(weatherData.raining), districts: [], maxRainMm: 0 };
  }
  const wet = [];
  let maxRainMm = 0;
  let resolved = 0;
  for (const p of points || []) {
    if (!p || p.lat == null || p.lng == null) continue;
    const r = districtRainAt(p.lat, p.lng, weatherData);
    if (!r) continue;
    resolved++;
    if (r.rainMm > maxRainMm) maxRainMm = r.rainMm;
    if (r.rainMm > 0 && !wet.includes(r.district)) wet.push(r.district);
  }
  if (!resolved) return { raining: Boolean(weatherData.raining), districts: [], maxRainMm: 0 };
  return { raining: wet.length > 0, districts: wet, maxRainMm };
}

export function walkWeatherAt(points, weatherData = weatherCache?.data) {
  if (!weatherData) {
    return {
      raining: false, rainDistricts: [], hot: false, cold: false, tempC: null,
      hotWarning: false, coldWarning: false, thunderstorm: false,
      adverseWalk: false, kind: null, shortCondTc: "", walkTagTc: "", walkEffectTc: "", safeNoteTc: "", bannerTc: "",
    };
  }
  const locRain = rainAtPoints(points, weatherData);
  const raining = locRain.raining;
  const rainDistricts = locRain.districts;
  const tempC = weatherData.tempC ?? null;
  const hotWarning = Boolean(weatherData.hotWarning);
  const coldWarning = Boolean(weatherData.coldWarning);
  const thunderstorm = Boolean(weatherData.thunderstormWarning);
  const hot = Boolean(weatherData.hot || hotWarning || (tempC != null && tempC >= 33));
  const cold = Boolean(weatherData.cold || coldWarning || (tempC != null && tempC <= 12));
  const adverseWalk = raining || hot || cold;
  const kind = raining ? "rain" : hot ? "hot" : cold ? "cold" : null;

  const tempBits = [];
  if (tempC != null) tempBits.push(`${tempC}°C`);
  if (hot && hotWarning) tempBits.push("酷熱天氣警告生效");
  if (cold && coldWarning) tempBits.push("寒冷天氣警告生效");
  const tempDetail = tempBits.length ? `（${tempBits.join("，")}）` : "";

  const rainPart = raining
    ? `起點／目的地現正落雨${rainDistricts.length ? `（${rainDistricts.join("、")}${thunderstorm ? " · 雷暴警告生效" : ""}）` : thunderstorm ? "（雷暴警告生效）" : ""}`
    : "";
  const thermalPart = hot ? `天氣酷熱${tempDetail}` : cold ? `天氣寒冷${tempDetail}` : "";

  let shortCondTc = "";
  let walkTagTc = "";
  let walkEffectTc = "";
  let safeNoteTc = "";
  let bannerTc = "";

  if (raining && (hot || cold)) {
    const extra = hot ? "酷熱" : "寒冷";
    shortCondTc = `現正落雨兼${extra}`;
    walkTagTc = "落雨需步行轉乘";
    walkEffectTc = hot ? "會淋雨兼較熱" : "會淋雨兼較凍";
    safeNoteTc = hot ? "落雨酷熱較穩陣" : "落雨寒冷較穩陣";
    bannerTc = `${rainPart}兼${thermalPart}：已優先列出直達或同站轉乘方案，步行較少嘅方案會排前啲（包括地點去車站嘅步行）；步行轉乘只會在無其他合理選擇時顯示，並會標明需戶外步行。`;
  } else if (raining) {
    shortCondTc = "而家落雨";
    walkTagTc = "落雨需步行轉乘";
    walkEffectTc = "會淋雨";
    safeNoteTc = "落雨穩陣";
    bannerTc = `${rainPart}：已優先列出直達或同站轉乘方案，步行較少嘅方案會排前啲（包括地點去車站嘅步行）；步行轉乘只會在無其他合理選擇時顯示，並會標明需步行淋雨。`;
  } else if (hot) {
    shortCondTc = `天氣酷熱${tempC != null ? `（${tempC}°C）` : ""}`;
    walkTagTc = "酷熱需步行轉乘";
    walkEffectTc = "較曬較熱";
    safeNoteTc = "免日曬酷熱";
    bannerTc = `🌡️ ${thermalPart}：已優先列出直達、同站轉乘及步行較少嘅方案，減少戶外日曬步行；較長步行轉乘只會在節省較多時間時顯示。`;
  } else if (cold) {
    shortCondTc = `天氣寒冷${tempC != null ? `（${tempC}°C）` : ""}`;
    walkTagTc = "寒冷需步行轉乘";
    walkEffectTc = "吹風較凍";
    safeNoteTc = "免吹風受凍";
    bannerTc = `🥶 ${thermalPart}：已優先列出直達、同站轉乘及步行較少嘅方案，減少戶外吹風步行；較長步行轉乘只會在節省較多時間時顯示。`;
  }

  return {
    raining, rainDistricts, hot, cold, tempC, hotWarning, coldWarning, thunderstorm,
    adverseWalk, kind, shortCondTc, walkTagTc, walkEffectTc, safeNoteTc, bannerTc,
  };
}

export function thermalBannerHtml(w) {
  if (!w) return "";
  const tempC = w.tempC ?? null;
  const hot = Boolean(w.hot || w.hotWarning || (tempC != null && tempC >= 33));
  const cold = Boolean(w.cold || w.coldWarning || (tempC != null && tempC <= 12));
  if (!hot && !cold) return "";
  if (hot) {
    const info = [tempC != null ? `${tempC}°C` : null, w.hotWarning ? "酷熱天氣警告生效" : null].filter(Boolean).join("，");
    return `<p class="peak small" role="status" style="margin:8px 0">🌡️ <strong>天氣酷熱${info ? `（${esc(info)}）` : ""}</strong> — 轉車候車請留意防暑及多飲水，建議盡量揀步行較短或有蓋轉車站。</p>`;
  }
  const info = [tempC != null ? `${tempC}°C` : null, w.coldWarning ? "寒冷天氣警告生效" : null].filter(Boolean).join("，");
  return `<p class="weather small" role="status" style="margin:8px 0">🥶 <strong>天氣寒冷${info ? `（${esc(info)}）` : ""}</strong> — 轉車候車風勢較凍，建議盡量揀轉車時間短、步行較少或有蓋轉車站。</p>`;
}

export async function fetchTrafficNews() {
  if (trafficCache && Date.now() - trafficCache.at < 60000) return trafficCache.items;
  const xml = await fetchText("https://www.td.gov.hk/en/special_news/trafficnews.xml", 15000);
  const tag = (block, t) => {
    const m = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(block);
    return (m?.[1] ?? "").replace(/<!\[CDATA\[|\]\]>/g, "").trim();
  };
  const items = [];
  for (const b of xml.split("<message>").slice(1)) {
    const headingTc = tag(b, "INCIDENT_HEADING_CN");
    const contentTc = tag(b, "CONTENT_CN");
    if (!headingTc && !contentTc) continue;
    const detailTc = tag(b, "INCIDENT_DETAIL_CN");
    const t = `${headingTc} ${detailTc} ${contentTc}`;
    items.push({
      headingTc,
      detailTc,
      contentTc,
      locationTc: tag(b, "LOCATION_CN"),
      landmarkTc: tag(b, "NEAR_LANDMARK_CN"),
      category: /颱風|暴雨|雷暴|天氣|風暴|水浸/.test(t)
        ? "weather"
        : /封閉|封路|改道|全線封/.test(t)
          ? "closure"
          : /意外|撞|翻側|故障|壞車/.test(t)
            ? "accident"
            : /車多|繁忙|擠塞|慢行|車龍/.test(t)
              ? "congestion"
              : "other",
    });
  }
  trafficCache = { at: Date.now(), items };
  return items;
}

export function trafficForStops(items, stopNamesTc) {
  return items.filter((item) =>
    [item.locationTc, item.landmarkTc]
      .filter((s) => s.length >= 2)
      .some((n) => stopNamesTc.some((name) => name.includes(n) || (n.length >= 4 && n.includes(name.slice(0, 4))))),
  );
}

export function trafficHtml(alerts) {
  if (!alerts.length) return "";
  return `<div class="traffic" role="alert">${alerts.map((a) => `<p style="margin:4px 0"><span class="badge last">${TRAFFIC_LABEL[a.category] || "交通消息"}</span> ${esc(a.headingTc)}：${esc(a.contentTc.slice(0, 160))}</p>`).join("")}<p class="dim small" style="margin:4px 0 0">即時班次時間已反映延誤，不會重複計算。</p></div>`;
}
