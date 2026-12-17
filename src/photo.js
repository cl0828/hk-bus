import { getUserLoc, setUserLoc, startLocWatch } from "./map.js";
import { bindGroupCards, groupCardHtml } from "./search.js";
import { registerCleanup, state } from "./state.js";
import { ensurePhotoIndices, nearestGroups, store } from "./store.js";
import { esc, fold, haversineM } from "./utils.js";

// ---- Photo evidence extraction & candidate ranking (pure; unit-testable) ----
function photoRouteWeight(routeNo) {
  const count = store.routeGroupCount.get(routeNo) || 999;
  return Math.max(4, Math.min(22, 22 - 3 * Math.log2(Math.max(10, count) / 10)));
}

export function photoRouteNormalise(token) {
  return token.replace(/[OQD]/g, "0").replace(/[IL|]/g, "1").replace(/S/g, "5").replace(/B/g, "8").replace(/Z/g, "2");
}

export function extractPhotoEvidence(text) {
  ensurePhotoIndices();
  const upper = String(text || "").toUpperCase();
  const tokens = upper.match(/[A-Z0-9]+/g) || [];
  const routes = new Set();
  const poleCodes = new Set();
  const codeTokens = new Set();
  const addRoute = (candidate) => {
    if (!candidate || candidate.length < 2) return;
    if (store.KNOWN_ROUTE_NOS.has(candidate)) routes.add(candidate);
  };
  const consider = (token) => {
    if (!token || !/\d/.test(token)) return;
    if (token.length <= 5) {
      addRoute(token);
      addRoute(photoRouteNormalise(token));
    }
    for (const m of token.matchAll(/[A-Z]?\d{1,3}[A-Z]/g)) {
      addRoute(m[0]);
      addRoute(photoRouteNormalise(m[0]));
    }
    if (/^[A-Z]{2}\d{3}$/.test(token)) poleCodes.add(token);
    if (token.length >= 4) codeTokens.add(token);
  };
  tokens.forEach((token, i) => {
    const next = tokens[i + 1];
    const splitJoin =
      next && ((/^\d{1,3}$/.test(token) && /^[A-Z]$/.test(next)) || (/^[A-Z]$/.test(token) && /^\d{1,3}$/.test(next)))
        ? token + next
        : null;
    if (!splitJoin || !store.KNOWN_ROUTE_NOS.has(splitJoin)) consider(token);
    else if (token.length >= 4) codeTokens.add(token);
    if (next) {
      if (/^\d{1,3}$/.test(token) && /^[A-Z]$/.test(next)) consider(token + next);
      if (/^[A-Z]$/.test(token) && /^\d{1,3}$/.test(next)) consider(token + next);
      if (/^[A-Z]{2}$/.test(token) && /^\d{3}$/.test(next)) consider(token + next);
    }
  });
  const operator = /九巴|KMB/.test(upper)
    ? "KMB"
    : /城巴|CITYBUS|CTB/.test(upper)
      ? "CTB"
      : /龍運|LWB/.test(upper)
        ? "LWB"
        : /嶼巴|NLB/.test(upper)
          ? "NLB"
          : null;
  const cjk = fold(String(text || "")).replace(/[^\u4e00-\u9fff]/g, "");
  const enTokens = new Set(tokens);
  return { routes: [...routes], poleCodes: [...poleCodes], codeTokens, operator, cjk, upper, enTokens };
}

