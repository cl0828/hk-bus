// Optional BYOK AI Bus-Stop Sign Recognition via OpenRouter free vision models.
// User API key stays strictly in device localStorage; photos are resized via canvas (EXIF/GPS stripped).

import { lsGet, lsSet } from "./storage.js";

export const AI_KEY_STORAGE = "hkbus-openrouter-key";
export const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";
export const OPENROUTER_AUTH_URL = "https://openrouter.ai/api/v1/auth/key";
export const OPENROUTER_FREE_MODELS = [
  "google/gemma-4-26b-a4b-it:free",
  "nvidia/nemotron-3.5-super-vl:free",
  "openrouter/free",
];
export const OPENROUTER_FREE_MODEL = OPENROUTER_FREE_MODELS[0];
export const OPENROUTER_RETRY_MODELS = [
  "openrouter/free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
];

const SIGN_PROMPT = [
  "You are reading a Hong Kong bus stop sign photo.",
  "Focus ONLY on the bus stop sign head, pole code plate, or stop timetable board.",
  "Ignore text on passing vehicles, license plates, road markings, shops, and buildings.",
  "Return ONLY valid JSON (no markdown, no explanation) with this exact shape:",
  '{"isBusStopSign":true,"operator":"KMB|LWB|CTB|NLB|MTRB|TRAM|null","stopNameTc":"Traditional Chinese stop name or empty","stopNameEn":"English stop name or empty","poleCode":"e.g. MA133 or empty","routes":["43X","287D"]}',
  "Rules: list every route number visible on the bus stop sign in uppercase; leave unknown fields empty; never invent routes or stop names not clearly visible.",
].join(" ");

export function getAiApiKey() {
  return String(lsGet(AI_KEY_STORAGE) || "").trim();
}

export function hasAiApiKey() {
  return getAiApiKey().length >= 12;
}

export function saveAiApiKey(key) {
  const clean = String(key || "").trim();
  if (!clean) {
    clearAiApiKey();
    return "";
  }
  lsSet(AI_KEY_STORAGE, clean);
  return clean;
}

export function clearAiApiKey() {
  try { localStorage.removeItem(AI_KEY_STORAGE); } catch { /* ignore */ }
}

// Redraws onto a fresh canvas (automatically stripping EXIF/GPS metadata) and compresses to ~60-85 KB JPEG.
export function encodePhotoForAi(bmp, crop = null, maxPx = 960) {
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
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.78);
}

// Pure parser for LLM JSON replies (handles fenced code blocks or surrounding prose).
export function parseAiSignResponse(rawText) {
  const s = String(rawText || "").trim();
  if (!s) return null;
  const unfenced = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let obj = null;
  try {
    obj = JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try { obj = JSON.parse(unfenced.slice(start, end + 1)); }
      catch { return null; }
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const opRaw = String(obj.operator || "").trim().toUpperCase();
  const operator = /^(KMB|LWB|CTB|NLB|MTRB|TRAM)$/.test(opRaw) ? opRaw : null;
  const stopNameTc = String(obj.stopNameTc || "").trim().slice(0, 40);
  const stopNameEn = String(obj.stopNameEn || "").trim().slice(0, 80);
  const poleRaw = String(obj.poleCode || "").trim().toUpperCase().replace(/\s+/g, "");
  const poleCode = /^[A-Z]{2}\d{3}$/.test(poleRaw) ? poleRaw : null;
  const routes = Array.isArray(obj.routes)
    ? [...new Set(
        obj.routes
          .map((r) => String(r || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, ""))
          .filter((r) => r.length >= 2 && r.length <= 5 && /\d/.test(r)),
      )]
    : [];
  const isBusStopSign = obj.isBusStopSign !== false && Boolean(routes.length || stopNameTc || stopNameEn || poleCode);
  return { isBusStopSign, operator, stopNameTc, stopNameEn, poleCode, routes };
}

export function aiEvidenceToText(parsed) {
  if (!parsed) return "";
  return [
    parsed.operator || "",
    parsed.poleCode || "",
    parsed.stopNameTc || "",
    parsed.stopNameEn || "",
    ...(parsed.routes || []),
  ].filter(Boolean).join(" ");
}

export async function testOpenRouterKey(apiKey) {
  const key = String(apiKey || "").trim();
  if (!key) return { ok: false, reason: "請先輸入 API Key" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(OPENROUTER_AUTH_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: ctrl.signal,
    });
    if (res.status === 401 || res.status === 403) return { ok: false, reason: "API Key 無效或已停用" };
    if (!res.ok) return { ok: false, reason: `伺服器回應異常（HTTP ${res.status}）` };
    return { ok: true, reason: "連線成功，AI 辨識已啟用" };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "連線逾時，請稍後再試" : "網絡未能連接 OpenRouter" };
  } finally {
    clearTimeout(timer);
  }
}

