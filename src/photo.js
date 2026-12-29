import { getUserLoc, setUserLoc, startLocWatch } from "./map.js";
import {
  activeAiProviderLabel,
  AI_PROVIDER_LABEL,
  aiEvidenceToText,
  clearProviderApiKey,
  detectKeyProvider,
  getAiProvider,
  getProviderApiKey,
  hasAnyAiApiKey,
  hasBuiltInAi,
  isAiReady,
  recognizeSignWithAi,
  saveProviderApiKey,
  setAiProvider,
  testAiKey,
} from "./photo-ai.js";
import { bindGroupCards, groupCardHtml } from "./search.js";
import { registerCleanup, state } from "./state.js";
import { ensurePhotoIndices, nearestGroups, store } from "./store.js";
import { esc, fold, haversineM } from "./utils.js";

export const JSQR_SRI = "sha384-b5Ya4Bq3qCyz39m2ISh+4DxjAIljdeFwK/BsXLuj9gugaNwAcj/ia15fxNZL9Nlx";

const OCR_CONFUSABLE_GROUPS = ["0OQDC", "1IL7T", "2Z", "38B9", "4AH", "5S6", "6G8", "XK", "PRF"];
const GENERIC_EN_WORDS = new Set([
  "ROAD", "STREET", "ESTATE", "HOUSE", "STATION", "CENTRE", "CENTER", "PLAZA", "GARDEN",
  "COURT", "TOWER", "BLOCK", "PHASE", "NORTH", "SOUTH", "EAST", "WEST", "BUS", "STOP",
  "TERMINUS", "INTERCHANGE", "AVENUE", "DRIVE", "LANE", "PATH", "PARK", "BUILDING",
  "MALL", "SQUARE", "VILLAGE", "BUILDING", "HALL", "SCHOOL", "HOSPITAL", "MARKET",
]);

export function isOcrConfusableRoute(ocrToken, routeNo) {
  if (!ocrToken || !routeNo || ocrToken.length !== routeNo.length || routeNo.length < 3) return false;
  if (!/\d/.test(ocrToken)) return false;
  let diffs = 0;
  for (let i = 0; i < routeNo.length; i++) {
    const a = ocrToken[i], b = routeNo[i];
    if (a === b) continue;
    diffs++;
    if (diffs > 1) return false;
    const ok = OCR_CONFUSABLE_GROUPS.some((g) => g.includes(a) && g.includes(b));
    if (!ok) return false;
  }
  return diffs === 1;
}

// ---- Photo evidence extraction & candidate ranking (pure; unit-testable) ----
function photoRouteWeight(routeNo) {
  const count = store.routeGroupCount.get(routeNo) || 999;
  return Math.max(4, Math.min(22, 22 - 3 * Math.log2(Math.max(10, count) / 10)));
}

export function photoRouteNormalise(token) {
  return token.replace(/[OQD]/g, "0").replace(/[IL|]/g, "1").replace(/S/g, "5").replace(/B/g, "8").replace(/Z/g, "2");
}

// Recover OCR-confused route tokens while preserving valid HK route prefix/suffix letters
// (e.g. "2B7D" -> "287D", "2870" -> "287D", "Z74" -> "274") without turning 2-char noise like "1O" into "10".
export function photoRouteVariants(token) {
  const out = new Set();
  if (!token || token.length < 2 || token.length > 5 || !/\d/.test(token)) return out;
  out.add(token);
  const normDigits = (s) => s.replace(/[OQ]/g, "0").replace(/[IL|]/g, "1").replace(/S/g, "5").replace(/B/g, "8").replace(/Z/g, "2");
  if (token.length >= 3) {
    out.add(photoRouteNormalise(token));
    // Preserve trailing letter (e.g. D/S/B/X/P/K/M) while normalizing the digit body
    if (/[A-Z]$/.test(token)) {
      const head = token.slice(0, -1);
      const tail = token.slice(-1);
      out.add(normDigits(head) + tail);
      if (/^[A-Z]/.test(head) && head.length >= 2) out.add(head[0] + normDigits(head.slice(1)) + tail);
    }
    // Preserve leading prefix letter (e.g. A/B/E/H/K/M/N/P/R/S/T/W/X)
    if (/^[A-Z]/.test(token)) {
      out.add(token[0] + normDigits(token.slice(1)));
    }
    // HK has zero 4-digit bus routes; condensed-font trailing D/B/S often OCRs as 0/8/5 (e.g. "287D" -> "2870")
    if (/^\d{3}[058]$/.test(token)) {
      const swap = { 0: "D", 8: "B", 5: "S" }[token[3]];
      if (swap) out.add(token.slice(0, 3) + swap);
    }
    // 2-3 digits + trailing O/Q often means suffix D (e.g. "287O" -> "287D")
    if (/^\d{2,3}[OQ]$/.test(token)) out.add(token.slice(0, -1) + "D");
  }
  return out;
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
      for (const v of photoRouteVariants(token)) addRoute(v);
    }
    if (token.length <= 8) {
      for (const m of token.matchAll(/[A-Z]?\d{1,3}[A-Z]/g)) {
        for (const v of photoRouteVariants(m[0])) addRoute(v);
      }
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
  const rawRouteTokens = [...new Set(tokens.filter((t) => t.length >= 3 && t.length <= 5 && /\d/.test(t)))];
  return { routes: [...routes], poleCodes: [...poleCodes], codeTokens, operator, cjk, upper, enTokens, rawRouteTokens };
}