function photoNameScore(g, ev) {
  let score = 0;
  const nameTc = g.cjkName;
  if (nameTc.length >= 2 && ev.cjk.includes(nameTc)) score = Math.max(score, 60);
  else {
    const core = g.cjkCore;
    if (core.length >= 3 && ev.cjk.includes(core)) score = Math.max(score, 50);
    else if (nameTc.length >= 3 && ev.cjk.length >= 3) {
      let best = 0;
      for (let i = 0; i < nameTc.length; i++) {
        for (let j = i + 3; j <= nameTc.length; j++) {
          if (ev.cjk.includes(nameTc.slice(i, j))) best = Math.max(best, j - i);
          else break;
        }
      }
      if (best >= 3 && best >= Math.ceil(nameTc.length * 0.6)) score = Math.max(score, 25);
    }
  }
  if (g.upperEn.length >= 4 && ev.upper.includes(g.upperEn)) score = Math.max(score, 50);
  else if (g.enWords.length >= 2 && g.enWords.every((w) => ev.enTokens.has(w))) score = Math.max(score, 40);
  return score;
}

export function rankPhotoCandidates(text, loc) {
  ensurePhotoIndices();
  const ev = extractPhotoEvidence(text);
  const readRoutes = new Set(ev.routes);
  const scored = [];
  let droppedFar = 0;
  const { GROUPS, STOPS, groupRouteNos } = store;

  for (const g of GROUPS) {
    const codeMatch = g.members.some((m) => {
      const id = STOPS[m].stopId.toUpperCase();
      return id.length >= 4 && ev.codeTokens.has(id);
    });
    const nameScore = photoNameScore(g, ev);
    const routesHere = groupRouteNos[g.idx];
    const matchedRoutes = ev.routes.filter((n) => routesHere.has(n));
    let distM = null;
    if (loc) {
      distM = Math.round(Math.min(...g.members.map((m) => haversineM(loc.lat, loc.lng, STOPS[m].lat, STOPS[m].lng))));
    }
    const nearby = distM != null && distM <= 500;
    const eligible =
      codeMatch
      || nameScore >= 40
      || matchedRoutes.length >= 2
      || (matchedRoutes.length === 1 && (nameScore >= 25 || nearby))
      || (nameScore >= 25 && distM != null && distM <= 1000);
    if (!eligible) continue;
    let score = nameScore;
    if (codeMatch) score += 100;
    score += Math.min(60, matchedRoutes.reduce((sum, n) => sum + photoRouteWeight(n), 0));
    if (matchedRoutes.length >= 2 && matchedRoutes.length === readRoutes.size) score += 15;
    if (readRoutes.size >= 2 && matchedRoutes.length === 0) score -= 20;
    else if (readRoutes.size === 1 && matchedRoutes.length === 0) score -= 8;
    if (ev.operator) score += g.cos.includes(ev.operator) ? 8 : -15;
    if (score < 30 && !codeMatch) continue;
    const strongPhoto =
      codeMatch
      || (nameScore >= 50 && matchedRoutes.length >= 1)
      || (matchedRoutes.length >= 3 && matchedRoutes.length === readRoutes.size);
    if (loc && distM != null && !strongPhoto) {
      const farLimit = Math.max(3000, Math.min(10000, (loc.accuracy || 0) * 4));
      if (distM > farLimit) { droppedFar++; continue; }
      if (distM > 1000 && nameScore < 40 && matchedRoutes.length < 2) { droppedFar++; continue; }
    }
    const bonus = distM != null
      ? 16 * Math.exp(-distM / 300) * (loc.accuracy > 100 ? Math.max(0.35, 100 / loc.accuracy) : 1)
      : 0;
    const reasons = [];
    if (codeMatch) reasons.push("編號吻合");
    if (nameScore >= 40) reasons.push("站名吻合");
    else if (nameScore >= 25) reasons.push("站名部分吻合");
    if (matchedRoutes.length) reasons.push(`相入面 ${matchedRoutes.join("、")} 停呢站`);
    scored.push({
      g, score, codeMatch, nameScore, matchedRoutes, distM, reasons,
      adjusted: score + bonus,
      strong: strongPhoto || nameScore >= 60 || (matchedRoutes.length >= 2 && (distM == null || distM <= 1000)),
    });
  }
  scored.sort((a, b) => {
    if (a.codeMatch !== b.codeMatch) return a.codeMatch ? -1 : 1;
    if (b.adjusted !== a.adjusted) return b.adjusted - a.adjusted;
    return (a.distM ?? 1e9) - (b.distM ?? 1e9);
  });
  return { candidates: scored.slice(0, 6), droppedFar, evidence: ev };
}

