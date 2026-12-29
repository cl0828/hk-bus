// AI Bus-Stop Sign Recognition via free HK-accessible vision APIs:
//   1) Built-in Free Cloudflare Workers AI (default — zero API key, 10,000 free Neurons/day, HK no-VPN)
//   2) Optional BYOK Mistral AI (mistral-small-latest / pixtral-12b-2409)
//   3) Optional BYOK OpenRouter (:free vision-only models)
// User API keys stay strictly in device localStorage; photos are resized via canvas (EXIF/GPS stripped).

import { TRAM_ETA_PROXY_URL } from "./constants.js";
import { lsGet, lsSet } from "./storage.js";

export const AI_KEY_STORAGE = "hkbus-openrouter-key";
export const MISTRAL_KEY_STORAGE = "hkbus-mistral-key";
export const AI_PROVIDER_STORAGE = "hkbus-ai-provider";

export const CLOUDFLARE_VISION_URL = TRAM_ETA_PROXY_URL ? `${TRAM_ETA_PROXY_URL}/api/v1/vision-sign` : "";

export const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";
export const OPENROUTER_AUTH_URL = "https://openrouter.ai/api/v1/auth/key";
// Strictly vision-capable :free models only (OpenRouter enforces models.length <= 3; avoids text-only openrouter/free router).
export const OPENROUTER_FREE_MODELS = [
  "google/gemma-4-31b-it:free",
  "particle-ai/particle-1:free",
  "google/gemma-4-26b-a4b-it:free",
];
export const OPENROUTER_FREE_MODEL = OPENROUTER_FREE_MODELS[0];
export const OPENROUTER_RETRY_MODELS = [
  "nvidia/nemotron-3.5-super-vl:free",
];

export const MISTRAL_API_URL = "https://api.mistral.ai/v1/chat/completions";
export const MISTRAL_MODELS_URL = "https://api.mistral.ai/v1/models";
export const MISTRAL_VISION_MODELS = [
  "mistral-small-latest",
  "pixtral-12b-2409",
];

export const AI_PROVIDER_LABEL = {
  cloudflare: "免費內置 AI",
  mistral: "Mistral AI",
  openrouter: "OpenRouter",
};

const SIGN_PROMPT = [
  "You are reading a Hong Kong bus stop sign photo.",
  "Focus ONLY on the bus stop sign head, pole code plate, or stop timetable board.",
  "Ignore text on passing vehicles, license plates, road markings, shops, and buildings.",
  "Return ONLY valid JSON (no markdown, no explanation) with this exact shape:",
  '{"isBusStopSign":true,"operator":"KMB|LWB|CTB|NLB|MTRB|TRAM|null","stopNameTc":"Traditional Chinese stop name or empty","stopNameEn":"English stop name or empty","poleCode":"e.g. MA133 or empty","routes":["43X","287D"]}',
  "Rules: list every route number visible on the bus stop sign in uppercase; leave unknown fields empty; never invent routes or stop names not clearly visible.",
].join(" ");

export function hasBuiltInAi() {
  return Boolean(CLOUDFLARE_VISION_URL);
}

export function normalizeAiProvider(p) {
  if (p === "openrouter" || p === "mistral" || p === "cloudflare") return p;
  return hasBuiltInAi() ? "cloudflare" : "mistral";
}

export function detectKeyProvider(key, fallback = "mistral") {
  const s = String(key || "").trim();
  if (/^sk-or-/i.test(s)) return "openrouter";
  return fallback === "openrouter" ? "openrouter" : "mistral";
}

export function getProviderApiKey(provider) {
  if (provider === "cloudflare") return "";
  const k = provider === "openrouter" ? AI_KEY_STORAGE : MISTRAL_KEY_STORAGE;
  return String(lsGet(k) || "").trim();
}

export function saveProviderApiKey(provider, key) {
  if (provider === "cloudflare") return "";
  const p = provider === "openrouter" ? "openrouter" : "mistral";
  const storageKey = p === "openrouter" ? AI_KEY_STORAGE : MISTRAL_KEY_STORAGE;
  const clean = String(key || "").trim();
  if (!clean) {
    clearProviderApiKey(p);
    return "";
  }
  lsSet(storageKey, clean);
  return clean;
}

export function clearProviderApiKey(provider) {
  if (provider === "cloudflare") return;
  const storageKey = provider === "openrouter" ? AI_KEY_STORAGE : MISTRAL_KEY_STORAGE;
  try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
}