function photoNameScore(g, ev, nearby = false) {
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
  else if (nearby && g.enWords.length >= 2) {
    // GPS-scoped partial English stop name match (e.g. "HANG TAI" for "HANG TAI ROAD", "TAK SUN" for "TAK SUN SECONDARY SCHOOL")
    const matchedEn = g.enWords.filter((w) => ev.enTokens.has(w));
    const distinctive = matchedEn.filter((w) => w.length >= 3 && !GENERIC_EN_WORDS.has(w));
    if (distinctive.length >= 2 || (distinctive.length >= 1 && distinctive[0].length >= 5)) {
      score = Math.max(score, 32);
    }
  }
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
    let distM = null;
    if (loc) {
      distM = Math.round(Math.min(...g.members.map((m) => haversineM(loc.lat, loc.lng, STOPS[m].lat, STOPS[m].lng))));
    }
    const nearby = distM != null && distM <= 500;
    const veryClose = distM != null && distM <= 250;
    const poleMatch = ev.poleCodes.length > 0 && g.members.some((m) => {
      const pc = STOPS[m].poleCode;
      return pc && ev.poleCodes.includes(pc);
    });
    const codeMatch = poleMatch || g.members.some((m) => {
      const id = STOPS[m].stopId.toUpperCase();
      return id.length >= 4 && ev.codeTokens.has(id);
    });
    const nameScore = photoNameScore(g, ev, veryClose);
    const routesHere = groupRouteNos[g.idx];
    const matchedRoutes = ev.routes.filter((n) => routesHere.has(n));
    // GPS-scoped fuzzy route recovery strictly within 250 m (e.g. "43K" -> "43X", "2860" -> "286D")
    const fuzzyRoutes = [];
    if (veryClose && ev.rawRouteTokens.length) {
      const already = new Set(matchedRoutes);
      for (const rt of routesHere) {
        if (already.has(rt)) continue;
        if (ev.rawRouteTokens.some((tok) => isOcrConfusableRoute(tok, rt))) {
          fuzzyRoutes.push(rt);
          already.add(rt);
        }
      }
    }
    const allMatchedRoutes = fuzzyRoutes.length ? [...matchedRoutes, ...fuzzyRoutes] : matchedRoutes;
    const eligible =
      codeMatch
      || nameScore >= 40
      || matchedRoutes.length >= 2
      || (allMatchedRoutes.length >= 1 && (nameScore >= 25 || nearby))
      || (nameScore >= 25 && distM != null && distM <= 1000);
    if (!eligible) continue;
    let score = nameScore;
    if (codeMatch) score += 100;
    score += Math.min(60, matchedRoutes.reduce((sum, n) => sum + photoRouteWeight(n), 0));
    score += Math.min(28, fuzzyRoutes.reduce((sum, n) => sum + Math.round(photoRouteWeight(n) * 0.7), 0));
    if (matchedRoutes.length >= 2 && matchedRoutes.length === readRoutes.size) score += 15;
    if (readRoutes.size >= 2 && allMatchedRoutes.length === 0) score -= 20;
    else if (readRoutes.size === 1 && allMatchedRoutes.length === 0) score -= 8;
    if (ev.operator) score += g.cos.includes(ev.operator) ? 8 : -15;
    const closeRouteHit = allMatchedRoutes.length >= 1 && veryClose;
    if (score < 30 && !codeMatch && !closeRouteHit) continue;
    const strongPhoto =
      codeMatch
      || (nameScore >= 50 && allMatchedRoutes.length >= 1)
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
    if (poleMatch) reasons.push("站柱編號吻合");
    else if (codeMatch) reasons.push("編號吻合");
    if (nameScore >= 40) reasons.push("站名吻合");
    else if (nameScore >= 25) reasons.push("站名部分吻合");
    if (allMatchedRoutes.length) reasons.push(`相入面 ${allMatchedRoutes.join("、")} 停呢站`);
    scored.push({
      g, score, codeMatch, nameScore, matchedRoutes: allMatchedRoutes, distM, reasons,
      adjusted: score + bonus,
      strong:
        strongPhoto
        || nameScore >= 60
        || (allMatchedRoutes.length >= 2 && (distM == null || distM <= 1000))
        || (allMatchedRoutes.length >= 1 && nameScore >= 32 && veryClose)
        || (matchedRoutes.length >= 1 && matchedRoutes.length === readRoutes.size && distM != null && distM <= 80),
    });
  }
  scored.sort((a, b) => {
    if (a.codeMatch !== b.codeMatch) return a.codeMatch ? -1 : 1;
    if (b.adjusted !== a.adjusted) return b.adjusted - a.adjusted;
    return (a.distM ?? 1e9) - (b.distM ?? 1e9);
  });
  return { candidates: scored.slice(0, 6), droppedFar, evidence: ev };
}