// Match bus-stop QR code payloads (KMB 16-hex stop IDs, CTB 6-digit stop IDs, or URLs containing stop/stopId params)
// directly against store.STOPS -> store.GROUPS in <1 ms (Stage 0 before OCR).
export function matchQrStopCandidates(qrValues, loc = null) {
  if (!Array.isArray(qrValues) || !qrValues.length) return [];
  const { STOPS, groupByStopIdx } = store;
  const candidateStopIds = new Set();
  for (const raw of qrValues) {
    const s = String(raw || "").trim();
    if (!s) continue;
    // Direct stop / stopId / bsi query param in operator QR URLs
    for (const m of s.matchAll(/(?:stop(?:_?id)?|bsi)[=/]([A-Z0-9]{4,20})/gi)) {
      candidateStopIds.add(m[1].toUpperCase());
    }
    // KMB 16-character uppercase hex stop IDs anywhere in QR payload
    for (const m of s.matchAll(/\b([0-9A-F]{16})\b/gi)) {
      candidateStopIds.add(m[1].toUpperCase());
    }
    // Plain 6-digit CTB stop ID payload
    if (/^\d{6}$/.test(s)) candidateStopIds.add(s);
  }
  if (!candidateStopIds.size) return [];

  const matchedGroups = new Map();
  for (let i = 0; i < STOPS.length; i++) {
    const st = STOPS[i];
    if (!candidateStopIds.has(st.stopId.toUpperCase())) continue;
    const g = groupByStopIdx.get(i);
    if (!g || matchedGroups.has(g.idx)) continue;
    const distM = loc ? Math.round(haversineM(loc.lat, loc.lng, st.lat, st.lng)) : null;
    matchedGroups.set(g.idx, {
      g,
      score: 200,
      codeMatch: true,
      nameScore: 0,
      matchedRoutes: [],
      distM,
      reasons: ["QR Code 直接辨識車站"],
      adjusted: 200 + (distM != null ? 16 * Math.exp(-distM / 300) : 0),
      strong: true,
    });
  }
  return [...matchedGroups.values()].sort((a, b) => (a.distM ?? 1e9) - (b.distM ?? 1e9));
}

// ---- Fast staged OCR preprocessing & worker management (Photo 2.0) ----
function photoVariantCanvas(bmp, { crop = null, maxPx = 1024, invert = false, binarize = false } = {}) {
  const sx = crop ? Math.round(bmp.width * crop.x) : 0;
  const sy = crop ? Math.round(bmp.height * crop.y) : 0;
  const sw = crop ? Math.round(bmp.width * crop.w) : bmp.width;
  const sh = crop ? Math.round(bmp.height * crop.h) : bmp.height;
  const scale = Math.min(2, maxPx / Math.max(sw, 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  const hist = new Array(256).fill(0);
  const gray = new Uint8ClampedArray(canvas.width * canvas.height);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const v = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    gray[p] = v;
    hist[v]++;
  }
  const total = gray.length;
  let lo = 0, hi = 255, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * 0.02) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= total * 0.02) { hi = v; break; } }
  if (hi <= lo) { lo = 0; hi = 255; }
  let threshold = 128;
  if (binarize) {
    let sum = 0;
    for (let v = 0; v < 256; v++) sum += v * hist[v];
    let sumB = 0, wB = 0, best = -1;
    for (let v = 0; v < 256; v++) {
      wB += hist[v];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += v * hist[v];
      const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2;
      if (between > best) { best = between; threshold = v; }
    }
  }
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    let v = Math.max(0, Math.min(255, Math.round(((gray[p] - lo) * 255) / (hi - lo))));
    if (binarize) v = gray[p] > threshold ? 255 : 0;
    if (invert) v = 255 - v;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