export function getAiProvider() {
  const stored = lsGet(AI_PROVIDER_STORAGE);
  if (stored === "cloudflare" && hasBuiltInAi()) return "cloudflare";
  if (stored === "mistral" || stored === "openrouter") return stored;
  if (hasBuiltInAi()) return "cloudflare";
  if (getProviderApiKey("mistral").length >= 12) return "mistral";
  if (getProviderApiKey("openrouter").length >= 12) return "openrouter";
  return "mistral";
}

export function setAiProvider(provider) {
  const p = normalizeAiProvider(provider);
  lsSet(AI_PROVIDER_STORAGE, p);
  return p;
}

// Legacy OpenRouter key helpers kept 100% backwards-compatible
export function getAiApiKey() {
  return getProviderApiKey("openrouter");
}

export function hasAiApiKey() {
  return getProviderApiKey("openrouter").length >= 12;
}

export function hasAnyAiApiKey() {
  return getProviderApiKey("mistral").length >= 12 || getProviderApiKey("openrouter").length >= 12;
}

export function isAiReady() {
  return hasBuiltInAi() || hasAnyAiApiKey();
}

export function activeAiProvider() {
  const stored = lsGet(AI_PROVIDER_STORAGE);
  if (stored === "cloudflare" && hasBuiltInAi()) return "cloudflare";
  if ((stored === "mistral" || stored === "openrouter") && getProviderApiKey(stored).length >= 12) return stored;
  if (hasBuiltInAi()) return "cloudflare";
  if (getProviderApiKey("mistral").length >= 12) return "mistral";
  if (getProviderApiKey("openrouter").length >= 12) return "openrouter";
  return null;
}

export function activeAiProviderLabel() {
  const p = activeAiProvider();
  return p ? AI_PROVIDER_LABEL[p] : "";
}

export function saveAiApiKey(key) {
  return saveProviderApiKey("openrouter", key);
}

export function clearAiApiKey() {
  clearProviderApiKey("openrouter");
}

// Redraws onto a fresh canvas (automatically stripping EXIF/GPS metadata) and compresses to JPEG.
// When maxChars > 0 (e.g. 310000 for Cloudflare Worker's 350 KB cap), adaptively lowers quality/resolution so large mobile photos never hit HTTP 400.
export function encodePhotoForAi(bmp, crop = null, maxPx = 960, maxChars = 0) {
  const sx = crop ? Math.round(bmp.width * crop.x) : 0;
  const sy = crop ? Math.round(bmp.height * crop.y) : 0;
  const sw = crop ? Math.round(bmp.width * crop.w) : bmp.width;
  const sh = crop ? Math.round(bmp.height * crop.h) : bmp.height;
  const renderAt = (px) => {
    const scale = Math.min(1.5, px / Math.max(sw, sh, 1));
    const w = Math.max(1, Math.round(sw * scale));
    const h = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
    return canvas;
  };
  let canvas = renderAt(maxPx);
  let url = canvas.toDataURL("image/jpeg", 0.78);
  if (!maxChars || url.length <= maxChars) return url;
  for (const q of [0.66, 0.54, 0.44]) {
    url = canvas.toDataURL("image/jpeg", q);
    if (url.length <= maxChars) return url;
  }
  for (const px of [Math.min(768, Math.round(maxPx * 0.78)), Math.min(600, Math.round(maxPx * 0.62))]) {
    canvas = renderAt(px);
    for (const q of [0.68, 0.52, 0.40]) {
      url = canvas.toDataURL("image/jpeg", q);
      if (url.length <= maxChars) return url;
    }
  }
  return url;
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
  if (!key) return { ok: false, reason: "請先輸入 OpenRouter API Key" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(OPENROUTER_AUTH_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: ctrl.signal,
    });
    if (res.status === 401 || res.status === 403) return { ok: false, reason: "OpenRouter API Key 無效或已停用" };
    if (!res.ok) return { ok: false, reason: `伺服器回應異常（HTTP ${res.status}）` };
    return { ok: true, reason: "OpenRouter 連線成功，AI 辨識已啟用" };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "連線逾時，請稍後再試" : "網絡未能連接 OpenRouter" };
  } finally {
    clearTimeout(timer);
  }
}

export async function testMistralKey(apiKey) {
  const key = String(apiKey || "").trim();
  if (!key) return { ok: false, reason: "請先輸入 Mistral API Key" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(MISTRAL_MODELS_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: ctrl.signal,
    });
    if (res.status === 401 || res.status === 403) return { ok: false, reason: "Mistral API Key 無效或已停用" };
    if (!res.ok) return { ok: false, reason: `Mistral 伺服器回應異常（HTTP ${res.status}）` };
    return { ok: true, reason: "Mistral AI 連線成功，AI 辨識已啟用" };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "連線逾時，請稍後再試" : "網絡未能連接 Mistral AI" };
  } finally {
    clearTimeout(timer);
  }
}