// Match bus-stop QR code payloads (KMB 16-hex stop IDs, KMB 5-char pole codes, CTB 6-digit stop IDs, or operator QR URLs)
// directly against store.STOPS -> store.GROUPS in <1 ms (Stage 0 before OCR).
export function matchQrStopCandidates(qrValues, loc = null) {
  if (!Array.isArray(qrValues) || !qrValues.length) return [];
  const { STOPS, groupByStopIdx } = store;
  const candidateStopIds = new Set();
  const candidatePoleCodes = new Set();
  for (const raw of qrValues) {
    const s = String(raw || "").trim();
    if (!s) continue;
    // Direct stop / stopId / bsi query param in operator QR URLs
    for (const m of s.matchAll(/(?:stop(?:_?id)?|bsi)[=/]([A-Z0-9]{4,20})/gi)) {
      const code = m[1].toUpperCase();
      candidateStopIds.add(code);
      if (/^[A-Z]{2}\d{3}$/.test(code)) candidatePoleCodes.add(code);
    }
    // KMB 16-character uppercase hex stop IDs anywhere in QR payload
    for (const m of s.matchAll(/\b([0-9A-F]{16})\b/gi)) {
      candidateStopIds.add(m[1].toUpperCase());
    }
    // KMB 5-char pole codes (e.g. MA133) anywhere in QR payload
    for (const m of s.matchAll(/\b([A-Z]{2}\d{3})\b/gi)) {
      candidatePoleCodes.add(m[1].toUpperCase());
    }
    // Plain 6-digit CTB stop ID payload
    if (/^\d{6}$/.test(s)) candidateStopIds.add(s);
  }
  if (!candidateStopIds.size && !candidatePoleCodes.size) return [];

  const matchedGroups = new Map();
  for (let i = 0; i < STOPS.length; i++) {
    const st = STOPS[i];
    const hit = candidateStopIds.has(st.stopId.toUpperCase())
      || (st.poleCode && candidatePoleCodes.has(st.poleCode));
    if (!hit) continue;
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

// ---- Fast Bus-Stop Sign ROI Detector (pure, <5 ms on 160px thumbnail) ----
export function findSignRegionsFromRgba(rgba, width, height) {
  if (!rgba || width < 16 || height < 16) return [];
  const cell = 4;
  const gw = Math.ceil(width / cell);
  const gh = Math.ceil(height / cell);
  const masks = {
    red: new Uint8Array(gw * gh),
    redShadow: new Uint8Array(gw * gh),
    yellow: new Uint8Array(gw * gh),
    blue: new Uint8Array(gw * gh),
  };
  for (let gy = 0; gy < gh; gy++) {
    const y0 = gy * cell;
    const y1 = Math.min(height, y0 + cell);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * cell;
      const x1 = Math.min(width, x0 + cell);
      let rCnt = 0, rsCnt = 0, yCnt = 0, bCnt = 0;
      for (let y = y0; y < y1; y++) {
        let idx = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, idx += 4) {
          const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
          // True KMB crimson/maroon has b >= g * 0.65 (excludes orange bus LEDs & warm brown/tan walls where g >> b)
          const crimsonHue = b >= g * 0.65 && (g - b) <= 18;
          const normalRed = crimsonHue && r > 55 && r > b * 1.22 && r - b > 14 && (g > 90 ? (r > g * 1.55 && r - g > 30) : (r > g * 1.32 && r - g > 15));
          // Backlit/shadow KMB crimson under blue sky (skylight raises b close to r while g stays distinctly lower)
          const shadowRed = crimsonHue && r >= 34 && r <= 95 && g <= 50 && r > g * 1.42 && r - g >= 12 && r >= b * 0.96 && b < r + 4;
          if (normalRed) { rCnt++; rsCnt++; }
          else if (shadowRed) rsCnt++;
          else if (r > 165 && g > 135 && b < 85 && r - b > 75 && g - b > 50 && Math.abs(r - g) < 50) yCnt++;
          else if (b > 80 && b > r * 1.35 && b - r > 25 && b >= g * 1.02) bCnt++;
        }
      }
      const ci = gy * gw + gx;
      if (rCnt >= 3) masks.red[ci] = 1;
      if (rsCnt >= 3) masks.redShadow[ci] = 1;
      if (yCnt >= 4) masks.yellow[ci] = 1;
      if (bCnt >= 4) masks.blue[ci] = 1;
    }
  }

  const qx = new Int16Array(gw * gh);
  const qy = new Int16Array(gw * gh);
  const scanMask = (mask, kind) => {
    const out = [];
    const vis = new Uint8Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        const start = gy * gw + gx;
        if (!mask[start] || vis[start]) continue;
        let head = 0, tail = 0;
        qx[tail] = gx; qy[tail] = gy; tail++;
        vis[start] = 1;
        let minX = gx, maxX = gx, minY = gy, maxY = gy, cells = 0;
        while (head < tail) {
          const cx = qx[head], cy = qy[head]; head++;
          cells++;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = cy + dy;
            if (ny < 0 || ny >= gh) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (!dx && !dy) continue;
              const nx = cx + dx;
              if (nx < 0 || nx >= gw) continue;
              const ni = ny * gw + nx;
              if (mask[ni] && !vis[ni]) {
                vis[ni] = 1;
                qx[tail] = nx; qy[tail] = ny; tail++;
              }
            }
          }
        }
        if (cells < 5) continue;
        const px0 = minX * cell, py0 = minY * cell;
        const px1 = Math.min(width, (maxX + 1) * cell);
        let py1 = Math.min(height, (maxY + 1) * cell);
        const w = (px1 - px0) / width;
        let h = (py1 - py0) / height;
        // If a KMB sign head connects vertically to a red pole/bus below it, isolate the top circular sign head
        if (kind === "red" && h > w * 1.45 && py0 / height < 0.35 && w >= 0.16) {
          py1 = Math.min(py1, Math.round(py0 + (px1 - px0) * 1.15));
          h = (py1 - py0) / height;
        }
        const area = w * h;
        if (w < 0.09 || h < 0.06 || area < 0.008 || area > 0.42) continue;
        const cxFrac = (px0 + px1) / (2 * width);
        const cyFrac = (py0 + py1) / (2 * height);
        if (cyFrac > 0.80) continue;

        let sumLum = 0, boxPx = 0, redLumSum = 0, redLumCnt = 0;
        for (let y = py0; y < py1; y++) {
          let idx = (y * width + px0) * 4;
          for (let x = px0; x < px1; x++, idx += 4) {
            const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            sumLum += lum;
            boxPx++;
            if (b >= g * 0.65 && r > g * 1.3 && r - g >= 11 && r >= b * 0.96) {
              redLumSum += lum;
              redLumCnt++;
            }
          }
        }
        const avgRedLum = redLumCnt ? redLumSum / redLumCnt : (boxPx ? sumLum / boxPx : 60);
        // Adaptive white-panel threshold so backlit shadowed white route panels (lum ~65-85) still score strongly
        const relWhiteThresh = Math.min(88, Math.max(54, avgRedLum + 18));
        let whitePx = 0, relBrightNeutralPx = 0, darkPx = 0;
        for (let y = py0; y < py1; y++) {
          let idx = (y * width + px0) * 4;
          for (let x = px0; x < px1; x++, idx += 4) {
            const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const sat = Math.max(r, g, b) - Math.min(r, g, b);
            if (lum > 88 && sat < 72) whitePx++;
            if (lum >= relWhiteThresh && sat < 45) relBrightNeutralPx++;
            if (lum < Math.min(75, avgRedLum + 15)) darkPx++;
          }
        }
        const whiteRatio = boxPx ? Math.max(whitePx, relBrightNeutralPx) / boxPx : 0;
        const darkRatio = boxPx ? darkPx / boxPx : 0;
        const aspect = w / Math.max(h, 0.001);
        let score = 0;
        if (kind === "red") {
          score += whiteRatio >= 0.12 && darkRatio >= 0.03 ? 48 : whiteRatio >= 0.08 ? 24 : 6;
        } else if (kind === "yellow") {
          score += darkRatio >= 0.05 ? 32 : 10;
        } else {
          score += whiteRatio >= 0.08 ? 34 : 10;
        }
        score += cyFrac < 0.52 ? 28 : cyFrac < 0.68 ? 10 : -15;
        score += Math.max(0, 22 - Math.abs(cxFrac - 0.5) * 55);
        score += aspect >= 0.55 && aspect <= 2.3 ? 22 : aspect < 0.45 ? -10 : -8;
        if (score < 36) continue;

        const padX = Math.max(0.025, w * 0.14);
        const padY = Math.max(0.025, h * 0.14);
        const x = Math.max(0, px0 / width - padX);
        const y = Math.max(0, py0 / height - padY);
        const x2 = Math.min(1, px1 / width + padX);
        const y2 = Math.min(1, py1 / height + padY);
        out.push({ x, y, w: x2 - x, h: y2 - y, kind, score });
      }
    }
    return out;
  };

  // Run normal crimson pass first; fall back to shadow/backlit crimson pass when no well-lit red sign head is found
  let redBoxes = scanMask(masks.red, "red");
  if (!redBoxes.some((b) => b.score >= 85)) {
    redBoxes = redBoxes.concat(scanMask(masks.redShadow, "red"));
  }
  const rawBoxes = [...redBoxes, ...scanMask(masks.yellow, "yellow"), ...scanMask(masks.blue, "blue")];
  rawBoxes.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const b of rawBoxes) {
    const overlaps = picked.some((p) => {
      const ix = Math.max(0, Math.min(b.x + b.w, p.x + p.w) - Math.max(b.x, p.x));
      const iy = Math.max(0, Math.min(b.y + b.h, p.y + p.h) - Math.max(b.y, p.y));
      const inter = ix * iy;
      const uni = b.w * b.h + p.w * p.h - inter;
      return uni > 0 && inter / uni > 0.35;
    });
    if (!overlaps) picked.push(b);
    if (picked.length >= 2) break;
  }
  return picked;
}

function detectSignRegions(bmp) {
  try {
    const aw = Math.min(160, Math.max(32, bmp.width));
    const ah = Math.max(32, Math.round((bmp.height * aw) / Math.max(bmp.width, 1)));
    const canvas = document.createElement("canvas");
    canvas.width = aw;
    canvas.height = ah;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, aw, ah);
    const { data } = ctx.getImageData(0, 0, aw, ah);
    return findSignRegionsFromRgba(data, aw, ah);
  } catch {
    return [];
  }
}