let tesseractLoadPromise = null;
let photoEngWorkerPromise = null;
let photoChiWorkerPromise = null;
let activeObjectUrl = null;

function revokeActivePhotoUrl() {
  if (activeObjectUrl) {
    try { URL.revokeObjectURL(activeObjectUrl); } catch { /* ignore */ }
    activeObjectUrl = null;
  }
}

function ensureTesseractLoaded() {
  if (typeof window.Tesseract !== "undefined") return Promise.resolve();
  if (!tesseractLoadPromise) {
    tesseractLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
      s.integrity = "sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F";
      s.crossOrigin = "anonymous";
      s.onload = resolve;
      s.onerror = (err) => { tesseractLoadPromise = null; reject(err); };
      document.head.appendChild(s);
    });
  }
  return tesseractLoadPromise;
}

// Lightweight eng-only worker (~1.8 MB) pre-warmed as soon as user opens 📷 影相搵站.
function getEngWorker() {
  if (!photoEngWorkerPromise) {
    photoEngWorkerPromise = ensureTesseractLoaded()
      .then(() => window.Tesseract.createWorker("eng"))
      .catch((err) => { photoEngWorkerPromise = null; throw err; });
  }
  return photoEngWorkerPromise;
}

// Heavy chi_tra+eng worker is lazy-loaded ONLY if fast QR + eng passes don't find a strong match.
function getChiWorker() {
  if (!photoChiWorkerPromise) {
    photoChiWorkerPromise = ensureTesseractLoaded()
      .then(() => window.Tesseract.createWorker(["chi_tra", "eng"]))
      .catch((err) => { photoChiWorkerPromise = null; throw err; });
  }
  return photoChiWorkerPromise;
}

async function photoOcrRead(canvas, { lang = "eng", routesOnly = false } = {}) {
  const worker = lang === "chi" ? await getChiWorker() : await getEngWorker();
  await worker.setParameters({
    tessedit_pageseg_mode: "11",
    tessedit_char_whitelist: routesOnly ? "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" : "",
  });
  const { data } = await worker.recognize(canvas);
  return data.text || "";
}

async function detectQrCodes(bmp) {
  if (typeof window === "undefined" || typeof window.BarcodeDetector !== "function") return [];
  try {
    const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    const hits = await detector.detect(bmp);
    return (hits || []).map((h) => h.rawValue).filter(Boolean);
  } catch {
    return [];
  }
}

function renderScanningNearby(loc) {
  const zone = document.getElementById("photonearby");
  if (!zone || !loc) return;
  const near = nearestGroups(loc.lat, loc.lng, 150, 4);
  if (!near.length) return;
  zone.innerHTML = `<p class="dim small bold" style="margin:12px 0 4px">📍 你附近 150 米內嘅車站（可直接點選，唔使等辨識完成）：</p>`
    + near.map(({ g, dist }) => groupCardHtml(g, `<span class="small accent" style="display:block">距離你約 ${Math.round(dist)} 米</span>`)).join("");
  bindGroupCards(zone, "返回搜尋");
}