const RETRYABLE_AI_CODES = new Set(["http_502", "http_503", "http_504", "http_400", "rate_limited", "bad_parse", "timeout"]);

async function callOpenRouterOnce({ key, payload, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(OPENROUTER_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://cl0828.github.io/hk-bus/",
        "X-Title": "hk-bus",
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const rawBody = await res.text().catch(() => "");
    let json = null;
    try { json = rawBody ? JSON.parse(rawBody) : null; } catch { /* ignore */ }
    const errMsg = String(json?.error?.message || json?.error?.metadata?.raw || "").trim();
    if (res.status === 401 || res.status === 403) return { ok: false, code: "invalid_key", detail: errMsg, parsed: null };
    if (res.status === 429) return { ok: false, code: "rate_limited", detail: errMsg, parsed: null };
    if (res.status === 402) return { ok: false, code: "no_credit", detail: errMsg, parsed: null };
    if (res.status === 404 && /data policy|privacy|free model/i.test(errMsg)) {
      return { ok: false, code: "privacy_blocked", detail: errMsg, parsed: null };
    }
    if (!res.ok) return { ok: false, code: `http_${res.status}`, detail: errMsg, parsed: null };
    const msg = json?.choices?.[0]?.message;
    const content = msg?.content;
    const contentStr = Array.isArray(content)
      ? content.map((p) => p?.text || "").join(" ")
      : String(content || "");
    const parsed = parseAiSignResponse(contentStr) || parseAiSignResponse(msg?.reasoning || "");
    if (!parsed) return { ok: false, code: "bad_parse", detail: contentStr.slice(0, 80), parsed: null };
    return { ok: true, code: "ok", detail: "", parsed, model: json?.model || payload.model };
  } catch (e) {
    return { ok: false, code: e?.name === "AbortError" ? "timeout" : "network", detail: String(e?.message || ""), parsed: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function recognizeSignWithOpenRouter(bmp, crop = null, { timeoutMs = 12000, apiKey = null } = {}) {
  const key = String(apiKey ?? getAiApiKey()).trim();
  if (!key) return { ok: false, code: "no_key", detail: "", parsed: null };
  const primaryUrl = encodePhotoForAi(bmp, crop, 1080);
  const makeMessages = (imgUrl) => ([
    {
      role: "user",
      content: [
        { type: "text", text: SIGN_PROMPT },
        { type: "image_url", image_url: { url: imgUrl } },
      ],
    },
  ]);

  // Attempt 1: 3-provider fallback list (no `reasoning` override — avoids upstream 503 parameter rejections)
  let lastRes = await callOpenRouterOnce({
    key,
    timeoutMs,
    payload: {
      model: OPENROUTER_FREE_MODEL,
      models: OPENROUTER_FREE_MODELS.slice(0, 3),
      temperature: 0,
      max_tokens: 1536,
      messages: makeMessages(primaryUrl),
    },
  });
  if (lastRes.ok || !RETRYABLE_AI_CODES.has(lastRes.code)) return lastRes;

  // Attempts 2-3: transient provider 503/429/timeout failover to single-model endpoints with compact 800px JPEG
  const retryUrl = encodePhotoForAi(bmp, crop, 800);
  for (const fallbackModel of OPENROUTER_RETRY_MODELS) {
    await new Promise((r) => setTimeout(r, 350));
    lastRes = await callOpenRouterOnce({
      key,
      timeoutMs: Math.min(timeoutMs, 10000),
      payload: {
        model: fallbackModel,
        temperature: 0,
        max_tokens: 1536,
        messages: makeMessages(retryUrl),
      },
    });
    if (lastRes.ok || !RETRYABLE_AI_CODES.has(lastRes.code)) return lastRes;
  }
  return lastRes;
}