// ---- Fast staged OCR preprocessing & worker management (Photo 2.1) ----
function photoVariantCanvas(bmp, { crop = null, maxPx = 1024, maxUpscale = 2, invert = false, binarize = false, sharpen = false } = {}) {
  const sx = crop ? Math.round(bmp.width * crop.x) : 0;
  const sy = crop ? Math.round(bmp.height * crop.y) : 0;
  const sw = crop ? Math.round(bmp.width * crop.w) : bmp.width;
  const sh = crop ? Math.round(bmp.height * crop.h) : bmp.height;
  const scale = Math.min(maxUpscale, maxPx / Math.max(sw, sh, 1));
  const canvas = document.createElement("canvas");
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const hist = new Array(256).fill(0);
  let gray = new Uint8ClampedArray(w * h);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    gray[p] = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
  }
  if (sharpen && w >= 8 && h >= 8) {
    const out = new Uint8ClampedArray(gray.length);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const p = row + x;
        const v = 5 * gray[p] - gray[p - 1] - gray[p + 1] - gray[p - w] - gray[p + w];
        out[p] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
    gray = out;
  }
  for (let p = 0; p < gray.length; p++) hist[gray[p]]++;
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
let jsQrLoadPromise = null;
let photoEngWorkerPromise = null;
let photoChiWorkerPromise = null;
let activeObjectUrl = null;
let activePhotoBmp = null;

function revokeActivePhotoUrl() {
  if (activeObjectUrl) {
    try { URL.revokeObjectURL(activeObjectUrl); } catch { /* ignore */ }
    activeObjectUrl = null;
  }
  if (activePhotoBmp && typeof activePhotoBmp.close === "function") {
    try { activePhotoBmp.close(); } catch { /* ignore */ }
  }
  activePhotoBmp = null;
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

// Lightweight pure-JS QR fallback (~45 KB gzip) for iOS Safari where native BarcodeDetector is unavailable.
function ensureJsQrLoaded() {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (typeof window.jsQR === "function") return Promise.resolve(true);
  if (!jsQrLoadPromise) {
    jsQrLoadPromise = new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js";
      s.integrity = JSQR_SRI;
      s.crossOrigin = "anonymous";
      s.onload = () => resolve(typeof window.jsQR === "function");
      s.onerror = () => { jsQrLoadPromise = null; resolve(false); };
      document.head.appendChild(s);
    });
  }
  return jsQrLoadPromise;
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

async function photoOcrRead(canvas, { lang = "eng", routesOnly = false, psm = "11" } = {}) {
  const worker = lang === "chi" ? await getChiWorker() : await getEngWorker();
  await worker.setParameters({
    tessedit_pageseg_mode: psm,
    tessedit_char_whitelist: routesOnly ? "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" : "",
  });
  const { data } = await worker.recognize(canvas);
  return data.text || "";
}

function scanJsQrCrop(bmp, crop, maxPx = 680) {
  if (typeof window.jsQR !== "function") return null;
  try {
    const sx = crop ? Math.round(bmp.width * crop.x) : 0;
    const sy = crop ? Math.round(bmp.height * crop.y) : 0;
    const sw = crop ? Math.round(bmp.width * crop.w) : bmp.width;
    const sh = crop ? Math.round(bmp.height * crop.h) : bmp.height;
    const scale = Math.min(1.5, maxPx / Math.max(sw, sh, 1));
    const w = Math.max(1, Math.round(sw * scale));
    const h = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const hit = window.jsQR(img.data, w, h, { inversionAttempts: "attemptBoth" });
    return hit?.data || null;
  } catch {
    return null;
  }
}

async function detectQrCodes(bmp, focusCrop = null) {
  if (typeof window === "undefined") return [];
  if (typeof window.BarcodeDetector === "function") {
    try {
      const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
      const hits = await Promise.race([
        detector.detect(bmp),
        new Promise((_, reject) => setTimeout(() => reject(new Error("qr_timeout")), 1500)),
      ]);
      return (hits || []).map((h) => h.rawValue).filter(Boolean);
    } catch { /* fall through to jsQR */ }
  }
  const ok = await ensureJsQrLoaded();
  if (!ok) return [];
  const found = new Set();
  const crops = focusCrop
    ? [focusCrop, null]
    : [null, { x: 0.14, y: 0.28, w: 0.72, h: 0.64 }];
  for (const c of crops) {
    const val = scanJsQrCrop(bmp, c, 700);
    if (val) { found.add(val); break; }
  }
  return [...found];
}

function clampCrop(crop) {
  const w = Math.max(0.16, Math.min(0.95, crop.w));
  const h = Math.max(0.14, Math.min(0.92, crop.h));
  const x = Math.max(0, Math.min(1 - w, crop.x));
  const y = Math.max(0, Math.min(1 - h, crop.y));
  return { x, y, w, h, kind: crop.kind || "manual" };
}