async function handlePhoto(file) {
  if (!file) return;
  const out = document.getElementById("photoresult");
  if (!out) return;
  revokeActivePhotoUrl();
  const url = URL.createObjectURL(file);
  activeObjectUrl = url;
  registerCleanup(revokeActivePhotoUrl);

  const started = Date.now();
  let cancelled = false;
  let stageText = "快速辨識站牌中…";
  out.innerHTML = `<img class="preview" src="${url}" alt="巴士站牌相片"><p class="dim" id="photostatus">${esc(stageText)}</p><button class="btn2" id="photocancel">取消</button><div id="photonearby"></div>`;
  const tick = setInterval(() => {
    const s = document.getElementById("photostatus");
    if (s) s.textContent = `${stageText} 已等 ${Math.round((Date.now() - started) / 1000)} 秒`;
  }, 1000);
  registerCleanup(() => { cancelled = true; clearInterval(tick); });

  document.getElementById("photocancel")?.addEventListener("click", () => {
    cancelled = true;
    clearInterval(tick);
    revokeActivePhotoUrl();
    out.innerHTML = `<p class="dim">已取消。可以再影，或者直接搜尋站名。</p>`;
  });

  startLocWatch();
  const existingLoc = getUserLoc();
  if (existingLoc) renderScanningNearby(existingLoc);
  const locReady = existingLoc
    ? Promise.resolve(existingLoc)
    : new Promise((resolve) => {
        if (!navigator.geolocation) return resolve(null);
        const timer = setTimeout(() => resolve(getUserLoc()), 2500);
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            clearTimeout(timer);
            const loc = { lat: pos.coords.latitude, lng: pos.coords.longitude, heading: pos.coords.heading, accuracy: pos.coords.accuracy };
            setUserLoc(loc);
            if (!cancelled) renderScanningNearby(loc);
            resolve(loc);
          },
          () => { clearTimeout(timer); resolve(getUserLoc()); },
          { enableHighAccuracy: true, maximumAge: 15000, timeout: 2500 },
        );
      });

  let bmp = null;
  try {
    bmp = await createImageBitmap(file).catch(() => null);
    if (!bmp) throw new Error("badimage");
    if (cancelled) return;

    // Stage 0 (<50 ms): Instant QR code scan on bus stop pole
    const qrValues = await detectQrCodes(bmp);
    const qrHits = qrValues.length ? matchQrStopCandidates(qrValues, getUserLoc()) : [];
    if (qrHits.length) {
      const loc = await locReady;
      const finalQr = matchQrStopCandidates(qrValues, loc);
      clearInterval(tick);
      if (cancelled) return;
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      out.innerHTML = `<img class="preview" src="${url}" alt="巴士站牌相片">
        <p class="dim small">QR Code 辨識完成（${secs} 秒）。</p>
        <p class="small bold">已配對以下車站：</p>
        ${finalQr.map(({ g, distM, reasons }) => groupCardHtml(g, `<span class="small accent" style="display:block">${esc(reasons.join(" · "))}${distM != null ? ` · 距離你約 ${distM} 米` : ""}</span>`)).join("")}`;
      bindGroupCards(out, "返回搜尋");
      return;
    }

    // Staged fast OCR: 2 lightweight eng-only 1024px passes first (~1s each), lazy chi_tra only as fallback.
    const centre = { x: 0.08, y: 0.02, w: 0.84, h: 0.82 };
    const passes = [
      { label: "快速辨識路線編號及英文站名中…", make: () => photoVariantCanvas(bmp, { crop: centre, maxPx: 1024 }), lang: "eng", routesOnly: false },
      { label: "反色加強辨識彩色路線牌中…", make: () => photoVariantCanvas(bmp, { crop: centre, maxPx: 1024, invert: true }), lang: "eng", routesOnly: true },
      { label: "進階辨識中文站名中…（首次需載入中文資料）", make: () => photoVariantCanvas(bmp, { crop: centre, maxPx: 1024 }), lang: "chi", routesOnly: false },
    ];
    let text = "";
    let ranked = rankPhotoCandidates(text, getUserLoc());
    for (let i = 0; i < passes.length; i++) {
      const pass = passes[i];
      if (cancelled) return;
      stageText = pass.label;
      const status = document.getElementById("photostatus");
      if (status) status.textContent = stageText;
      text += "\n" + (await photoOcrRead(pass.make(), { lang: pass.lang, routesOnly: pass.routesOnly }));
      // Wait for GPS after Pass 1 so nearby GPS + route numbers can exit early without loading heavy chi_tra!
      const curLoc = i === 0 ? await locReady : (getUserLoc() || await locReady);
      ranked = rankPhotoCandidates(text, curLoc);
      if (ranked.candidates[0]?.strong) break;
    }
    if (cancelled) return;
    const loc = await locReady;
    ranked = rankPhotoCandidates(text, loc);
    clearInterval(tick);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const ev = ranked.evidence;
    const readBits = [
      ev.routes.length ? `路線 ${ev.routes.join("、")}` : null,
      ev.poleCodes.length ? `站柱編號 ${ev.poleCodes.join("、")}` : null,
    ].filter(Boolean).join(" · ");
    let html = `<img class="preview" src="${url}" alt="巴士站牌相片">
      <p class="dim small">辨識完成（${secs} 秒）${readBits ? `。讀到：${esc(readBits)}` : "。讀唔到清楚嘅路線編號"}。</p>`;
    if (ranked.candidates.length) {
      html += `<p class="small bold">可能係以下車站，請揀返啱嗰個：</p>`
        + ranked.candidates
          .map(({ g, distM, reasons }) =>
            groupCardHtml(g, `<span class="small accent" style="display:block">${esc(reasons.join(" · "))}${distM != null ? ` · 距離你約 ${distM} 米` : ""}</span>`),
          )
          .join("");
    } else {
      html += `<p class="small" role="status">讀唔清楚，唔敢亂估係邊個站${ranked.droppedFar ? "（讀到嘅字只配對到距離你好遠嘅車站，同你而家位置唔吻合，所以冇顯示）" : ""}。請再影：企近啲、令站牌佔畫面一半以上、影埋站名同路線牌、避開反光同巴士廣告；或者直接搜尋站名。</p>`;
      if (loc) {
        const near = nearestGroups(loc.lat, loc.lng, 400, 5);
        if (near.length) {
          html += `<p class="small bold" style="margin-top:10px">定位附近車站（唔係相片辨識結果，請自行確認）：</p>`
            + near.map(({ g, dist }) => groupCardHtml(g, `<span class="small accent" style="display:block">距離你約 ${Math.round(dist)} 米</span>`)).join("");
        }
      }
    }
    out.innerHTML = html;
    bindGroupCards(out, "返回搜尋");
  } catch {
    clearInterval(tick);
    if (!cancelled) out.innerHTML = `<p class="err">文字辨識未能載入（需要網絡下載辨識資料），請直接搜尋站名。</p>`;
  } finally {
    if (bmp && typeof bmp.close === "function") {
      try { bmp.close(); } catch { /* ignore */ }
    }
  }
}