export async function testAiKey(provider, apiKey) {
  return normalizeAiProvider(provider) === "openrouter"
    ? testOpenRouterKey(apiKey)
    : testMistralKey(apiKey);
}

// Never retry OpenRouter on HTTP 429 (retrying immediately makes free-tier rate limits worse & wastes time).
const RETRYABLE_OPENROUTER_CODES = new Set(["http_502", "http_503", "http_504", "http_400", "bad_parse", "timeout"]);
const RETRYABLE_MISTRAL_CODES = new Set(["http_400", "http_404", "http_502", "http_503", "http_504", "bad_parse", "timeout"]);
const FAILOVER_CODES = new Set(["http_400", "http_502", "http_503", "http_504", "invalid_key", "privacy_blocked", "rate_limited", "no_credit", "timeout", "network", "bad_parse"]);

export async function recognizeSignWithCloudflare(bmp, crop = null, { timeoutMs = 20000 } = {}) {
  if (!CLOUDFLARE_VISION_URL) return { ok: false, provider: "cloudflare", code: "no_key", detail: "", parsed: null };
  const image = encodePhotoForAi(bmp, crop, 960, 310000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(CLOUDFLARE_VISION_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image }),
      signal: ctrl.signal,
    });
    const rawBody = await res.text().catch(() => "");
    let json = null;
    try { json = rawBody ? JSON.parse(rawBody) : null; } catch { /* ignore */ }
    const errMsg = String(json?.error || "").trim();
    if (res.status === 429) return { ok: false, provider: "cloudflare", code: "rate_limited", detail: errMsg, parsed: null };
    if (!res.ok || !json?.ok) return { ok: false, provider: "cloudflare", code: `http_${res.status}`, detail: errMsg, parsed: null };
    const parsed = parseAiSignResponse(json.text || "");
    if (!parsed) return { ok: false, provider: "cloudflare", code: "bad_parse", detail: String(json.text || "").slice(0, 80), parsed: null };
    return { ok: true, provider: "cloudflare", code: "ok", detail: "", parsed, model: json.model || "cloudflare-ai" };
  } catch (e) {
    return { ok: false, provider: "cloudflare", code: e?.name === "AbortError" ? "timeout" : "network", detail: String(e?.message || ""), parsed: null };
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAiCompatVision({ url, headers, payload, timeoutMs, provider }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const rawBody = await res.text().catch(() => "");
    let json = null;
    try { json = rawBody ? JSON.parse(rawBody) : null; } catch { /* ignore */ }
    const errMsg = String(json?.error?.message || json?.error?.metadata?.raw || json?.message || json?.detail || "").trim();
    if (res.status === 401 || res.status === 403) return { ok: false, provider, code: "invalid_key", detail: errMsg, parsed: null };
    if (res.status === 429) return { ok: false, provider, code: "rate_limited", detail: errMsg, parsed: null };
    if (res.status === 402) return { ok: false, provider, code: "no_credit", detail: errMsg, parsed: null };
    if (provider === "openrouter" && res.status === 404 && /data policy|privacy|free model/i.test(errMsg)) {
      return { ok: false, provider, code: "privacy_blocked", detail: errMsg, parsed: null };
    }
    if (!res.ok) return { ok: false, provider, code: `http_${res.status}`, detail: errMsg, parsed: null };
    const msg = json?.choices?.[0]?.message;
    const content = msg?.content;
    const contentStr = Array.isArray(content)
      ? content.map((p) => p?.text || "").join(" ")
      : String(content || "");
    const parsed = parseAiSignResponse(contentStr) || parseAiSignResponse(msg?.reasoning || "");
    if (!parsed) return { ok: false, provider, code: "bad_parse", detail: contentStr.slice(0, 80), parsed: null };
    return { ok: true, provider, code: "ok", detail: "", parsed, model: json?.model || payload.model };
  } catch (e) {
    return { ok: false, provider, code: e?.name === "AbortError" ? "timeout" : "network", detail: String(e?.message || ""), parsed: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function recognizeSignWithMistral(bmp, crop = null, { timeoutMs = 8000, apiKey = null } = {}) {
  const key = String(apiKey ?? getProviderApiKey("mistral")).trim();
  if (!key) return { ok: false, provider: "mistral", code: "no_key", detail: "", parsed: null };
  const primaryUrl = encodePhotoForAi(bmp, crop, 1024);
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  const makeMessages = (imgUrl) => ([
    {
      role: "user",
      content: [
        { type: "text", text: SIGN_PROMPT },
        { type: "image_url", image_url: { url: imgUrl } },
      ],
    },
  ]);

  let lastRes = await callOpenAiCompatVision({
    url: MISTRAL_API_URL,
    headers,
    timeoutMs,
    provider: "mistral",
    payload: {
      model: MISTRAL_VISION_MODELS[0],
      temperature: 0,
      max_tokens: 512,
      response_format: { type: "json_object" },
      messages: makeMessages(primaryUrl),
    },
  });
  if (lastRes.ok || !RETRYABLE_MISTRAL_CODES.has(lastRes.code)) return lastRes;

  // Single fallback to Pixtral 12B with compact 800px JPEG
  const retryUrl = encodePhotoForAi(bmp, crop, 800);
  await new Promise((r) => setTimeout(r, 400));
  return callOpenAiCompatVision({
    url: MISTRAL_API_URL,
    headers,
    timeoutMs: Math.min(timeoutMs, 7500),
    provider: "mistral",
    payload: {
      model: MISTRAL_VISION_MODELS[1],
      temperature: 0,
      max_tokens: 512,
      response_format: { type: "json_object" },
      messages: makeMessages(retryUrl),
    },
  });
}

export async function recognizeSignWithOpenRouter(bmp, crop = null, { timeoutMs = 7500, apiKey = null } = {}) {
  const key = String(apiKey ?? getProviderApiKey("openrouter")).trim();
  if (!key) return { ok: false, provider: "openrouter", code: "no_key", detail: "", parsed: null };
  const primaryUrl = encodePhotoForAi(bmp, crop, 1024);
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    "HTTP-Referer": "https://cl0828.github.io/hk-bus/",
    "X-Title": "hk-bus",
  };
  const makeMessages = (imgUrl) => ([
    {
      role: "user",
      content: [
        { type: "text", text: SIGN_PROMPT },
        { type: "image_url", image_url: { url: imgUrl } },
      ],
    },
  ]);

  // Attempt 1: 3 vision-only :free models (excludes text-only openrouter/free router; satisfies models.length <= 3)
  let lastRes = await callOpenAiCompatVision({
    url: OPENROUTER_API_URL,
    headers,
    timeoutMs,
    provider: "openrouter",
    payload: {
      model: OPENROUTER_FREE_MODEL,
      models: OPENROUTER_FREE_MODELS.slice(0, 3),
      temperature: 0,
      max_tokens: 1024,
      messages: makeMessages(primaryUrl),
    },
  });
  if (lastRes.ok || !RETRYABLE_OPENROUTER_CODES.has(lastRes.code)) return lastRes;

  // Attempt 2: single compact retry on transient 502/503/504/bad_parse/timeout (never spams on 429)
  const retryUrl = encodePhotoForAi(bmp, crop, 800);
  for (const fallbackModel of OPENROUTER_RETRY_MODELS) {
    await new Promise((r) => setTimeout(r, 700));
    lastRes = await callOpenAiCompatVision({
      url: OPENROUTER_API_URL,
      headers,
      timeoutMs: Math.min(timeoutMs, 7000),
      provider: "openrouter",
      payload: {
        model: fallbackModel,
        temperature: 0,
        max_tokens: 1024,
        messages: makeMessages(retryUrl),
      },
    });
    if (lastRes.ok || !RETRYABLE_OPENROUTER_CODES.has(lastRes.code)) return lastRes;
  }
  return lastRes;
}

// Unified AI entry point: tries active provider first, automatically fails over across available providers
// (built-in Cloudflare AI <-> saved BYOK Mistral/OpenRouter) on transient errors or quota/subscription blocks.
export async function recognizeSignWithAi(bmp, crop = null, opts = {}) {
  const primary = activeAiProvider();
  if (!primary) return { ok: false, provider: null, code: "no_key", detail: "", parsed: null };
  const run = (p) => {
    if (p === "cloudflare") return recognizeSignWithCloudflare(bmp, crop, opts);
    if (p === "mistral") return recognizeSignWithMistral(bmp, crop, opts);
    return recognizeSignWithOpenRouter(bmp, crop, opts);
  };

  const first = await run(primary);
  if (first.ok || !FAILOVER_CODES.has(first.code)) return first;
  // Preserve explicit OpenRouter privacy-block guidance if user intentionally selected OpenRouter without wanting silent masking
  if (primary === "openrouter" && first.code === "privacy_blocked") return first;

  const fallbacks = [];
  if (primary !== "cloudflare" && hasBuiltInAi()) fallbacks.push("cloudflare");
  if (primary !== "mistral" && getProviderApiKey("mistral").length >= 12) fallbacks.push("mistral");
  if (primary !== "openrouter" && getProviderApiKey("openrouter").length >= 12) fallbacks.push("openrouter");
  for (const fb of fallbacks) {
    const next = await run(fb);
    if (next.ok) return next;
  }
  return first;
}