function buildSignPasses(bmp, rois, manualCrop = null) {
  const passes = [];
  const addSplitZoneFor = (roi, isManual = false) => {
    const isRed = roi.kind === "red";
    const isBlue = roi.kind === "blue";
    // Pass A: Smooth contrast-stretched grayscale (no global Otsu binarization / harsh sharpen — preserves both dark-on-white & colored route tiles)
    passes.push({
      label: isManual ? "放大辨識框內路線編號中…" : "放大辨識站牌路線編號中…",
      make: () => photoVariantCanvas(bmp, { crop: roi, maxPx: 960, maxUpscale: 3.5, binarize: false, invert: isBlue, sharpen: false }),
      lang: "eng", routesOnly: false, psm: "6", isRoi: true,
    });
    // Pass B: Split-zone inverted bottom strip (white-on-red / white-on-dark stop name like HANG TAI ROAD / TAK SUN)
    const nameStrip = clampCrop({ x: roi.x, y: roi.y + roi.h * 0.56, w: roi.w, h: roi.h * 0.44 });
    passes.push({
      label: "反色加強辨識站名及彩色路線牌中…",
      make: () => photoVariantCanvas(bmp, { crop: isRed || isManual ? nameStrip : roi, maxPx: 900, maxUpscale: 3.5, invert: roi.kind !== "yellow", sharpen: false }),
      lang: "eng", routesOnly: false, psm: "6", isRoi: true,
    });
    // Pass C: Focused sign sparse-text binarized fallback for low-contrast signs
    passes.push({
      label: "補充辨識彩色路線編號中…",
      make: () => photoVariantCanvas(bmp, { crop: roi, maxPx: 940, maxUpscale: 3.5, binarize: !isBlue, invert: isBlue, sharpen: false }),
      lang: "eng", routesOnly: false, psm: "11", isRoi: true,
    });
  };

  if (manualCrop) {
    addSplitZoneFor(manualCrop, true);
    passes.push({
      label: "進階辨識框內中文站名中…（首次需載入中文資料）",
      make: () => photoVariantCanvas(bmp, { crop: manualCrop, maxPx: 1024, maxUpscale: 3.5, invert: true, sharpen: false }),
      lang: "chi", routesOnly: false, psm: "6", isRoi: true,
    });
    return passes;
  }

  if (rois[0]) addSplitZoneFor(rois[0], false);
  if (rois[1]) {
    const r1 = rois[1];
    passes.push({
      label: "辨識第二個站牌區域中…",
      make: () => photoVariantCanvas(bmp, { crop: r1, maxPx: 920, maxUpscale: 3.5, binarize: false, invert: r1.kind === "blue", sharpen: false }),
      lang: "eng", routesOnly: false, psm: "6", isRoi: true,
    });
  }
  const upperCrop = { x: 0.06, y: 0.02, w: 0.88, h: 0.58 };
  const centre = { x: 0.08, y: 0.02, w: 0.84, h: 0.72 };
  // Skip noisy full-background upperCrop when a strong sign head ROI (score >= 85) was already isolated
  if (!rois[0] || rois[0].score < 85) {
    passes.push(
      { label: "快速辨識上半部站牌中…", make: () => photoVariantCanvas(bmp, { crop: upperCrop, maxPx: 1280, sharpen: false }), lang: "eng", routesOnly: false, psm: "11", isRoi: false },
    );
  }
  passes.push(
    { label: "進階辨識中文站名中…（首次需載入中文資料）", make: () => photoVariantCanvas(bmp, { crop: rois[0] || centre, maxPx: 1024, maxUpscale: rois[0] ? 3 : 2, invert: rois[0]?.kind === "red", sharpen: false }), lang: "chi", routesOnly: false, psm: rois[0] ? "6" : "11", isRoi: Boolean(rois[0]) },
  );
  return passes;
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

function photoStageHtml(url, focusBox) {
  const box = clampCrop(focusBox);
  return `<div class="photo-stage" id="photostage">
    <img class="preview" src="${url}" alt="巴士站牌相片" draggable="false">
    <div class="photo-roi-box" id="photoroibox" role="region" aria-label="站牌對焦框" style="left:${(box.x * 100).toFixed(2)}%;top:${(box.y * 100).toFixed(2)}%;width:${(box.w * 100).toFixed(2)}%;height:${(box.h * 100).toFixed(2)}%"></div>
  </div>
  <div class="photo-focus-bar" id="photofocusbar">
    <span class="dim small" style="flex:1;min-width:170px">點相片或拖拉黃框對準站牌：</span>
    <button type="button" class="btn2" data-roisize="0.28" aria-label="細框">小</button>
    <button type="button" class="btn2" data-roisize="0.44" aria-label="中框">中</button>
    <button type="button" class="btn2" data-roisize="0.64" aria-label="大框">大</button>
    <button type="button" class="btn" id="photorescan" aria-label="重新辨識黃框內站牌">🔍 辨識框內站牌</button>
  </div>`;
}

function bindPhotoFocusStage(container, focusBox, onRescan) {
  const stage = container.querySelector("#photostage");
  const boxEl = container.querySelector("#photoroibox");
  if (!stage || !boxEl) return;
  const applyBox = () => {
    const c = clampCrop(focusBox);
    focusBox.x = c.x; focusBox.y = c.y; focusBox.w = c.w; focusBox.h = c.h;
    boxEl.style.left = `${(c.x * 100).toFixed(2)}%`;
    boxEl.style.top = `${(c.y * 100).toFixed(2)}%`;
    boxEl.style.width = `${(c.w * 100).toFixed(2)}%`;
    boxEl.style.height = `${(c.h * 100).toFixed(2)}%`;
  };
  let drag = null;
  boxEl.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    drag = {
      id: e.pointerId,
      startX: e.clientX, startY: e.clientY,
      origX: focusBox.x, origY: focusBox.y,
      rectW: rect.width, rectH: rect.height,
    };
    try { boxEl.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  boxEl.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    focusBox.x = drag.origX + (e.clientX - drag.startX) / drag.rectW;
    focusBox.y = drag.origY + (e.clientY - drag.startY) / drag.rectH;
    applyBox();
  });
  const endDrag = (e) => {
    if (drag && e.pointerId === drag.id) drag = null;
  };
  boxEl.addEventListener("pointerup", endDrag);
  boxEl.addEventListener("pointercancel", endDrag);

  stage.addEventListener("click", (e) => {
    if (e.target === boxEl) return;
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const cx = (e.clientX - rect.left) / rect.width;
    const cy = (e.clientY - rect.top) / rect.height;
    focusBox.x = cx - focusBox.w / 2;
    focusBox.y = cy - focusBox.h / 2;
    applyBox();
  });

  container.querySelectorAll("[data-roisize]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sz = parseFloat(btn.dataset.roisize) || 0.44;
      const cx = focusBox.x + focusBox.w / 2;
      const cy = focusBox.y + focusBox.h / 2;
      focusBox.w = sz;
      focusBox.h = Math.min(0.85, sz * 0.95);
      focusBox.x = cx - focusBox.w / 2;
      focusBox.y = cy - focusBox.h / 2;
      applyBox();
    });
  });

  container.querySelector("#photorescan")?.addEventListener("click", () => {
    onRescan(clampCrop(focusBox));
  });
}