export function renderPhotoSearch(zone, onToggle) {
  if (!zone) return;
  if (!state.photoState.open) {
    revokeActivePhotoUrl();
    zone.innerHTML = "";
    return;
  }
  // Pre-warm lightweight eng worker & GPS while user aims the camera
  if (typeof window !== "undefined" && /^https?:$/.test(window.location?.protocol || "")) {
    getEngWorker().catch(() => {});
  }
  startLocWatch();
  zone.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><h2 style="font-size:16px;margin:0">📷 影相搵站</h2><button type="button" class="accent bold" id="photoclose" aria-label="收起影相搵站">收起 ▴</button></div>
    <div id="photobody">
      <p class="dim small" style="line-height:1.7;margin:10px 0 14px">影低巴士站牌（或站牌 QR Code），即刻睇呢站班次。影清楚路線編號同站名，避免反光。</p>
      <label class="btn" style="display:inline-block">📷 影相<input id="photofile" type="file" accept="image/*" capture="environment" style="display:none" aria-label="影低巴士站牌"></label>
      <div id="photoresult"></div>
    </div>
  </div>`;
  document.getElementById("photoclose")?.addEventListener("click", () => {
    state.photoState.open = false;
    renderPhotoSearch(zone, onToggle);
    if (onToggle) onToggle();
  });
  const fileInput = document.getElementById("photofile");
  if (fileInput) fileInput.addEventListener("change", () => handlePhoto(fileInput.files?.[0]));
}