async function runPhotoScan({ out, url, bmp, locReady, manualCrop = null, focusBox = null }) {
  const started = Date.now();
  let cancelled = false;
  let stageText = manualCrop ? "放大辨識框內站牌中…" : "快速辨識站牌中…";

  const rois = manualCrop ? [] : detectSignRegions(bmp);
  const activeBox = clampCrop(manualCrop || focusBox || rois[0] || { x: 0.24, y: 0.08, w: 0.52, h: 0.42 });

  out.innerHTML = `${photoStageHtml(url, activeBox)}<p class="dim" id="photostatus">${esc(stageText)}</p><button class="btn2" id="photocancel">取消</button><div id="photonearby"></div>`;
  const existingLoc = getUserLoc();
  if (existingLoc) renderScanningNearby(existingLoc);

  const tick = setInterval(() => {
    const s = document.getElementById("photostatus");
    if (s) s.textContent = `${stageText} 已等 ${Math.round((Date.now() - started) / 1000)} 秒`;
  }, 1000);
  const stopTick = () => { cancelled = true; clearInterval(tick); };
  registerCleanup(stopTick);

  document.getElementById("photocancel")?.addEventListener("click", () => {
    stopTick();
    revokeActivePhotoUrl();
    out.innerHTML = `<p class="dim">已取消。可以再影，或者直接搜尋站名。</p>`;
  });

  let aiFallbackNote = "";
  try {
    // Stage 0 (~50-200 ms): QR code scan (native BarcodeDetector or iPhone jsQR fallback)
    const qrValues = await detectQrCodes(bmp, manualCrop);
    if (cancelled) return;
    const qrHits = qrValues.length ? matchQrStopCandidates(qrValues, getUserLoc()) : [];
    if (qrHits.length) {
      const loc = await locReady;
      const finalQr = matchQrStopCandidates(qrValues, loc);
      clearInterval(tick);
      if (cancelled) return;
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      out.innerHTML = `${photoStageHtml(url, activeBox)}
        <p class="dim small">QR Code 辨識完成（${secs} 秒）。</p>
        <p class="small bold">已配對以下車站：</p>
        ${finalQr.map(({ g, distM, reasons }) => groupCardHtml(g, `<span class="small accent" style="display:block">${esc(reasons.join(" · "))}${distM != null ? ` · 距離你約 ${distM} 米` : ""}</span>`)).join("")}`;
      bindGroupCards(out, "返回搜尋");
      bindPhotoFocusStage(out, activeBox, (nextBox) => {
        if (activePhotoBmp) runPhotoScan({ out, url, bmp: activePhotoBmp, locReady, manualCrop: nextBox, focusBox: nextBox });
      });
      return;
    }

    // Stage 0.5 (Built-in Free Cloudflare AI or Optional BYOK Mistral/OpenRouter): try AI first with automatic fallback to local Photo 2.2
    if (isAiReady()) {
      const provLabel = activeAiProviderLabel();
      stageText = manualCrop ? `✨ AI（${provLabel}）辨識黃框內站牌中…` : `✨ AI（${provLabel}）辨識巴士站牌中…`;
      const status = document.getElementById("photostatus");
      if (status) status.textContent = stageText;
      let aiRes = await recognizeSignWithAi(bmp, manualCrop);
      if (cancelled) return;
      let loc = await locReady;
      if (cancelled) return;
      let aiRanked = aiRes.ok && aiRes.parsed?.isBusStopSign
        ? rankPhotoCandidates(aiEvidenceToText(aiRes.parsed), loc)
        : null;
      // Wide street photo rescue: if full-frame AI couldn't read/match a distant sign, automatically retry zoomed onto the detected sign ROI!
      if (!manualCrop && rois[0] && aiRes.ok && (!aiRanked || !aiRanked.candidates.length)) {
        stageText = `✨ AI（${AI_PROVIDER_LABEL[aiRes.provider] || provLabel}）自動放大站牌區域再辨識中…`;
        if (status) status.textContent = stageText;
        const zoomRes = await recognizeSignWithAi(bmp, rois[0]);
        if (cancelled) return;
        if (zoomRes.ok && zoomRes.parsed?.isBusStopSign) {
          const zoomRanked = rankPhotoCandidates(aiEvidenceToText(zoomRes.parsed), loc);
          if (zoomRanked.candidates.length) {
            aiRes = zoomRes;
            aiRanked = zoomRanked;
          }
        }
      }
      const usedLabel = AI_PROVIDER_LABEL[aiRes.provider] || provLabel || "AI";
      if (aiRes.ok && aiRes.parsed?.isBusStopSign && aiRanked) {
        if (aiRanked.candidates.length) {
          clearInterval(tick);
          const secs = ((Date.now() - started) / 1000).toFixed(1);
          const p = aiRes.parsed;
          const ev = aiRanked.evidence;
          const readBits = [
            p.stopNameTc ? `站名 ${p.stopNameTc}` : p.stopNameEn ? `站名 ${p.stopNameEn}` : null,
            ev.routes.length ? `路線 ${ev.routes.join("、")}` : null,
            ev.poleCodes.length ? `站柱編號 ${ev.poleCodes.join("、")}` : null,
          ].filter(Boolean).join(" · ");
          out.innerHTML = `${photoStageHtml(url, activeBox)}
            <p class="dim small">✨ AI（${esc(usedLabel)}）辨識完成（${secs} 秒）${readBits ? `。讀到：${esc(readBits)}` : ""}。</p>
            <p class="small bold">可能係以下車站，請揀返啱嗰個：</p>
            ${aiRanked.candidates
              .map(({ g, distM, reasons }) =>
                groupCardHtml(g, `<span class="small accent" style="display:block">${esc(reasons.join(" · "))}${distM != null ? ` · 距離你約 ${distM} 米` : ""}</span>`),
              )
              .join("")}`;
          bindGroupCards(out, "返回搜尋");
          bindPhotoFocusStage(out, activeBox, (nextBox) => {
            if (activePhotoBmp) runPhotoScan({ out, url, bmp: activePhotoBmp, locReady, manualCrop: nextBox, focusBox: nextBox });
          });
          return;
        }
        aiFallbackNote = `${usedLabel} 未配對到車站，已改用本機辨識`;
      } else if (aiRes.ok && !aiRes.parsed?.isBusStopSign) {
        aiFallbackNote = `${usedLabel} 未讀到清晰巴士站牌（可拖拉黃框對準站牌再撳「🔍 辨識框內站牌」），已改用本機辨識`;
      } else if (aiRes.code === "invalid_key") {
        aiFallbackNote = `${usedLabel} API Key 無效，已改用本機辨識`;
      } else if (aiRes.code === "privacy_blocked") {
        aiFallbackNote = "OpenRouter 隱私設定未開啟免費模型權限（請到 openrouter.ai/settings/privacy 開啟 Allow free endpoints that train on request data），已改用本機辨識";
      } else if (aiRes.code === "rate_limited") {
        aiFallbackNote = `${usedLabel} 免費額度繁忙（HTTP 429），已改用本機辨識`;
      } else if (aiRes.code === "http_502" || aiRes.code === "http_503" || aiRes.code === "http_504") {
        aiFallbackNote = `${usedLabel} 免費伺服器暫時繁忙（${aiRes.code}），請稍後再試；已改用本機辨識`;
      } else if (aiRes.code === "timeout") {
        aiFallbackNote = `${usedLabel} 回應逾時，已改用本機辨識`;
      } else if (aiRes.code === "bad_parse") {
        aiFallbackNote = `${usedLabel} 未能輸出有效站牌資料，已改用本機辨識`;
      } else if (aiRes.code && aiRes.code !== "no_key") {
        aiFallbackNote = `${usedLabel} 暫時未能連線（${aiRes.code}${aiRes.detail ? `: ${aiRes.detail.slice(0, 60)}` : ""}），已改用本機辨識`;
      }
    }

    // Stage 1+: Split-zone focused OCR (middle route panel + inverted bottom stop-name strip)
    const passes = buildSignPasses(bmp, rois, manualCrop);
    const betterRank = (a, b) => {
      const ca = a?.candidates?.[0], cb = b?.candidates?.[0];
      if (!ca && !cb) return (b?.evidence?.routes?.length || 0) > (a?.evidence?.routes?.length || 0) ? b : a;
      if (!ca) return b;
      if (!cb) return a;
      if (Boolean(cb.strong) !== Boolean(ca.strong)) return cb.strong ? b : a;
      return cb.adjusted > ca.adjusted ? b : a;
    };

    let roiText = "";
    let allText = "";
    let bestRanked = rankPhotoCandidates("", getUserLoc());
    for (let i = 0; i < passes.length; i++) {
      const pass = passes[i];
      if (cancelled) return;
      stageText = pass.label;
      const status = document.getElementById("photostatus");
      if (status) status.textContent = stageText;
      const passText = await photoOcrRead(pass.make(), { lang: pass.lang, routesOnly: pass.routesOnly, psm: pass.psm });
      if (pass.isRoi) roiText += "\n" + passText;
      allText += "\n" + passText;
      const curLoc = i === 0 ? await locReady : (getUserLoc() || await locReady);
      bestRanked = betterRank(bestRanked, rankPhotoCandidates(passText, curLoc));
      if (pass.isRoi) bestRanked = betterRank(bestRanked, rankPhotoCandidates(roiText, curLoc));
      bestRanked = betterRank(bestRanked, rankPhotoCandidates(allText, curLoc));
      if (bestRanked.candidates[0]?.strong) break;
    }
    if (cancelled) return;
    const loc = await locReady;
    let ranked = bestRanked;
    if (loc) {
      ranked = betterRank(
        roiText ? rankPhotoCandidates(roiText, loc) : rankPhotoCandidates("", loc),
        rankPhotoCandidates(allText, loc),
      );
      if (bestRanked.candidates[0]?.strong && (!ranked.candidates[0]?.strong || bestRanked.candidates[0].adjusted >= ranked.candidates[0].adjusted)) {
        ranked = bestRanked;
      }
    }
    clearInterval(tick);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const ev = ranked.evidence;
    const readBits = [
      ev.routes.length ? `路線 ${ev.routes.join("、")}` : null,
      ev.poleCodes.length ? `站柱編號 ${ev.poleCodes.join("、")}` : null,
    ].filter(Boolean).join(" · ");
    let html = `${photoStageHtml(url, activeBox)}
      ${aiFallbackNote ? `<p class="dim small" style="margin:4px 0">ℹ️ ${esc(aiFallbackNote)}。</p>` : ""}
      <p class="dim small">辨識完成（${secs} 秒）${readBits ? `。讀到：${esc(readBits)}` : "。讀唔到清楚嘅路線編號"}。</p>`;
    if (ranked.candidates.length) {
      html += `<p class="small bold">可能係以下車站，請揀返啱嗰個：</p>`
        + ranked.candidates
          .map(({ g, distM, reasons }) =>
            groupCardHtml(g, `<span class="small accent" style="display:block">${esc(reasons.join(" · "))}${distM != null ? ` · 距離你約 ${distM} 米` : ""}</span>`),
          )
          .join("");
    } else {
      html += `<p class="small" role="status">讀唔清楚，唔敢亂估係邊個站${ranked.droppedFar ? "（讀到嘅字只配對到距離你好遠嘅車站，同你而家位置唔吻合，所以冇顯示）" : ""}。可點相片移動上方黃框對準站牌再撳「🔍 辨識框內站牌」，或者直接搜尋站名。</p>`;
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
    bindPhotoFocusStage(out, activeBox, (nextBox) => {
      if (activePhotoBmp) runPhotoScan({ out, url, bmp: activePhotoBmp, locReady, manualCrop: nextBox, focusBox: nextBox });
    });
  } catch {
    clearInterval(tick);
    if (!cancelled) {
      out.innerHTML = `${photoStageHtml(url, activeBox)}
        ${aiFallbackNote ? `<p class="dim small" style="margin:4px 0">ℹ️ ${esc(aiFallbackNote)}。</p>` : ""}
        <p class="err">文字辨識未能載入（需要網絡下載辨識資料），請直接搜尋站名。</p>`;
      bindPhotoFocusStage(out, activeBox, (nextBox) => {
        if (activePhotoBmp) runPhotoScan({ out, url, bmp: activePhotoBmp, locReady, manualCrop: nextBox, focusBox: nextBox });
      });
    }
  }
}

async function handlePhoto(file) {
  if (!file) return;
  const out = document.getElementById("photoresult");
  if (!out) return;
  revokeActivePhotoUrl();
  const url = URL.createObjectURL(file);
  activeObjectUrl = url;
  registerCleanup(revokeActivePhotoUrl);

  startLocWatch();
  const existingLoc = getUserLoc();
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
            if (document.getElementById("photonearby")) renderScanningNearby(loc);
            resolve(loc);
          },
          () => { clearTimeout(timer); resolve(getUserLoc()); },
          { enableHighAccuracy: true, maximumAge: 15000, timeout: 2500 },
        );
      });

  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) {
    out.innerHTML = `<p class="err">未能讀取相片，請重試或直接搜尋站名。</p>`;
    return;
  }
  activePhotoBmp = bmp;
  await runPhotoScan({ out, url, bmp, locReady });
}

export function renderPhotoSearch(zone, onToggle) {
  if (!zone) return;
  if (!state.photoState.open) {
    revokeActivePhotoUrl();
    zone.innerHTML = "";
    return;
  }
  // Pre-warm lightweight eng worker (+ jsQR on iOS Safari without BarcodeDetector) & GPS while user aims the camera
  if (typeof window !== "undefined" && /^https?:$/.test(window.location?.protocol || "")) {
    getEngWorker().catch(() => {});
    if (typeof window.BarcodeDetector !== "function") ensureJsQrLoaded().catch(() => {});
  }
  startLocWatch();
  const aiActive = isAiReady();
  const activeProvName = activeAiProviderLabel();
  let selProv = getAiProvider();
  const providerGuideHtml = (p) => {
    if (p === "cloudflare") {
      return `已內置免費 Cloudflare Workers AI（香港免 VPN、無需 API Key／信用卡，每日免費額度），直接影相即可自動辨識傾斜或反光站牌。`;
    }
    if (p === "mistral") {
      return `自備 Mistral API Key（需先於 <a href="https://console.mistral.ai" target="_blank" rel="noopener noreferrer" class="accent" style="text-decoration:underline">console.mistral.ai</a> Billing 啟用免費 Experiment 或 Pay-as-you-go 計劃）；繁忙或未開通會自動退回免費內置 AI。`;
    }
    return `自備 OpenRouter API Key（於 <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noopener noreferrer" class="accent" style="text-decoration:underline">openrouter.ai</a> 建立免費金鑰，並於 <a href="https://openrouter.ai/settings/privacy" target="_blank" rel="noopener noreferrer" class="accent" style="text-decoration:underline">隱私設定</a> 開啟 Allow free endpoints）；繁忙會自動退回免費內置 AI。`;
  };
  const providerPlaceholder = (p) => (p === "mistral"
    ? "貼上 Mistral API Key"
    : "貼上 OpenRouter API Key（sk-or-v1-...）");

  zone.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><h2 style="font-size:16px;margin:0">📷 影相搵站</h2><button type="button" class="accent bold" id="photoclose" aria-label="收起影相搵站">收起 ▴</button></div>
    <div id="photobody">
      <p class="dim small" style="line-height:1.7;margin:10px 0 14px">影低巴士或電車站牌（或站牌 QR Code），系統會自動對焦站牌辨識路線同站名；亦可以點相片移動黃框手動對焦。</p>
      <label class="btn" style="display:inline-block">📷 影相<input id="photofile" type="file" accept="image/*" capture="environment" style="display:none" aria-label="影低巴士站牌"></label>
      <details class="bbi-panel" style="margin:12px 0 0" id="photoaisettings">
        <summary class="bold small" style="cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0">
          <span>✨ AI 進階辨識（免費）</span>
          <span class="tag ${aiActive ? "green" : ""}" id="photoaibadge" style="margin:0;white-space:nowrap;flex:none">${aiActive ? `已啟用 · ${esc(activeProvName)}` : "未設定"}</span>
        </summary>
        <div style="margin-top:8px">
          <div class="seg seg3" id="photoaiprovider" role="group" aria-label="AI 辨識供應商" style="margin:0 0 8px">
            ${hasBuiltInAi() ? `<button type="button" data-aiprov="cloudflare" class="${selProv === "cloudflare" ? "on" : ""}" aria-pressed="${selProv === "cloudflare"}">免費內置</button>` : ""}
            <button type="button" data-aiprov="mistral" class="${selProv === "mistral" ? "on" : ""}" aria-pressed="${selProv === "mistral"}">Mistral AI</button>
            <button type="button" data-aiprov="openrouter" class="${selProv === "openrouter" ? "on" : ""}" aria-pressed="${selProv === "openrouter"}">OpenRouter</button>
          </div>
          <p class="dim small" id="photoaiguide" style="margin:0 0 6px;line-height:1.6">${providerGuideHtml(selProv)} 相片只會壓縮並清除定位 EXIF 後傳送，離線或額滿會自動退回本機辨識。</p>
          <div id="photoaikeybox" style="${selProv === "cloudflare" ? "display:none" : ""}">
            <input type="password" id="photoaikey" value="${esc(getProviderApiKey(selProv))}" autocomplete="off" spellcheck="false" placeholder="${providerPlaceholder(selProv)}" aria-label="AI API Key" style="width:100%;padding:9px 10px;border-radius:8px;border:1px solid var(--border);background:var(--surface2)">
            <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px">
              <button type="button" class="btn" id="photoaisave" style="min-height:38px;padding:7px 14px;font-size:14px">儲存並測試</button>
              <button type="button" class="btn2" id="photoaiclear" style="min-height:38px;padding:7px 12px;font-size:14px">清除此金鑰</button>
            </div>
          </div>
          <p class="small" id="photoaistatus" role="status" style="margin:6px 0 0"></p>
        </div>
      </details>
      <div id="photoresult"></div>
    </div>
  </div>`;
  document.getElementById("photoclose")?.addEventListener("click", () => {
    state.photoState.open = false;
    renderPhotoSearch(zone, onToggle);
    if (onToggle) onToggle();
  });
  const keyInp = document.getElementById("photoaikey");
  const keyBox = document.getElementById("photoaikeybox");
  const aiStatus = document.getElementById("photoaistatus");
  const aiBadge = document.getElementById("photoaibadge");
  const aiGuide = document.getElementById("photoaiguide");
  const syncAiBadge = () => {
    const on = isAiReady();
    const label = activeAiProviderLabel();
    if (aiBadge) {
      aiBadge.textContent = on ? `已啟用 · ${label}` : "未設定";
      aiBadge.className = `tag ${on ? "green" : ""}`;
    }
  };
  const syncProviderUi = (nextProv) => {
    selProv = setAiProvider(nextProv);
    document.getElementById("photoaiprovider")?.querySelectorAll("[data-aiprov]").forEach((btn) => {
      const on = btn.dataset.aiprov === selProv;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", String(on));
    });
    if (aiGuide) aiGuide.innerHTML = `${providerGuideHtml(selProv)} 相片只會壓縮並清除定位 EXIF 後傳送，離線或額滿會自動退回本機辨識。`;
    if (keyBox) keyBox.style.display = selProv === "cloudflare" ? "none" : "";
    if (keyInp && selProv !== "cloudflare") {
      keyInp.value = getProviderApiKey(selProv);
      keyInp.placeholder = providerPlaceholder(selProv);
    }
    if (aiStatus) aiStatus.textContent = "";
    syncAiBadge();
  };
  document.getElementById("photoaiprovider")?.querySelectorAll("[data-aiprov]").forEach((btn) => {
    btn.addEventListener("click", () => syncProviderUi(btn.dataset.aiprov));
  });
  document.getElementById("photoaisave")?.addEventListener("click", async () => {
    const val = (keyInp?.value || "").trim();
    if (!val) {
      if (aiStatus) { aiStatus.className = "small warn-text bold"; aiStatus.textContent = `請先貼上 ${AI_PROVIDER_LABEL[selProv]} API Key。`; }
      return;
    }
    // Auto-switch if user pasted an sk-or-... OpenRouter key while on the Mistral tab
    const targetProv = detectKeyProvider(val, selProv);
    if (targetProv !== selProv) {
      syncProviderUi(targetProv);
      if (keyInp) keyInp.value = val;
    }
    if (aiStatus) { aiStatus.className = "small dim"; aiStatus.textContent = `測試 ${AI_PROVIDER_LABEL[targetProv]} 連線中…`; }
    const res = await testAiKey(targetProv, val);
    if (res.ok) {
      saveProviderApiKey(targetProv, val);
      setAiProvider(targetProv);
      syncAiBadge();
      if (aiStatus) { aiStatus.className = "small bold accent"; aiStatus.textContent = `✓ ${res.reason}`; }
    } else {
      if (aiStatus) { aiStatus.className = "small err"; aiStatus.textContent = `✗ ${res.reason}`; }
    }
  });
  document.getElementById("photoaiclear")?.addEventListener("click", () => {
    clearProviderApiKey(selProv);
    if (keyInp) keyInp.value = "";
    syncAiBadge();
    if (aiStatus) aiStatus.className = "small dim";
    if (aiStatus) aiStatus.textContent = isAiReady()
      ? `已清除 ${AI_PROVIDER_LABEL[selProv]} 金鑰，目前改用 ${activeAiProviderLabel()}。`
      : "已清除金鑰，將使用本機辨識。";
  });
  const fileInput = document.getElementById("photofile");
  if (fileInput) fileInput.addEventListener("change", () => handlePhoto(fileInput.files?.[0]));
}
