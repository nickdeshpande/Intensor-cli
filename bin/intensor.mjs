#!/usr/bin/env node

// cli/App.tsx
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import crypto7 from "node:crypto";

// server/llmHarness.ts
var STREAM_IDLE_MS = 12e4;
function guardIdle(res, idleMs = STREAM_IDLE_MS) {
  if (!res.body) return res;
  const reader = res.body.getReader();
  const body = new ReadableStream({
    async pull(ctrl) {
      let timer;
      try {
        const { done, value } = await Promise.race([
          reader.read(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Upstream stream stalled for ${Math.round(idleMs / 1e3)}s. Retry or switch model.`)), idleMs);
          })
        ]);
        if (done) ctrl.close();
        else ctrl.enqueue(value);
      } catch (err) {
        reader.cancel().catch(() => {
        });
        ctrl.error(err);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: (reason) => reader.cancel(reason)
  });
  return new Response(body, { status: res.status, headers: res.headers });
}
function mergeToolDelta(map, tc) {
  let idx = tc.index;
  if (idx === void 0) {
    const entries = [...map.entries()];
    const byId = tc.id ? entries.find(([, v]) => v.id === tc.id) : void 0;
    if (byId) idx = byId[0];
    else if (tc.id || tc.function?.name || map.size === 0) idx = map.size;
    else idx = entries[entries.length - 1][0];
  }
  const prev = map.get(idx) ?? { id: tc.id || `call_${Date.now()}_${idx}`, name: "", arguments: "" };
  if (tc.id) prev.id = tc.id;
  if (tc.function?.name) prev.name += tc.function.name;
  if (tc.function?.arguments) prev.arguments += tc.function.arguments;
  if (tc.extra_content) prev.extra_content = tc.extra_content;
  map.set(idx, prev);
}
function toAssistantToolCalls(calls) {
  return calls.map((tc) => ({
    id: tc.id,
    type: "function",
    function: { name: tc.name, arguments: tc.arguments || "{}" },
    ...tc.extra_content ? { extra_content: tc.extra_content } : {}
  }));
}
var GEMINI_KEYS = /* @__PURE__ */ new Set(["type", "description", "properties", "required", "items", "enum", "nullable", "anyOf", "format", "minimum", "maximum", "minItems", "maxItems"]);
function cleanSchema(node, gemini) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "$schema" || k === "$id") continue;
    if (gemini && !GEMINI_KEYS.has(k)) continue;
    if (k === "properties" && v && typeof v === "object") {
      out[k] = Object.fromEntries(Object.entries(v).map(([n, s]) => [n, cleanSchema(s, gemini)]));
    } else if (k === "items") out[k] = cleanSchema(v, gemini);
    else if (k === "anyOf" && Array.isArray(v)) out[k] = v.map((s) => cleanSchema(s, gemini));
    else if (gemini && k === "type" && Array.isArray(v)) {
      out.type = v.find((t) => t !== "null") ?? "string";
      if (v.includes("null")) out.nullable = true;
    } else if (gemini && k === "format" && v !== "enum" && v !== "date-time") continue;
    else out[k] = v;
  }
  return out;
}
function sanitizeTools(provider, tools2) {
  return tools2?.map((t) => ({
    ...t,
    function: {
      ...t.function,
      parameters: { type: "object", properties: {}, ...cleanSchema(t.function.parameters, provider === "gemini") }
    }
  }));
}
var isToolSchemaError = (body) => /tool|function|schema/i.test(body);
function selectRelevantSkills(skills, query, max = 8) {
  const words = new Set((query.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter((w) => !["this", "that", "with", "from", "have", "please", "only", "reply", "file", "code", "make", "what"].includes(w)));
  return skills.map((s) => {
    const name = s.name.toLowerCase();
    const desc = s.description.toLowerCase();
    let score = 0;
    for (const w of words) score += name.includes(w) ? 3 : desc.includes(w) ? 1 : 0;
    return { s, score };
  }).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score).slice(0, max).map((x) => x.s);
}
var MAX_SKILL_CHARS = 1e5;
function fitSkillText(text) {
  if (text.length <= MAX_SKILL_CHARS) return text;
  return `${text.slice(0, MAX_SKILL_CHARS)}

[Skill cut at ${MAX_SKILL_CHARS} of ${text.length} characters; the rest was not loaded.]`;
}
var skillKey = (v) => v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
function findSkillByName(skills, name) {
  const t = skillKey(name);
  if (!t) return void 0;
  return skills.find((s) => skillKey(s.name) === t) ?? skills.filter((s) => `-${skillKey(s.name)}-`.includes(`-${t}-`)).sort((a, b) => a.name.length - b.name.length)[0];
}
var USE_SKILL_TOOL = {
  type: "function",
  function: {
    name: "use_skill",
    description: "Load the instructions of an installed skill. Use only when the current request needs it, and stay within the scope of the request.",
    parameters: { type: "object", properties: { name: { type: "string", description: "Skill name" } }, required: ["name"] }
  }
};
var MAX_TOOL_RESULT_CHARS = 12e3;
var capToolResult = (name, text) => name === "use_skill" ? text : text.slice(0, MAX_TOOL_RESULT_CHARS);
var isDroppedConnection = (e) => e instanceof Error && /terminated|fetch failed|ECONNRESET|other side closed|socket hang up/i.test(`${e.message} ${String(e.cause ?? "")}`);
var isFilePath = (p) => p.length > 0 && p.length <= 255 && !/[\n\r\0]/.test(p);
var installWarnings = (output) => output.split("\n").filter((l) => /npm (warn|error).*(deprecated|vulnerab)|\d+ (\w+ )?(severity )?vulnerabilit/i.test(l) && !/\b0 vulnerabilities/.test(l)).slice(0, 8);
function namesSkill(query, key2) {
  if (key2.length < 4) return false;
  const name = key2.split("-").join("[\\s-]+");
  const text = query.toLowerCase();
  if (key2.includes("-") && new RegExp(`(?<![\\w+./-])${key2}(?![\\w/-]|\\.\\w)`).test(text)) return true;
  if (new RegExp(`(?<![\\w+-])${name}\\s+skill\\b`).test(text)) return true;
  for (const m of text.matchAll(/\b(?:use|using|apply|follow)\b([^.;:!?\n]{0,120})/g)) {
    if (/\b(don'?t|do not|never|without)\s+$/.test(text.slice(0, m.index))) continue;
    const items = m[1].split(/,|\band\b|\bor\b/);
    if (items.some((i) => new RegExp(`^\\s*(?:(?:the|my)\\s+)?${name}(?:\\s+(?:skills?|to|for)\\b.*)?\\s*$`).test(i))) return true;
  }
  return false;
}
function findRequestedSkills(skills, query) {
  const ambiguous = [];
  const found = [];
  const missing = [];
  for (const [, term] of query.matchAll(/(?:^|\s)\+([a-zA-Z][\w:.-]*)/g)) {
    const t = skillKey(term);
    const exact = skills.find((s) => skillKey(s.name) === t);
    const partial = exact ? [] : skills.filter((s) => `-${skillKey(s.name)}-`.includes(`-${t}-`));
    if (partial.length > 1) {
      ambiguous.push(`+${term}: ${partial.slice(0, 8).map((s) => `+${skillKey(s.name)}`).join(", ")}`);
      continue;
    }
    const hit = exact ?? partial[0];
    if (!hit) missing.push(term);
    else if (!found.includes(hit)) found.push(hit);
  }
  for (const s of skills) {
    if (!found.includes(s) && namesSkill(query, skillKey(s.name))) found.push(s);
  }
  return { found, missing, ambiguous };
}

// cli/App.tsx
import fs8 from "node:fs";
import path13 from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { Box, Static, Text, render, useApp, useInput } from "ink";

// cli/config.ts
import crypto3 from "node:crypto";
import fs3 from "node:fs";
import os from "node:os";
import path3 from "node:path";
import dotenv from "dotenv";

// server/cryptoAuth.ts
import crypto from "node:crypto";
import { generateSecret, generateURI, verifySync } from "otplib";
import QRCode from "qrcode";
function encryptVaultPayload(payload, key2) {
  if (key2.length !== 32) {
    throw new Error("Vault key must be 32 bytes");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key2, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
function decryptVaultPayload(envelope, key2) {
  if (key2.length !== 32) {
    throw new Error("Vault key must be 32 bytes");
  }
  if (!envelope || envelope.alg !== "aes-256-gcm" || envelope.v !== 1) {
    throw new Error("Unsupported vault envelope format");
  }
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key2, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString("utf8"));
}
function maskSecretValue(value) {
  if (!value) return "";
  if (value.length <= 8) return "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";
  return `${value.slice(0, 4)}\u2022\u2022\u2022\u2022${value.slice(-4)}`;
}

// server/ssrf.ts
import dns from "node:dns/promises";
import net from "node:net";
var CLOUD_METADATA_HOSTS = /* @__PURE__ */ new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data"
]);
var CLOUD_METADATA_IPS = /* @__PURE__ */ new Set([
  "169.254.169.254",
  "169.254.170.2",
  "169.254.169.253",
  "fd00:ec2::254",
  "100.100.100.200"
  // Alibaba Cloud metadata
]);
function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8) + n;
  }
  return value >>> 0;
}
function inCidr4(ip, base, bits) {
  const ipNum = ipv4ToInt(ip);
  const baseNum = ipv4ToInt(base);
  if (ipNum === null || baseNum === null) return false;
  const mask = bits === 0 ? 0 : 4294967295 << 32 - bits >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}
function normalizeIp(rawIp) {
  const trimmed = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (trimmed.startsWith("::ffff:")) {
    const tail = trimmed.slice(7);
    if (net.isIPv4(tail)) return tail;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return `${hi >> 8 & 255}.${hi & 255}.${lo >> 8 & 255}.${lo & 255}`;
    }
  }
  return trimmed;
}
function isCloudMetadataIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (CLOUD_METADATA_IPS.has(ip)) return true;
  if (ip.startsWith("fd00:ec2:")) return true;
  return false;
}
function isPrivateOrReservedIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (isCloudMetadataIp(ip)) return true;
  if (net.isIPv4(ip)) {
    return inCidr4(ip, "0.0.0.0", 8) || // Unspecified
    inCidr4(ip, "10.0.0.0", 8) || // RFC1918
    inCidr4(ip, "100.64.0.0", 10) || // Carrier-grade NAT
    inCidr4(ip, "127.0.0.0", 8) || // Loopback
    inCidr4(ip, "169.254.0.0", 16) || // Link-local / Metadata
    inCidr4(ip, "172.16.0.0", 12) || // RFC1918
    inCidr4(ip, "192.0.0.0", 24) || // IETF protocol assignments
    inCidr4(ip, "192.0.2.0", 24) || // TEST-NET-1
    inCidr4(ip, "192.168.0.0", 16) || // RFC1918
    inCidr4(ip, "198.18.0.0", 15) || // Benchmarking
    inCidr4(ip, "198.51.100.0", 24) || // TEST-NET-2
    inCidr4(ip, "203.0.113.0", 24) || // TEST-NET-3
    inCidr4(ip, "224.0.0.0", 4) || // Multicast
    inCidr4(ip, "240.0.0.0", 4);
  }
  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true;
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) return true;
    if (ip.startsWith("ff")) return true;
    return false;
  }
  return true;
}
async function validateOutboundUrl(rawUrl, options = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked URL protocol: ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new Error("URL hostname is required");
  }
  if (CLOUD_METADATA_HOSTS.has(hostname) || hostname.endsWith(".metadata.google.internal")) {
    throw new Error("Cloud metadata hostname is strictly blocked");
  }
  if (net.isIP(hostname) !== 0) {
    if (isCloudMetadataIp(hostname)) {
      throw new Error("Cloud metadata IP is strictly blocked");
    }
    if (!options.allowLocal && isPrivateOrReservedIp(hostname)) {
      throw new Error(`Private or loopback IP blocked: ${hostname}`);
    }
    return parsed;
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    if (!options.allowLocal) {
      throw new Error("Localhost access requires explicit opt-in");
    }
    return parsed;
  }
  const lookup = options.lookupFn ?? (async (h2) => {
    const results = await dns.lookup(h2, { all: true, verbatim: true });
    return results;
  });
  const addresses = await lookup(hostname);
  if (!addresses || addresses.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${hostname}`);
  }
  for (const record of addresses) {
    if (isCloudMetadataIp(record.address)) {
      throw new Error("Resolved IP points to cloud metadata service (blocked)");
    }
    if (!options.allowLocal && isPrivateOrReservedIp(record.address)) {
      throw new Error(`Resolved IP is private or reserved: ${record.address}`);
    }
  }
  return parsed;
}
async function safeFetch(url, init = {}) {
  const {
    allowLocal = false,
    timeoutMs = 15e3,
    maxRedirects = 5,
    lookupFn,
    signal: userSignal,
    ...fetchInit
  } = init;
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, Math.max(100, timeoutMs));
  const combinedSignal = userSignal ? AbortSignal.any([userSignal, controller.signal]) : controller.signal;
  try {
    let currentUrl = typeof url === "string" ? url : url.toString();
    let currentMethod = (fetchInit.method || "GET").toUpperCase();
    let currentBody = fetchInit.body;
    const currentHeaders = new Headers(fetchInit.headers);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const validated = await validateOutboundUrl(currentUrl, { allowLocal, lookupFn });
      const response = await fetch(validated.toString(), {
        ...fetchInit,
        method: currentMethod,
        body: currentBody,
        headers: currentHeaders,
        redirect: "manual",
        signal: combinedSignal
      });
      const isRedirect = response.status >= 300 && response.status < 400;
      const location = response.headers.get("location");
      if (!isRedirect || !location) {
        return response;
      }
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirect hops (${maxRedirects})`);
      }
      const nextUrl = new URL(location, validated).toString();
      if (new URL(nextUrl).origin !== validated.origin) {
        currentHeaders.delete("authorization");
        currentHeaders.delete("x-api-key");
        currentHeaders.delete("x-goog-api-key");
        currentHeaders.delete("cookie");
      }
      if (response.status === 303 || (response.status === 301 || response.status === 302) && currentMethod === "POST") {
        currentMethod = "GET";
        currentBody = void 0;
      }
      currentUrl = nextUrl;
    }
    throw new Error("Unexpected redirect loop termination");
  } finally {
    clearTimeout(timeoutHandle);
  }
}

// server/modelCatalog.ts
import path2 from "node:path";

// server/paths.ts
import fs from "node:fs";
import path from "node:path";
import crypto2 from "node:crypto";
var ROOT_DIR = path.resolve(".");
var DATA_DIR = path.resolve("./data");
var USERS_DIR = path.resolve("./data/users");
var AUTH_FILE = path.resolve("./data/auth.json");
var SECURITY_LOG_FILE = path.resolve("./data/security.log");
var VAULT_KEY_FILE = path.resolve("./data/.vault-key");
function resolveInside(baseDir, ...segments) {
  const normalizedBase = path.resolve(baseDir);
  for (const seg of segments) {
    if (typeof seg !== "string" || seg.includes("\0")) {
      throw new Error("Invalid path segment");
    }
  }
  const target = path.resolve(normalizedBase, ...segments);
  const prefix = normalizedBase.endsWith(path.sep) ? normalizedBase : normalizedBase + path.sep;
  if (target !== normalizedBase && !target.startsWith(prefix)) {
    throw new Error("Path traversal blocked");
  }
  return target;
}
function assertNoSymlink(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error("Symlinks are not permitted in workspace paths");
    }
  } catch (err) {
    if (err?.code === "ENOENT") {
      return;
    }
    throw err;
  }
}
function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 448 });
}
function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  assertNoSymlink(filePath);
  const tmpFile = path.join(dir, `.tmp-${crypto2.randomBytes(6).toString("hex")}.json`);
  const payload = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmpFile, payload, { encoding: "utf8", mode: 384 });
  try {
    fs.renameSync(tmpFile, filePath);
  } catch {
    fs.writeFileSync(filePath, payload, { encoding: "utf8", mode: 384 });
    try {
      fs.unlinkSync(tmpFile);
    } catch {
    }
  }
}
function readJsonFile(filePath) {
  try {
    assertNoSymlink(filePath);
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

// server/securityLog.ts
import fs2 from "node:fs";
var REDACTED_KEY_PATTERN = /(password|pin|secret|token|apikey|api_key|authorization|cookie|recovery|totp|key)/i;
function sanitizeDetails(input) {
  if (!input) return void 0;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (REDACTED_KEY_PATTERN.test(k)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      out[k] = v.replace(/[\r\n]+/g, " ").slice(0, 240);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else {
      out[k] = "[OBJECT]";
    }
  }
  return out;
}
function logSecurityEvent(event, level = "info", meta = {}) {
  try {
    ensureDir(DATA_DIR);
    assertNoSymlink(SECURITY_LOG_FILE);
    const entry = {
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      level,
      event: event.replace(/[\r\n]+/g, " ").slice(0, 100),
      actorId: meta.actorId?.slice(0, 64),
      ip: meta.ip?.replace(/[\r\n]+/g, " ").slice(0, 64),
      details: sanitizeDetails(meta.details)
    };
    fs2.appendFileSync(SECURITY_LOG_FILE, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 384 });
  } catch {
  }
}

// server/modelCatalog.ts
var CATALOG_META_FILE = path2.join(DATA_DIR, "catalog-meta.json");
var NEW_BADGE_TTL_MS = 14 * 24 * 60 * 60 * 1e3;
var NON_CHAT_PATTERNS = [
  /embed/i,
  /rerank/i,
  /nvclip/i,
  /\bclip\b/i,
  /guard/i,
  /safety/i,
  /detector/i,
  /starcoder/i,
  /ising/i,
  /decider/i,
  /gliner/i,
  /[-_/]pii\b|\bpii[-_/]/i,
  /riva/i,
  /whisper/i,
  /[-_/]tts\b|\btts[-_/]|^tts$/i,
  /[-_/]asr\b|\basr[-_/]|^asr$/i,
  /ocr/i,
  /[-_/]parse\b|\bparse[-_/]|^parse$/i,
  /diffusion/i,
  /flux/i,
  /sdxl/i,
  /cosmos-predict/i,
  /bionemo/i,
  /protein/i,
  /moderation/i,
  /dall-e/i,
  /imagen/i,
  /\bveo\b/i,
  /\bsora\b/i,
  /realtime/i,
  /\baqa\b/i,
  /text-to-image/i,
  /stable-diffusion/i,
  /audio-preview/i,
  /transcribe/i
];
function isNonChatModel(modelId) {
  const normalized = (modelId || "").toLowerCase();
  if (!normalized) return true;
  return NON_CHAT_PATTERNS.some((re) => re.test(normalized));
}
function isReasoningModel(modelId) {
  return /(^|\/)(o1|o3|o4|gpt-5)([-.]|$)/i.test(modelId || "");
}
function isNewWithinDays(firstSeenIso, nowMs = Date.now(), ttlMs = NEW_BADGE_TTL_MS) {
  const ts = Date.parse(firstSeenIso);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts >= 0 && nowMs - ts <= ttlMs;
}
var TokenBucketPacer = class {
  constructor(rpm = 40) {
    this.cooldownUntilMs = 0;
    this.capacity = rpm;
    this.refillPerMs = rpm / 6e4;
    this.tokens = rpm;
    this.lastRefillMs = Date.now();
  }
  refill(nowMs) {
    const elapsed = Math.max(0, nowMs - this.lastRefillMs);
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    this.lastRefillMs = nowMs;
  }
  canAcquire(nowMs = Date.now()) {
    if (nowMs < this.cooldownUntilMs) return false;
    this.refill(nowMs);
    return this.tokens >= 1;
  }
  acquire(nowMs = Date.now()) {
    if (nowMs < this.cooldownUntilMs) {
      return { ok: false, waitMs: this.cooldownUntilMs - nowMs };
    }
    this.refill(nowMs);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true, waitMs: 0 };
    }
    const waitMs = Math.ceil((1 - this.tokens) / this.refillPerMs);
    return { ok: false, waitMs };
  }
  applyRetryAfter(retryAfterHeader, nowMs = Date.now()) {
    if (!retryAfterHeader) {
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + 2e3);
      return;
    }
    const seconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + Math.min(seconds * 1e3, 6e4));
      return;
    }
    const parsedDate = Date.parse(retryAfterHeader);
    if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, Math.min(parsedDate, nowMs + 6e4));
    }
  }
};
var NvidiaKeyPool = class {
  constructor() {
    this.cursor = 0;
    this.pacers = /* @__PURE__ */ new Map();
  }
  getPacer(key2) {
    let pacer = this.pacers.get(key2);
    if (!pacer) {
      pacer = new TokenBucketPacer(40);
      this.pacers.set(key2, pacer);
    }
    return pacer;
  }
  selectOrder(keys) {
    const clean = keys.map((k) => k.trim()).filter(Boolean);
    if (clean.length === 0) return [];
    const start = this.cursor % clean.length;
    this.cursor = (this.cursor + 1) % clean.length;
    const rotated = [...clean.slice(start), ...clean.slice(0, start)];
    const ready = rotated.filter((k) => this.getPacer(k).canAcquire());
    const waiting = rotated.filter((k) => !this.getPacer(k).canAcquire());
    return [...ready, ...waiting];
  }
  async waitForSlot(key2, signal) {
    const pacer = this.getPacer(key2);
    const attempt = pacer.acquire();
    if (attempt.ok) return;
    const wait = Math.min(attempt.waitMs, 5e3);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, wait);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          return reject(signal.reason ?? new Error("Aborted"));
        }
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(signal.reason ?? new Error("Aborted"));
          },
          { once: true }
        );
      }
    });
    pacer.acquire();
  }
  markRetryAfter(key2, retryAfterHeader) {
    this.getPacer(key2).applyRetryAfter(retryAfterHeader);
  }
};
var nvidiaPool = new NvidiaKeyPool();

// server/chatStream.ts
function splitInlineThinkBlocks(rawText) {
  if (!rawText) return { content: "", reasoning: "" };
  const thinkParts = [];
  const cleaned = rawText.replace(/<think>([\s\S]*?)<\/think>/gi, (_match, inner) => {
    if (inner.trim()) thinkParts.push(inner.trim());
    return "";
  });
  const unclosedIdx = cleaned.toLowerCase().indexOf("<think>");
  if (unclosedIdx >= 0) {
    const tail = cleaned.slice(unclosedIdx + 7).trim();
    if (tail) thinkParts.push(tail);
    return {
      content: cleaned.slice(0, unclosedIdx).trim(),
      reasoning: thinkParts.join("\n\n")
    };
  }
  return {
    content: cleaned.trim(),
    reasoning: thinkParts.join("\n\n")
  };
}
function finalizeAssistantOutput(content, reasoning) {
  const split = splitInlineThinkBlocks(content);
  const mergedReasoning = [reasoning.trim(), split.reasoning.trim()].filter(Boolean).join("\n\n");
  if (!split.content.trim() && mergedReasoning) {
    return {
      content: mergedReasoning,
      reasoning: mergedReasoning,
      promotedReasoning: true
    };
  }
  return {
    content: split.content,
    reasoning: mergedReasoning,
    promotedReasoning: false
  };
}
function buildOpenAiCompatParams(input) {
  const body = {
    model: input.model,
    messages: input.messages,
    stream: input.stream
  };
  const maxTok = input.maxTokens ?? 4096;
  if (isReasoningModel(input.model)) {
    body.max_completion_tokens = maxTok;
    if (input.effort) {
      body.reasoning_effort = input.effort === "med" ? "medium" : input.effort;
    }
  } else {
    body.max_tokens = maxTok;
    if (typeof input.temperature === "number") {
      body.temperature = input.temperature;
    }
  }
  if (/glm-5/i.test(input.model)) {
    body.chat_template_kwargs = { clear_thinking: true };
    if (input.effort) body.reasoning_effort = input.effort === "low" ? "low" : "high";
  }
  if (input.tools && input.tools.length > 0) {
    body.tools = input.tools;
  }
  return body;
}

// server/usage.ts
var USAGE_FILE = resolveInside(DATA_DIR, "usage.json");
var DEFAULT_RATES = {
  nvidia: { inputPer1M: 0, outputPer1M: 0 },
  huggingface: { inputPer1M: 0, outputPer1M: 0 },
  gemini: { inputPer1M: 0.35, outputPer1M: 1.05 },
  openai: { inputPer1M: 2.5, outputPer1M: 10 },
  anthropic: { inputPer1M: 3, outputPer1M: 15 },
  custom: { inputPer1M: 0, outputPer1M: 0 }
};
function resolveRate(rates, provider, model) {
  const exactKey = `${provider}:${model}`;
  if (rates[exactKey]) return rates[exactKey];
  if (rates[provider]) return rates[provider];
  return DEFAULT_RATES[provider] ?? { inputPer1M: 0, outputPer1M: 0 };
}
function calculateCostUsd(rates, provider, model, inputTokens, outputTokens) {
  const r = resolveRate(rates, provider, model);
  const cost = Math.max(0, inputTokens) / 1e6 * r.inputPer1M + Math.max(0, outputTokens) / 1e6 * r.outputPer1M;
  return Number(cost.toFixed(6));
}

// cli/config.ts
var CLI_VERSION = "4.0.0";
var CLI_FETCH_TIMEOUT_MS = 18e4;
function getCliHomeDir() {
  return process.env.INTENSOR_HOME?.trim() ? path3.resolve(process.env.INTENSOR_HOME.trim()) : path3.join(os.homedir(), ".intensor");
}
function getCliConfigPath() {
  return path3.join(getCliHomeDir(), "config.json");
}
function getCliVaultKeyPath() {
  return path3.join(getCliHomeDir(), ".vault-key");
}
function getCliCatalogMetaPath() {
  return path3.join(getCliHomeDir(), "catalog-meta.json");
}
function getCliMcpConfigPath() {
  return path3.join(getCliHomeDir(), "mcp.json");
}
function getCliPluginsDir() {
  return path3.join(getCliHomeDir(), "plugins");
}
function ensureCliDir(dirPath) {
  fs3.mkdirSync(dirPath, { recursive: true, mode: 448 });
}
function writeCliJsonAtomic(filePath, data, mode = 384) {
  const dir = path3.dirname(filePath);
  ensureCliDir(dir);
  const tmp = path3.join(dir, `.tmp-${crypto3.randomBytes(6).toString("hex")}.json`);
  const payload = JSON.stringify(data, null, 2) + "\n";
  fs3.writeFileSync(tmp, payload, { encoding: "utf8", mode });
  try {
    fs3.renameSync(tmp, filePath);
  } catch {
    fs3.writeFileSync(filePath, payload, { encoding: "utf8", mode });
    try {
      fs3.unlinkSync(tmp);
    } catch {
    }
  }
  try {
    fs3.chmodSync(filePath, mode);
  } catch {
  }
}
function readCliJson(filePath) {
  try {
    if (!fs3.existsSync(filePath)) return null;
    const stat = fs3.lstatSync(filePath);
    if (stat.isSymbolicLink()) return null;
    return JSON.parse(fs3.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}
function getOrCreateCliVaultKey() {
  const keyPath = getCliVaultKeyPath();
  ensureCliDir(path3.dirname(keyPath));
  try {
    if (fs3.existsSync(keyPath)) {
      const hex = fs3.readFileSync(keyPath, "utf8").trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, "hex");
      }
    }
  } catch {
  }
  const key2 = crypto3.randomBytes(32);
  fs3.writeFileSync(keyPath, key2.toString("hex") + "\n", { encoding: "utf8", mode: 384 });
  try {
    fs3.chmodSync(keyPath, 384);
  } catch {
  }
  return key2;
}
function loadCliConfig() {
  const existing = readCliJson(getCliConfigPath());
  return existing && typeof existing === "object" ? { ...existing, version: 1 } : { version: 1 };
}
function saveCliConfig(config) {
  const next = {
    ...config,
    version: 1,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  writeCliJsonAtomic(getCliConfigPath(), next, 384);
}
function encryptCliWpCreds(creds) {
  const key2 = getOrCreateCliVaultKey();
  return encryptVaultPayload(
    {
      url: creds.url.trim().replace(/\/+$/, ""),
      username: creds.username.trim(),
      appPassword: creds.appPassword.trim(),
      allowLocal: Boolean(creds.allowLocal)
    },
    key2
  );
}
function decryptCliWpCreds(config) {
  const cfg = config ?? loadCliConfig();
  if (!cfg.wpBridgeEnc) return null;
  try {
    const key2 = getOrCreateCliVaultKey();
    const creds = decryptVaultPayload(cfg.wpBridgeEnc, key2);
    if (!creds?.url || !creds?.username || !creds?.appPassword) return null;
    return creds;
  } catch {
    return null;
  }
}
function loadDotEnvFallback(cwd = process.cwd(), installDir2) {
  const merged = {};
  const candidates = [
    ...installDir2 ? [path3.join(installDir2, ".env"), path3.join(installDir2, ".env.local")] : [],
    path3.join(cwd, ".env"),
    path3.join(cwd, ".env.local")
  ];
  for (const envPath of candidates) {
    try {
      if (fs3.existsSync(envPath) && !fs3.lstatSync(envPath).isSymbolicLink()) {
        const parsed = dotenv.parse(fs3.readFileSync(envPath, "utf8"));
        Object.assign(merged, parsed);
      }
    } catch {
    }
  }
  return merged;
}
function resolveCliCredentials(config, cwd = process.cwd(), installDir2) {
  const cfg = config ?? loadCliConfig();
  const fileEnv = loadDotEnvFallback(cwd, installDir2);
  const env = (name) => {
    const val = process.env[name]?.trim() || fileEnv[name]?.trim();
    return val || void 0;
  };
  const envNvidia = [
    env("NVIDIA_API_KEY"),
    env("NVIDIA_API_KEY_2"),
    env("NVIDIA_API_KEY_3")
  ].filter((v) => Boolean(v));
  const cfgNvidia = Array.isArray(cfg.nvidiaKeys) ? cfg.nvidiaKeys.map((k) => k.trim()).filter(Boolean) : [];
  const mergedNvidia = Array.from(/* @__PURE__ */ new Set([...cfgNvidia, ...envNvidia]));
  const allowLocalRaw = env("CUSTOM_LLM_ALLOW_LOCAL");
  return {
    nvidiaKeys: mergedNvidia,
    hfApiKey: cfg.hfApiKey?.trim() || env("HF_TOKEN") || env("HF_API_KEY") || env("HUGGINGFACE_API_KEY"),
    openaiApiKey: cfg.openaiApiKey?.trim() || env("OPENAI_API_KEY"),
    anthropicApiKey: cfg.anthropicApiKey?.trim() || env("ANTHROPIC_API_KEY"),
    geminiApiKey: cfg.geminiApiKey?.trim() || env("GEMINI_API_KEY"),
    customLlmUrl: cfg.customLlmUrl?.trim() || env("CUSTOM_LLM_URL"),
    customLlmApiKey: cfg.customLlmApiKey?.trim() || env("CUSTOM_LLM_API_KEY"),
    customLlmModel: cfg.customLlmModel?.trim() || env("CUSTOM_LLM_MODEL"),
    customLlmAllowLocal: typeof cfg.customLlmAllowLocal === "boolean" ? cfg.customLlmAllowLocal : allowLocalRaw === "true" || allowLocalRaw === "1"
  };
}
function getCliConfiguredProviders(creds) {
  const out = [];
  if (creds.nvidiaKeys.length > 0) out.push("nvidia");
  if (creds.hfApiKey) out.push("huggingface");
  if (creds.openaiApiKey) out.push("openai");
  if (creds.anthropicApiKey) out.push("anthropic");
  if (creds.geminiApiKey) out.push("gemini");
  if (creds.customLlmUrl) out.push("custom");
  return out;
}
function formatKeysSummary(creds) {
  const lines = [];
  lines.push(
    `nvidia    : ${creds.nvidiaKeys.length > 0 ? `${creds.nvidiaKeys.length} key(s) (${creds.nvidiaKeys.map((k) => maskSecretValue(k)).join(", ")})` : "not configured"}`
  );
  lines.push(`huggingface: ${creds.hfApiKey ? maskSecretValue(creds.hfApiKey) : "not configured"}`);
  lines.push(`openai    : ${creds.openaiApiKey ? maskSecretValue(creds.openaiApiKey) : "not configured"}`);
  lines.push(`anthropic : ${creds.anthropicApiKey ? maskSecretValue(creds.anthropicApiKey) : "not configured"}`);
  lines.push(`gemini    : ${creds.geminiApiKey ? maskSecretValue(creds.geminiApiKey) : "not configured"}`);
  lines.push(
    `custom    : ${creds.customLlmUrl ? `${creds.customLlmUrl}${creds.customLlmApiKey ? ` (${maskSecretValue(creds.customLlmApiKey)})` : ""}${creds.customLlmAllowLocal ? " [local ok]" : ""}` : "not configured"}`
  );
  return lines;
}
function prettifyModelName(id) {
  const leaf = id.includes("/") ? id.split("/").slice(-1)[0] : id;
  return leaf.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).trim();
}
function loadCliCatalogMeta() {
  const raw = readCliJson(getCliCatalogMetaPath());
  if (raw && typeof raw === "object") {
    return {
      version: 1,
      firstSeen: raw.firstSeen ?? {},
      custom: Array.isArray(raw.custom) ? raw.custom : [],
      pruned: raw.pruned ?? {},
      lastSyncedAt: raw.lastSyncedAt ?? null
    };
  }
  return { version: 1, firstSeen: {}, custom: [], pruned: {}, lastSyncedAt: null };
}
function saveCliCatalogMeta(meta) {
  writeCliJsonAtomic(getCliCatalogMetaPath(), meta, 384);
}
function addCliCustomModel(provider, id) {
  const meta = loadCliCatalogMeta();
  const cleanId = id.trim();
  const key2 = `${provider}:${cleanId}`;
  delete meta.pruned[key2];
  if (!meta.firstSeen[key2]) meta.firstSeen[key2] = (/* @__PURE__ */ new Date()).toISOString();
  meta.custom = [
    { id: cleanId, name: prettifyModelName(cleanId), provider, addedAt: (/* @__PURE__ */ new Date()).toISOString() },
    ...meta.custom.filter((c) => !(c.provider === provider && c.id === cleanId))
  ];
  saveCliCatalogMeta(meta);
  return meta;
}
function combinedAbortSignal(userSignal, timeoutMs = CLI_FETCH_TIMEOUT_MS) {
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => {
    timeoutCtrl.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);
  const signal = userSignal ? AbortSignal.any([userSignal, timeoutCtrl.signal]) : timeoutCtrl.signal;
  return { signal, cleanup: () => clearTimeout(timer) };
}
async function fetchModelsForProvider(provider, creds, signal) {
  const { signal: combined, cleanup } = combinedAbortSignal(signal, CLI_FETCH_TIMEOUT_MS);
  try {
    if (provider === "nvidia") {
      const keys = nvidiaPool.selectOrder(creds.nvidiaKeys);
      for (const key2 of keys) {
        try {
          await nvidiaPool.waitForSlot(key2, combined);
          const res = await safeFetch("https://integrate.api.nvidia.com/v1/models", {
            method: "GET",
            allowLocal: false,
            timeoutMs: CLI_FETCH_TIMEOUT_MS,
            signal: combined,
            headers: { Authorization: `Bearer ${key2}` }
          });
          if (res.status === 429) {
            nvidiaPool.markRetryAfter(key2, res.headers.get("retry-after"));
            continue;
          }
          if (!res.ok) continue;
          const json = await res.json();
          return (json.data ?? []).map((m) => m.id?.trim() || "").filter((id) => id && !isNonChatModel(id)).map((id) => ({ id, name: prettifyModelName(id) }));
        } catch (err) {
          if (combined.aborted) throw err;
          continue;
        }
      }
      return [];
    }
    if (provider === "huggingface" && creds.hfApiKey) {
      try {
        const whoami = await safeFetch("https://huggingface.co/api/whoami-v2", {
          method: "GET",
          allowLocal: false,
          timeoutMs: 8e3,
          signal,
          headers: { Authorization: `Bearer ${creds.hfApiKey}` }
        });
        if (!whoami.ok) return [];
      } catch {
        return [];
      }
      const res = await safeFetch("https://router.huggingface.co/v1/models", {
        method: "GET",
        allowLocal: false,
        timeoutMs: CLI_FETCH_TIMEOUT_MS,
        signal: combined,
        headers: { Authorization: `Bearer ${creds.hfApiKey}` }
      });
      if (!res.ok) return [];
      const json = await res.json();
      return (json.data ?? []).map((m) => m.id?.trim() || "").filter((id) => id && !isNonChatModel(id)).slice(0, 60).map((id) => ({ id, name: prettifyModelName(id) }));
    }
    if (provider === "openai" && creds.openaiApiKey) {
      const res = await safeFetch("https://api.openai.com/v1/models", {
        method: "GET",
        allowLocal: false,
        timeoutMs: CLI_FETCH_TIMEOUT_MS,
        signal: combined,
        headers: { Authorization: `Bearer ${creds.openaiApiKey}` }
      });
      if (!res.ok) return [];
      const json = await res.json();
      return (json.data ?? []).map((m) => m.id?.trim() || "").filter((id) => id && !isNonChatModel(id)).map((id) => ({ id, name: prettifyModelName(id) }));
    }
    if (provider === "anthropic" && creds.anthropicApiKey) {
      const res = await safeFetch("https://api.anthropic.com/v1/models", {
        method: "GET",
        allowLocal: false,
        timeoutMs: CLI_FETCH_TIMEOUT_MS,
        signal: combined,
        headers: {
          "x-api-key": creds.anthropicApiKey,
          "anthropic-version": "2023-06-01"
        }
      });
      if (!res.ok) return [];
      const json = await res.json();
      return (json.data ?? []).map((m) => ({
        id: m.id?.trim() || "",
        name: m.display_name?.trim() || prettifyModelName(m.id || "")
      })).filter((m) => m.id && !isNonChatModel(m.id));
    }
    if (provider === "gemini" && creds.geminiApiKey) {
      const res = await safeFetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(creds.geminiApiKey)}`,
        {
          method: "GET",
          allowLocal: false,
          timeoutMs: CLI_FETCH_TIMEOUT_MS,
          signal: combined
        }
      );
      if (!res.ok) return [];
      const json = await res.json();
      return (json.models ?? []).filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent")).map((m) => {
        const rawId = (m.name || "").replace(/^models\//, "").trim();
        return { id: rawId, name: m.displayName?.trim() || prettifyModelName(rawId) };
      }).filter((m) => m.id && !isNonChatModel(m.id));
    }
    if (provider === "custom" && creds.customLlmUrl) {
      const cleanBase = creds.customLlmUrl.trim().replace(/\/+$/, "");
      const endpoint = cleanBase.endsWith("/models") ? cleanBase : cleanBase.endsWith("/v1") ? `${cleanBase}/models` : `${cleanBase}/v1/models`;
      const headers = {};
      if (creds.customLlmApiKey?.trim()) headers.Authorization = `Bearer ${creds.customLlmApiKey.trim()}`;
      const res = await safeFetch(endpoint, {
        method: "GET",
        allowLocal: Boolean(creds.customLlmAllowLocal),
        timeoutMs: CLI_FETCH_TIMEOUT_MS,
        signal: combined,
        headers
      });
      if (!res.ok) return [];
      const json = await res.json();
      return (json.data ?? []).map((m) => m.id?.trim() || "").filter((id) => id && !isNonChatModel(id)).map((id) => ({ id, name: prettifyModelName(id) }));
    }
    return [];
  } finally {
    cleanup();
  }
}
async function syncCliModels(creds, signal) {
  const meta = loadCliCatalogMeta();
  const providers = getCliConfiguredProviders(creds);
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const nowMs = Date.now();
  const errors = {};
  const collected = [];
  const seen = /* @__PURE__ */ new Set();
  const addEntry = (provider, id, name, isCustom) => {
    const key2 = `${provider}:${id}`;
    if (seen.has(key2)) return;
    if (!isCustom && meta.pruned[key2]) return;
    seen.add(key2);
    if (!meta.firstSeen[key2]) meta.firstSeen[key2] = nowIso;
    const firstSeenAt = meta.firstSeen[key2];
    collected.push({
      id,
      name,
      provider,
      isNew: isNewWithinDays(firstSeenAt, nowMs),
      isCustom,
      firstSeenAt
    });
  };
  await Promise.all(
    providers.map(async (provider) => {
      try {
        const rows = await fetchModelsForProvider(provider, creds, signal);
        for (const r of rows) addEntry(provider, r.id, r.name, false);
        if (provider === "custom" && rows.length === 0 && creds.customLlmModel) {
          addEntry("custom", creds.customLlmModel, creds.customLlmModel, true);
        }
      } catch (err) {
        errors[provider] = err instanceof Error ? err.message : "Sync failed";
      }
    })
  );
  for (const c of meta.custom) {
    if (!providers.includes(c.provider) && c.provider !== "custom") continue;
    addEntry(c.provider, c.id, c.name, true);
  }
  const cliModelRank = (id) => {
    const low = (id || "").toLowerCase();
    const preferred = [
      "nvidia/nemotron-3.5-super-vl-120b-a12b",
      "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
      "poolside/laguna-xs-2.1",
      "nvidia/nemotron-3.5-lightning-30b-a3b",
      "qwen/qwen4-35b-a3b",
      "thinkingmachines/inkling-2-small"
    ];
    const idx = preferred.indexOf(low);
    if (idx >= 0) return idx;
    if (/(gemma-3-|cosmos-reason|nemotron-3-ultra)/.test(low)) return 99;
    return 20;
  };
  collected.sort((a, b) => {
    const rDiff = cliModelRank(a.id) - cliModelRank(b.id);
    if (rDiff !== 0) return rDiff;
    if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
    if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
    return a.id.localeCompare(b.id);
  });
  meta.lastSyncedAt = nowIso;
  saveCliCatalogMeta(meta);
  return { models: collected, errors, syncedAt: nowIso };
}
function parsePromptToolCalls(text) {
  const toolCalls = [];
  let idx = 0;
  const cleanedText = text.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (_m, inner) => {
    try {
      const parsed = JSON.parse(inner);
      if (parsed?.name) {
        toolCalls.push({
          id: `prompt_tc_${Date.now()}_${idx++}`,
          name: String(parsed.name),
          arguments: JSON.stringify(parsed.arguments ?? {})
        });
        return "";
      }
    } catch {
    }
    return _m;
  }).trim();
  return { cleanedText, toolCalls };
}
async function consumeOpenAiResponse(res, onContent, onReasoning, onActivity) {
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("text/event-stream")) {
    const json = await res.json();
    const msg = json.choices?.[0]?.message;
    const content2 = msg?.content || "";
    const reasoning2 = msg?.reasoning_content || msg?.reasoning || "";
    if (reasoning2) onReasoning(reasoning2);
    if (content2) onContent(content2);
    const toolCalls = (msg?.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `call_${i}`,
      name: tc.function?.name || "",
      arguments: tc.function?.arguments || "{}"
    })).filter((tc) => tc.name);
    return {
      content: content2,
      reasoning: reasoning2,
      toolCalls,
      inputTokens: json.usage?.prompt_tokens,
      outputTokens: json.usage?.completion_tokens
    };
  }
  const reader = res.body?.getReader();
  if (!reader) return { content: "", reasoning: "", toolCalls: [] };
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let inputTokens;
  let outputTokens;
  const tcMap = /* @__PURE__ */ new Map();
  let finishReason;
  let ended = false;
  while (!ended) {
    const { done, value } = await reader.read();
    ended = done;
    buffer += done ? "\n" : decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let streamError = "";
      try {
        const parsed = JSON.parse(data);
        if (parsed.usage?.prompt_tokens) inputTokens = parsed.usage.prompt_tokens;
        if (parsed.usage?.completion_tokens) outputTokens = parsed.usage.completion_tokens;
        if (parsed.error) streamError = parsed.error.message || JSON.stringify(parsed.error);
        finishReason = parsed.choices?.[0]?.finish_reason || finishReason;
        const delta = parsed.choices?.[0]?.delta;
        if (!delta) {
          if (streamError) throw new SyntaxError(streamError);
          continue;
        }
        const rText = delta.reasoning_content ?? delta.reasoning;
        if (typeof rText === "string" && rText.length > 0) {
          reasoning += rText;
          onReasoning(rText);
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          content += delta.content;
          onContent(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            mergeToolDelta(tcMap, tc);
            onActivity?.((tc.function?.arguments || tc.function?.name || "").length);
          }
        }
      } catch {
      }
      if (streamError) throw new Error(`Provider stream error: ${streamError.slice(0, 220)}`);
    }
  }
  return {
    content,
    reasoning,
    toolCalls: Array.from(tcMap.values()).filter((tc) => tc.name),
    inputTokens,
    outputTokens,
    finishReason
  };
}
function estimateTokensFromText(text) {
  return Math.max(1, Math.ceil((text || "").length / 4));
}
async function runCliChatStream(input) {
  const startedAt = Date.now();
  const cb = input.callbacks ?? {};
  const rates = { ...DEFAULT_RATES, ...input.customRates ?? {} };
  let totalContent = "";
  let totalReasoning = "";
  let usageInput = 0;
  let usageOutput = 0;
  let stepsUsed = 0;
  const inputChars = input.systemPrompt.length + input.messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
  const emitContent = (d) => {
    totalContent += d;
    cb.onContent?.(d);
  };
  const emitReasoning = (d) => {
    totalReasoning += d;
    cb.onReasoning?.(d);
  };
  const makeResult = (aborted) => {
    const finalized = finalizeAssistantOutput(totalContent, totalReasoning);
    const inTok = usageInput > 0 ? usageInput : estimateTokensFromText("x".repeat(inputChars));
    const outTok = usageOutput > 0 ? usageOutput : estimateTokensFromText(finalized.content + finalized.reasoning);
    const costUsd = calculateCostUsd(rates, input.provider, input.model, inTok, outTok);
    return {
      ...finalized,
      inputTokens: inTok,
      outputTokens: outTok,
      costUsd,
      latencyMs: Date.now() - startedAt,
      stepsUsed,
      aborted
    };
  };
  const throwIfAborted = () => {
    if (input.signal.aborted) {
      const err = new Error("Request cancelled");
      err.name = "AbortError";
      throw err;
    }
  };
  if (input.provider === "anthropic") {
    const apiKey = input.creds.anthropicApiKey?.trim();
    if (!apiKey) throw new Error("Anthropic API key is not configured. Use /keys or .env.");
    cb.onMeta?.({ provider: "anthropic", model: input.model });
    const conv = input.messages.filter((m) => m.role === "user" || m.role === "assistant").map((m) => ({ role: m.role, content: m.content }));
    const anthropicTools = (input.tools ?? []).map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters
    }));
    let activeAnthropicTools = anthropicTools.length > 0 ? anthropicTools : void 0;
    let endedOnTool2 = false;
    for (let step = 1; step <= 25; step++) {
      throwIfAborted();
      stepsUsed = step;
      const { signal, cleanup } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
      let res;
      try {
        res = await safeFetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          allowLocal: false,
          timeoutMs: CLI_FETCH_TIMEOUT_MS,
          signal,
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01"
          },
          body: JSON.stringify({
            model: input.model,
            max_tokens: input.maxTokens ?? 16384,
            stream: true,
            ...input.systemPrompt.trim() ? { system: input.systemPrompt.trim() } : {},
            ...activeAnthropicTools ? { tools: activeAnthropicTools } : {},
            messages: conv
          })
        });
      } finally {
        cleanup();
      }
      if ((res.status === 400 || res.status === 422) && activeAnthropicTools) {
        cb.onWarning?.("Anthropic rejected tool schemas; retrying without tools.");
        activeAnthropicTools = void 0;
        step -= 1;
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Anthropic error (${res.status}): ${text.slice(0, 220)}`);
      }
      const reader = guardIdle(res).body?.getReader();
      let stepText = "";
      const toolUses = [];
      let currentBlockIdx = -1;
      const blockToToolIdx = /* @__PURE__ */ new Map();
      if (reader) {
        const decoder = new TextDecoder();
        let buf = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === "[DONE]") continue;
            try {
              const ev = JSON.parse(raw);
              if (ev.type === "message_start" && ev.message?.usage?.input_tokens) {
                usageInput += ev.message.usage.input_tokens;
              }
              if (ev.type === "message_delta" && ev.usage?.output_tokens) {
                usageOutput += ev.usage.output_tokens;
              }
              if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
                currentBlockIdx = ev.index ?? toolUses.length;
                blockToToolIdx.set(currentBlockIdx, toolUses.length);
                toolUses.push({
                  id: ev.content_block.id || `tool_${toolUses.length}`,
                  name: ev.content_block.name || "",
                  inputJson: ""
                });
              } else if (ev.type === "content_block_delta") {
                if (ev.delta?.type === "thinking_delta" && ev.delta.thinking) {
                  emitReasoning(ev.delta.thinking);
                } else if (ev.delta?.type === "text_delta" && ev.delta.text) {
                  stepText += ev.delta.text;
                  emitContent(ev.delta.text);
                } else if (ev.delta?.type === "input_json_delta" && ev.delta.partial_json) {
                  const idx = blockToToolIdx.get(ev.index ?? currentBlockIdx);
                  if (idx !== void 0 && toolUses[idx]) {
                    toolUses[idx].inputJson += ev.delta.partial_json;
                  }
                }
              }
            } catch {
            }
          }
        }
      }
      if (toolUses.length === 0 || !input.executeTool) {
        endedOnTool2 = false;
        break;
      }
      endedOnTool2 = true;
      const assistantBlocks = [];
      if (stepText) assistantBlocks.push({ type: "text", text: stepText });
      const toolResults = [];
      for (const tu of toolUses) {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tu.inputJson || "{}");
        } catch {
          parsedArgs = {};
        }
        assistantBlocks.push({ type: "tool_use", id: tu.id, name: tu.name, input: parsedArgs });
        cb.onToolStart?.({ name: tu.name, args: parsedArgs, step });
        const tStart = Date.now();
        const { signal: tSignal, cleanup: tClean } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
        let resultText = "";
        try {
          resultText = await input.executeTool(tu.name, parsedArgs, tSignal);
        } catch (err) {
          throwIfAborted();
          resultText = JSON.stringify({ error: err instanceof Error ? err.message : "Tool failed" });
        } finally {
          tClean();
        }
        cb.onToolDone?.({
          name: tu.name,
          step,
          durationMs: Date.now() - tStart,
          preview: resultText.slice(0, 140)
        });
        toolResults.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: capToolResult(tu.name, resultText)
        });
      }
      conv.push({ role: "assistant", content: assistantBlocks });
      conv.push({ role: "user", content: toolResults });
    }
    if (endedOnTool2) {
      throwIfAborted();
      conv.push({ role: "user", content: "Synthesize a complete final answer using the tool results above." });
      const { signal, cleanup } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
      try {
        const res = await safeFetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          allowLocal: false,
          timeoutMs: CLI_FETCH_TIMEOUT_MS,
          signal,
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01"
          },
          body: JSON.stringify({
            model: input.model,
            max_tokens: input.maxTokens ?? 16384,
            stream: false,
            ...input.systemPrompt.trim() ? { system: input.systemPrompt.trim() } : {},
            messages: conv
          })
        });
        if (res.ok) {
          const json = await res.json();
          for (const b of json.content ?? []) {
            if (b.type === "text" && b.text) emitContent(b.text);
          }
        }
      } finally {
        cleanup();
      }
    }
    return makeResult(false);
  }
  let endpoint = "";
  let keys = [];
  let allowLocal = false;
  if (input.provider === "nvidia") {
    if (input.creds.nvidiaKeys.length === 0) throw new Error("No NVIDIA API key configured. Use /keys or .env.");
    endpoint = "https://integrate.api.nvidia.com/v1/chat/completions";
    keys = nvidiaPool.selectOrder(input.creds.nvidiaKeys).map((key2, idx) => ({ key: key2, slot: idx + 1 }));
  } else if (input.provider === "huggingface") {
    if (!input.creds.hfApiKey) throw new Error("Hugging Face token is not configured. Use /keys set huggingface <token> or .env.");
    endpoint = "https://router.huggingface.co/v1/chat/completions";
    keys = [{ key: input.creds.hfApiKey, slot: 1 }];
  } else if (input.provider === "openai") {
    if (!input.creds.openaiApiKey) throw new Error("OpenAI API key is not configured. Use /keys or .env.");
    endpoint = "https://api.openai.com/v1/chat/completions";
    keys = [{ key: input.creds.openaiApiKey, slot: 1 }];
  } else if (input.provider === "gemini") {
    const apiKey = input.creds.geminiApiKey?.trim();
    if (!apiKey) throw new Error("Google Gemini API key is not configured. Use /keys or .env.");
    endpoint = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
    keys = [{ key: apiKey, slot: 1 }];
  } else {
    const base = input.creds.customLlmUrl?.trim();
    if (!base) throw new Error("Custom LLM URL is not configured. Use /keys or .env.");
    const norm = base.replace(/\/+$/, "");
    endpoint = norm.endsWith("/chat/completions") ? norm : norm.endsWith("/v1") ? `${norm}/chat/completions` : `${norm}/v1/chat/completions`;
    allowLocal = Boolean(input.creds.customLlmAllowLocal);
    keys = [{ key: input.creds.customLlmApiKey?.trim() || "", slot: 1 }];
  }
  const conversation = [];
  if (input.systemPrompt.trim()) {
    conversation.push({ role: "system", content: input.systemPrompt.trim() });
  }
  for (const m of input.messages) {
    if (m.role === "tool") {
      conversation.push({ role: "tool", tool_call_id: m.tool_call_id || "tool_0", content: m.content });
    } else if (m.tool_calls && m.tool_calls.length > 0) {
      conversation.push({ role: "assistant", content: m.content || "", tool_calls: m.tool_calls });
    } else if (m.images && m.images.length > 0 && m.role === "user") {
      const supportsVision = /(vl|omni|vision|gemini|gpt-4o|gpt-5|claude|llava|pixtral|qwen2\.5-vl|qwen3-vl)/i.test(input.model);
      if (supportsVision) {
        const parts = [{ type: "text", text: m.content }];
        for (const img of m.images) {
          parts.push({ type: "image_url", image_url: { url: img.dataUrl } });
        }
        conversation.push({ role: "user", content: parts });
      } else {
        cb.onWarning?.(`Model ${input.model} is text-only; image attachment omitted. Switch to a vision model (e.g. nemotron-3.5-super-vl or nemotron-3-nano-omni) to inspect screenshots.`);
        conversation.push({ role: "user", content: m.content });
      }
    } else {
      conversation.push({ role: m.role, content: m.content });
    }
  }
  let activeTools = input.tools && input.tools.length > 0 ? input.tools : void 0;
  let promptToolFallback = false;
  let useStreaming = true;
  let endedOnTool = false;
  let retries = 0;
  const callOnce = async (allowTools) => {
    let lastErr = null;
    for (const candidate of keys) {
      throwIfAborted();
      if (input.provider === "nvidia") {
        await nvidiaPool.waitForSlot(candidate.key, input.signal);
        cb.onMeta?.({ provider: input.provider, model: input.model, keySlot: candidate.slot });
      } else {
        cb.onMeta?.({ provider: input.provider, model: input.model });
      }
      const headers = { "Content-Type": "application/json" };
      if (candidate.key) headers.Authorization = `Bearer ${candidate.key}`;
      const estChars = conversation.reduce((sum, rawMsg) => {
        const m = rawMsg && typeof rawMsg === "object" ? rawMsg : {};
        const content = m.content;
        return sum + (typeof content === "string" ? content.length : JSON.stringify(content ?? "").length);
      }, 0);
      if (estChars > 18e4 && conversation.length > 10) {
        const firstMsg = conversation[0] && typeof conversation[0] === "object" ? conversation[0] : {};
        const sysMsg = firstMsg.role === "system" ? [conversation[0]] : [];
        const restStart = sysMsg.length;
        let cutAt = conversation.length - 6;
        while (cutAt > restStart && conversation[cutAt].role === "tool") cutAt -= 1;
        const tail = conversation.slice(cutAt);
        const middle = conversation.slice(restStart, cutAt);
        const compactedSummary = middle.map((rawMsg) => {
          const m = rawMsg && typeof rawMsg === "object" ? rawMsg : {};
          const role = String(m.role ?? "msg");
          const content = m.content;
          const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
          return `[${role}] ${text.replace(/\s+/g, " ").slice(0, 220)}`;
        }).slice(-14).join("\n");
        conversation.splice(
          0,
          conversation.length,
          ...sysMsg,
          {
            role: "system",
            content: `[Auto-Compacted Earlier Context (~${Math.round(estChars / 4e3)}k tok -> compact)]
${compactedSummary}`
          },
          ...tail
        );
        cb.onWarning?.(`Auto-compacted context (~${Math.round(estChars / 4e3)}k tokens) to keep model accuracy sharp.`);
      }
      const body = buildOpenAiCompatParams({
        model: input.model,
        messages: conversation,
        stream: useStreaming,
        maxTokens: input.maxTokens ?? 16384,
        effort: input.effort,
        tools: allowTools ? sanitizeTools(input.provider, activeTools) : void 0
      });
      if (input.provider === "nvidia") {
        const hasVisionInput = input.messages.some((m) => Boolean(m.images && m.images.length > 0));
        body.temperature = hasVisionInput || allowTools ? 0.6 : 0.7;
        body.top_p = 0.95;
      }
      const { signal, cleanup } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
      let res;
      try {
        res = await safeFetch(endpoint, {
          method: "POST",
          allowLocal,
          timeoutMs: CLI_FETCH_TIMEOUT_MS,
          signal,
          headers,
          body: JSON.stringify(body)
        });
      } finally {
        cleanup();
      }
      if (res.status === 429 && input.provider === "nvidia") {
        nvidiaPool.markRetryAfter(candidate.key, res.headers.get("retry-after"));
        lastErr = new Error("NVIDIA rate limit (429), rotating to next key");
        continue;
      }
      if ([502, 503, 504].includes(res.status) && retries < 2) {
        retries += 1;
        cb.onWarning?.(`${input.provider} is busy (${res.status}); retry ${retries}/2...`);
        await new Promise((r) => setTimeout(r, retries * 3e3));
        return callOnce(allowTools);
      }
      const badBody = res.status === 400 || res.status === 422 ? await res.clone().text().catch(() => "") : "";
      if ((res.status === 400 || res.status === 422) && allowTools && activeTools && isToolSchemaError(badBody)) {
        cb.onWarning?.(`Model rejected native tools (${badBody.slice(0, 160)}); switching to prompt-based tool mode.`);
        const toolNames = activeTools.map((t) => `${t.function.name}(${Object.keys(t.function.parameters?.properties ?? {}).join(", ")})`).join(", ");
        conversation.unshift({
          role: "system",
          content: `To call a tool, output <tool_call>{"name":"tool_name","arguments":{...}}</tool_call>. Available tools: ${toolNames}.`
        });
        activeTools = void 0;
        promptToolFallback = true;
        return callOnce(false);
      }
      if (badBody && useStreaming && /stream/i.test(badBody)) {
        useStreaming = false;
        cb.onWarning?.("Streaming unsupported by model; falling back to non-streaming mode.");
        return callOnce(allowTools);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (input.provider === "huggingface" && res.status === 401) {
          throw new Error(
            'Hugging Face token rejected (401). Enable "Make calls to Inference Providers" at https://huggingface.co/settings/tokens and update via /keys.'
          );
        }
        lastErr = new Error(
          res.status === 404 ? `${input.model} is not available on your ${input.provider} account (404). Pick another with /model.` : `${input.provider} error (${res.status}): ${text.slice(0, 220)}`
        );
        if (input.provider === "nvidia" && (res.status >= 500 || res.status === 401)) {
          continue;
        }
        throw lastErr;
      }
      const parsed = await consumeOpenAiResponse(guardIdle(res), emitContent, emitReasoning, cb.onActivity);
      if (!parsed.content && !parsed.reasoning && parsed.toolCalls.length === 0) {
        throw new Error(`${input.model} returned no output (finish_reason: ${parsed.finishReason ?? "none"}).`);
      }
      if (parsed.inputTokens) usageInput += parsed.inputTokens;
      if (parsed.outputTokens) usageOutput += parsed.outputTokens;
      return parsed;
    }
    throw lastErr ?? new Error(`All configured ${input.provider} keys failed.`);
  };
  let autoNudgeCount = 0;
  let lastToolSig = "";
  let repeatToolCount = 0;
  for (let step = 1; step <= 50; step++) {
    stepsUsed = step;
    const contentBefore = totalContent.length;
    let turn;
    for (let attempt = 1; ; attempt++) {
      try {
        turn = await callOnce(Boolean(activeTools));
        break;
      } catch (err) {
        if (!isDroppedConnection(err) || input.signal.aborted) throw err;
        if (attempt > 2 || totalContent.length !== contentBefore) {
          throw new Error(`The connection to ${input.provider} dropped before the reply finished. Send your message again.`);
        }
        cb.onWarning?.(`Connection dropped; retry ${attempt}/2...`);
        await new Promise((r) => setTimeout(r, attempt * 2e3));
      }
    }
    let effectiveToolCalls = turn.toolCalls;
    let stepNarration = turn.content || "";
    if (effectiveToolCalls.length === 0 && promptToolFallback && stepNarration.includes("<tool_call>")) {
      const parsedPrompt = parsePromptToolCalls(stepNarration);
      effectiveToolCalls = parsedPrompt.toolCalls;
      stepNarration = parsedPrompt.cleanedText;
    }
    if (effectiveToolCalls.length === 0 || !input.executeTool) {
      const trimmed = stepNarration.trim();
      const hitReasoningCutoff = Boolean(input.executeTool) && trimmed.length === 0 && totalReasoning.trim().length > 0;
      const looksUnfinished = Boolean(input.executeTool) && autoNudgeCount < 2 && (hitReasoningCutoff || trimmed.length > 0 && trimmed.length < 400 && (trimmed.endsWith(":") || /^(let me|i['’]ll|i will|next,? i)/i.test(trimmed)));
      if (looksUnfinished) {
        autoNudgeCount += 1;
        if (trimmed) cb.onStepText?.(trimmed);
        totalContent = "";
        totalReasoning = "";
        conversation.push({ role: "assistant", content: trimmed || "Ready to execute the next step." });
        conversation.push({
          role: "user",
          content: hitReasoningCutoff ? "Your previous turn ran out of tokens during reasoning before calling a tool. Stop planning and call the required tool (e.g. write_file) immediately now." : "Proceed immediately by calling the required tool(s) now instead of describing what you will do."
        });
        continue;
      }
      endedOnTool = false;
      break;
    }
    const sig = effectiveToolCalls.map((tc) => `${tc.name}:${tc.arguments}`).join("|");
    if (sig === lastToolSig) {
      repeatToolCount += 1;
      if (repeatToolCount >= 3) {
        cb.onWarning?.("Stopped repeated identical tool-call loop.");
        endedOnTool = true;
        break;
      }
    } else {
      lastToolSig = sig;
      repeatToolCount = 1;
    }
    endedOnTool = true;
    if (stepNarration.trim()) {
      cb.onStepText?.(stepNarration.trim());
    }
    totalContent = "";
    if (promptToolFallback) {
      conversation.push({ role: "assistant", content: turn.content || "" });
    } else {
      conversation.push({
        role: "assistant",
        content: turn.content || "",
        tool_calls: toAssistantToolCalls(effectiveToolCalls)
      });
    }
    for (const tc of effectiveToolCalls) {
      throwIfAborted();
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse(tc.arguments || "{}");
      } catch {
        parsedArgs = {};
      }
      cb.onToolStart?.({ name: tc.name, args: parsedArgs, step });
      const tStart = Date.now();
      const { signal: tSignal, cleanup: tClean } = combinedAbortSignal(input.signal, CLI_FETCH_TIMEOUT_MS);
      let toolResult = "";
      try {
        toolResult = await input.executeTool(tc.name, parsedArgs, tSignal);
      } catch (err) {
        throwIfAborted();
        toolResult = JSON.stringify({ error: err instanceof Error ? err.message : "Tool failed" });
      } finally {
        tClean();
      }
      cb.onToolDone?.({
        name: tc.name,
        step,
        durationMs: Date.now() - tStart,
        preview: toolResult.slice(0, 140)
      });
      if (promptToolFallback) {
        conversation.push({
          role: "user",
          content: `[Tool Result: ${tc.name}]
${capToolResult(tc.name, toolResult)}`
        });
      } else {
        conversation.push({
          role: "tool",
          tool_call_id: tc.id,
          content: capToolResult(tc.name, toolResult)
        });
      }
    }
  }
  if (endedOnTool) {
    throwIfAborted();
    conversation.push({
      role: "user",
      content: "Synthesize a complete final answer using the tool results above."
    });
    await callOnce(false);
  }
  void splitInlineThinkBlocks;
  return makeResult(false);
}

// cli/htmlCheck.ts
import fs4 from "node:fs";
import path4 from "node:path";
var PALETTE = new Set(
  "slate gray zinc neutral stone red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia pink rose taupe mauve mist olive".split(" ")
);
function problems(root, file, html) {
  const found = /* @__PURE__ */ new Set();
  const dir = path4.dirname(path4.resolve(root, file));
  for (const [, , src] of html.matchAll(/<img\b[^>]*?\ssrc\s*=\s*(["'])(.*?)\1/gi)) {
    if (!src || /^([a-z][a-z0-9+.-]*:|\/\/|#)|[{}$]/i.test(src)) continue;
    let rel = src.split(/[?#]/)[0];
    try {
      rel = decodeURIComponent(rel);
    } catch {
    }
    const target = rel.startsWith("/") ? path4.join(root, rel) : path4.resolve(dir, rel);
    if (!fs4.existsSync(target)) found.add(`Missing image file: ${src}`);
  }
  if (/cdn\.tailwindcss\.com|@tailwindcss\/browser/.test(html)) {
    const uses = /(?<![\w-])(?:bg|text|border|ring|from|via|to|fill|stroke)-([a-z]+)-(?:50|950|[1-9]00)(?![\w-])/g;
    for (const [, name] of html.matchAll(uses)) {
      const defined = new RegExp(`(?<![\\w-])["']?${name}["']?\\s*:\\s*[{"'\\[]|--color-${name}\\b`).test(html);
      if (!PALETTE.has(name) && !defined) found.add(`Undefined Tailwind colour: ${name}-*`);
    }
  }
  return found;
}
function checkHtmlEdit(root, file, before, after) {
  if (!/\.html?$/i.test(file)) return [];
  const old = problems(root, file, before);
  return [...problems(root, file, after)].filter((p) => !old.has(p));
}

// cli/requirements.ts
import fs5 from "node:fs";
import path5 from "node:path";
var LIBRARIES = [
  { name: "GSAP", asked: /\bgsap\b/i, used: /["'](@gsap\/react|gsap(\/[^"']*)?)["']|<script[^>]+gsap/i },
  { name: "Framer Motion", asked: /\bframer[\s-]?motion\b/i, used: /["'](framer-motion|motion\/react|motion)["']|<script[^>]+(framer-)?motion/i },
  { name: "Three.js", asked: /\bthree\.?js\b/i, used: /["']three(\/[^"']*)?["']|<script[^>]+three/i },
  { name: "Lenis", asked: /\blenis\b/i, used: /["'](lenis(\/[^"']*)?|@studio-freight\/lenis)["']|<script[^>]+lenis/i },
  { name: "Lottie", asked: /\blottie\b/i, used: /["'](lottie-web|lottie-react|@lottiefiles\/[^"']+)["']|<script[^>]+lottie/i },
  { name: "Anime.js", asked: /\banime\.?js\b/i, used: /["']animejs(\/[^"']*)?["']|<script[^>]+anime/i }
];
var NEGATED = /\b(no|not|without|don'?t|do not|never|avoid|remove)\s+(\w+\s+){0,2}$/i;
function requestedLibraries(query) {
  return LIBRARIES.filter((lib) => {
    const hit = lib.asked.exec(query);
    return hit !== null && !NEGATED.test(query.slice(0, hit.index));
  }).map((lib) => lib.name);
}
var SKIP = /* @__PURE__ */ new Set(["node_modules", "dist", "build", "out", "vendor", "coverage"]);
var SOURCE = /\.(html?|[cm]?[jt]sx?|vue|svelte|astro|php|css|scss)$/i;
var WEB = /\.(html?|[jt]sx|vue|svelte|astro|css|scss)$/i;
function sourceFiles(root) {
  const files = [];
  const walk = (dir, depth) => {
    for (const e of fs5.readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= 500 || e.name.startsWith(".") || SKIP.has(e.name)) continue;
      const full = path5.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 6) walk(full, depth + 1);
      } else if (SOURCE.test(e.name) && !/\.min\./.test(e.name) && fs5.statSync(full).size < 5e5) {
        files.push(full);
      }
    }
  };
  walk(root, 0);
  return files;
}
function checkTurn(root, query, edited) {
  if (edited.length === 0) return [];
  const libs = requestedLibraries(query);
  const web = edited.some((f) => WEB.test(f));
  if (libs.length === 0 && !web) return [];
  const files = sourceFiles(root).map((file) => ({ file, text: fs5.readFileSync(file, "utf8") }));
  const warnings = [];
  for (const lib of LIBRARIES.filter((l) => libs.includes(l.name))) {
    if (!files.some((f) => lib.used.test(f.text))) warnings.push(`You asked for ${lib.name}, but no file imports it.`);
  }
  if (web) {
    for (const { file } of files) {
      const name = path5.basename(file);
      if (!/\.(css|scss)$/i.test(name) || name.startsWith("_")) continue;
      if (!files.some((f) => f.file !== file && f.text.includes(name))) {
        warnings.push(`${path5.relative(root, file)} does not appear to be imported by any file, so its styles may not apply.`);
      }
    }
    warnings.push("Not verified: Intensor has not viewed the page. Layout, styling, animation and mobile view are unchecked, even if marked done above.");
  }
  return warnings;
}

// cli/checkLimit.ts
var MAX_CHECKS = 8;
function checkLimit(commandsSinceEdit) {
  if (commandsSinceEdit <= MAX_CHECKS) return null;
  return `Not run: ${MAX_CHECKS} commands since the last file edit. Stop running commands. Reply now with what you found, what is still unknown, and one suggested next step, then wait for the user.`;
}

// cli/scopeLock.ts
import path6 from "node:path";
var PROPOSE_CHANGES_TOOL = {
  type: "function",
  function: {
    name: "propose_changes",
    description: "Required before write_file or edit_file. List every file you will create or change for this request, and why. The user must approve.",
    parameters: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: { type: "object", properties: { path: { type: "string" }, reason: { type: "string" } }, required: ["path", "reason"] }
        }
      },
      required: ["files"]
    }
  }
};
var key = (root, file) => path6.relative(root, path6.resolve(root, file));
function parseProposal(root, args2) {
  const files = Array.isArray(args2.files) ? args2.files : [];
  const valid = files.filter((f) => typeof f?.path === "string" && f.path.trim());
  if (valid.length === 0) return null;
  const paths = new Set(valid.map((f) => key(root, String(f.path).trim())));
  const summary = valid.map((f) => `  ${key(root, String(f.path).trim())} - ${String(f.reason ?? "")}`).join("\n");
  return { paths, summary };
}
function scopeBlock(root, lock, file) {
  if (!lock) return "No approved file list. Call propose_changes first, then write.";
  if (!lock.has(key(root, file))) return `${file} is not in the approved list. Call propose_changes again with every file you need.`;
  return null;
}

// cli/modelCheck.ts
import path7 from "node:path";
var statusPath = () => path7.join(getCliHomeDir(), "model-status.json");
var loadModelStatus = () => readCliJson(statusPath()) ?? {};
var saveModelStatus = (map) => writeCliJsonAtomic(statusPath(), map, 384);
var STATE_BADGE = {
  ok: "OK",
  slow: "SLOW",
  "low-effort": "SLOW (ok at low effort)",
  "no-tools": "NO TOOLS",
  error: "ERROR",
  missing: "404"
};
function arrangeModels(models, status, activeId = "") {
  const rank = (m) => {
    const s = m.provider === "nvidia" ? status[m.id]?.state : void 0;
    return s === "ok" ? 0 : s === void 0 ? 1 : 2;
  };
  return models.filter((m) => m.id === activeId || m.provider !== "nvidia" || status[m.id]?.state !== "missing").sort((a, b) => rank(a) - rank(b));
}
var tools = [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
var HttpError = class extends Error {
  constructor(status, text) {
    super(`HTTP ${status} ${text.replace(/\s+/g, " ").slice(0, 160)}`);
    this.status = status;
  }
};
async function roundTrip(model, send, extra) {
  const messages = [{ role: "user", content: "Use your file tool to read hello.txt, then reply with its exact contents followed by the word OK." }];
  const ask = async () => {
    const res = await send({ model, messages, tools, max_tokens: 2048, ...extra });
    if (res.status !== 200) throw new HttpError(res.status, res.text);
    return JSON.parse(res.text).choices[0].message;
  };
  const first = await ask();
  const call = first.tool_calls?.[0];
  if (!call) return false;
  messages.push(first, { role: "tool", tool_call_id: call.id, content: "zebra42" });
  return /zebra42/.test((await ask()).content ?? "");
}
var isTimeout = (e) => e instanceof Error && (e.name === "TimeoutError" || /timed? ?out/i.test(e.message));
async function checkModel(model, send) {
  try {
    return await roundTrip(model, send, {}) ? { state: "ok", detail: "" } : { state: "no-tools", detail: "No working tool call" };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return { state: "missing", detail: e.message };
    if (!isTimeout(e)) return { state: "error", detail: e instanceof Error ? e.message : String(e) };
  }
  try {
    if (await roundTrip(model, send, { reasoning_effort: "low" })) return { state: "low-effort", detail: "Passed only with reasoning_effort=low" };
  } catch {
  }
  return { state: "slow", detail: "No reply within 90s" };
}
async function runModelCheck(models, keys, signal, onResult) {
  const status = loadModelStatus();
  const queue = [...models];
  let done = 0;
  const send = async (body) => {
    const key2 = nvidiaPool.selectOrder(keys)[0];
    await nvidiaPool.waitForSlot(key2, signal);
    const res = await safeFetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      allowLocal: false,
      timeoutMs: 9e4,
      signal: AbortSignal.any([signal, AbortSignal.timeout(9e4)]),
      headers: { Authorization: `Bearer ${key2}`, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (res.status === 429) nvidiaPool.markRetryAfter(key2, res.headers.get("retry-after"));
    return { status: res.status, text: await res.text() };
  };
  const worker = async () => {
    while (queue.length && !signal.aborted) {
      const model = queue.shift();
      const result = await checkModel(model, send);
      if (signal.aborted) return;
      if (!result.detail.startsWith("HTTP 429")) {
        status[model] = { ...result, checkedAt: (/* @__PURE__ */ new Date()).toISOString() };
        saveModelStatus(status);
      }
      onResult(model, result.state, ++done);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return status;
}

// cli/workspace.ts
import crypto5 from "node:crypto";
import fs6 from "node:fs";
import os2 from "node:os";
import path10 from "node:path";
import { spawn } from "node:child_process";

// server/zipUtils.ts
import path8 from "node:path";
import JSZip from "jszip";
var MAX_ZIP_ENTRIES = 500;
var MAX_ZIP_UNCOMPRESSED_BYTES = 15 * 1024 * 1024;
var MAX_SINGLE_ENTRY_RATIO = 100;
var RATIO_CHECK_MIN_BYTES = 1024 * 1024;
function shouldSkipMetadataPath(entryName) {
  const normalized = entryName.replace(/\\/g, "/");
  return normalized.startsWith("__MACOSX/") || normalized.includes("/__MACOSX/") || normalized === "__MACOSX" || path8.posix.basename(normalized) === ".DS_Store" || path8.posix.basename(normalized) === "Thumbs.db";
}
function validateSafeZipPath(rawName) {
  if (!rawName || typeof rawName !== "string") {
    throw new Error("Zip entry name is empty");
  }
  if (rawName.includes("\0") || /[\x00-\x1f]/.test(rawName)) {
    throw new Error(`Zip entry contains invalid control characters: ${rawName}`);
  }
  const normalized = rawName.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Zip-slip blocked (absolute path): ${rawName}`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error(`Zip-slip blocked (parent traversal): ${rawName}`);
    }
  }
  const posixNorm = path8.posix.normalize(normalized);
  if (posixNorm === ".." || posixNorm.startsWith("../") || posixNorm.startsWith("/")) {
    throw new Error(`Zip-slip blocked (normalized traversal): ${rawName}`);
  }
  return posixNorm;
}
function isZipSymlink(entry) {
  const unixPerms = entry.unixPermissions;
  if (typeof unixPerms === "number" && (unixPerms & 61440) === 40960) {
    return true;
  }
  return false;
}
async function inspectZipBuffer(buffer, limits = {}) {
  const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxBytes = limits.maxBytes ?? MAX_ZIP_UNCOMPRESSED_BYTES;
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const entries = [];
  const skipped = [];
  let totalBytes = 0;
  const allFiles = Object.values(zip.files);
  if (allFiles.length > maxEntries * 2) {
    throw new Error(`Archive contains too many raw entries (${allFiles.length})`);
  }
  for (const file of allFiles) {
    if (shouldSkipMetadataPath(file.name)) {
      skipped.push(file.name);
      continue;
    }
    const safeName = validateSafeZipPath(file.name);
    if (isZipSymlink(file)) {
      throw new Error(`Symlink entry blocked in archive: ${safeName}`);
    }
    if (file.dir) {
      continue;
    }
    if (entries.length >= maxEntries) {
      throw new Error(`Archive exceeds maximum entry limit (${maxEntries})`);
    }
    const content = await file.async("nodebuffer");
    totalBytes += content.length;
    if (totalBytes > maxBytes) {
      throw new Error(`Archive exceeds maximum uncompressed size limit (${maxBytes} bytes)`);
    }
    const internal = file;
    const compressedSize = internal._data?.compressedSize ?? 0;
    if (content.length >= RATIO_CHECK_MIN_BYTES && compressedSize > 0) {
      const ratio = content.length / compressedSize;
      if (ratio > MAX_SINGLE_ENTRY_RATIO) {
        throw new Error(`Potential zip-bomb detected in entry: ${safeName}`);
      }
    }
    entries.push({ name: safeName, content });
  }
  return { entries, skipped, totalBytes };
}

// server/agents.ts
import crypto4 from "node:crypto";
import path9 from "node:path";
import * as yaml from "js-yaml";
var ALWAYS_FORBIDDEN_PATHS = [".env", ".env.local", ".env.production", "data/auth.json", ".git/", ".git", "data/.vault-key"];
var AGENTS_FILE = resolveInside(DATA_DIR, "agents-store.json");
function computeSourceHash(content) {
  return crypto4.createHash("sha256").update(content, "utf8").digest("hex");
}
function estimateTokens(text) {
  return Math.max(1, Math.ceil((text || "").length / 4));
}
function enforceHardPolicyDefaults(partial) {
  const forbidden = new Set(ALWAYS_FORBIDDEN_PATHS);
  for (const p of partial?.forbiddenPaths ?? []) {
    if (typeof p === "string" && p.trim()) forbidden.add(p.trim());
  }
  const mode = partial?.mode === "strict" || partial?.mode === "guarded" || partial?.mode === "plan-only" ? partial.mode : "guarded";
  const maxSteps = Math.min(25, Math.max(1, Math.floor(partial?.maxSteps ?? 10)));
  const maxTokens = Math.min(64e3, Math.max(256, Math.floor(partial?.maxTokens ?? 8192)));
  return {
    mode,
    allowedPaths: (partial?.allowedPaths ?? ["src/", "server/", "docs/"]).map((p) => p.trim()).filter(Boolean),
    forbiddenPaths: Array.from(forbidden),
    allowedTools: (partial?.allowedTools ?? ["intensor_status", "intensor_web_search"]).map((t) => t.trim()).filter(Boolean),
    maxSteps,
    maxTokens
  };
}
function parseYamlFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  try {
    const loaded = yaml.load(match[1], { schema: yaml.JSON_SCHEMA });
    const meta = loaded && typeof loaded === "object" && !Array.isArray(loaded) ? loaded : {};
    return { meta, body: match[2].trim() };
  } catch {
    return { meta: {}, body: match[2].trim() };
  }
}
function extractTriggers(text) {
  const words = /* @__PURE__ */ new Set();
  for (const token of text.toLowerCase().replace(/[^a-z0-9_-]+/g, " ").split(/\s+/)) {
    if (token.length >= 4 && !["with", "that", "this", "from", "when", "your", "will", "into", "have"].includes(token)) {
      words.add(token);
      if (words.size >= 12) break;
    }
  }
  return Array.from(words);
}
function parseKnowledgeEntries(files, packName) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const agents = [];
  const skills = [];
  for (const file of files) {
    const rel = file.name.replace(/\\/g, "/");
    const base = path9.posix.basename(rel);
    const upperBase = base.toUpperCase();
    const content = file.content.trim();
    if (!content) continue;
    const sourceHash = computeSourceHash(content);
    const effectivePack = packName?.trim() || path9.posix.dirname(rel).split("/").filter((s) => s && s !== ".")[0] || "Custom Pack";
    if (rel.includes(".claude/agents/") && base.endsWith(".md")) {
      const { meta, body } = parseYamlFrontmatter(content);
      const name = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : base.replace(/\.md$/i, "");
      const desc = typeof meta.description === "string" ? meta.description.trim() : `Imported agent from ${rel}`;
      const allowedTools = Array.isArray(meta.tools) ? meta.tools.map(String) : typeof meta.tools === "string" ? meta.tools.split(",").map((s) => s.trim()).filter(Boolean) : void 0;
      agents.push({
        id: `agt_${crypto4.createHash("sha256").update(`${effectivePack}:${rel}`).digest("hex").slice(0, 10)}`,
        name,
        description: desc,
        instructions: body || content,
        policy: enforceHardPolicyDefaults({ allowedTools }),
        active: true,
        packName: effectivePack,
        sourcePath: rel,
        sourceHash,
        createdAt: now,
        updatedAt: now
      });
      continue;
    }
    if (upperBase === "SKILL-CATALOG.MD") {
      const rowRegex = /^\|\s*`?([a-zA-Z0-9._-]+)`?\s*\|\s*([^|]+)\|/gm;
      let match;
      while ((match = rowRegex.exec(content)) !== null) {
        const sName = match[1].trim();
        const sDesc = match[2].trim();
        if (sName.toLowerCase() === "skill" || sName.startsWith("---")) continue;
        skills.push({
          id: `skl_${crypto4.createHash("sha256").update(`${effectivePack}:cat:${sName}`).digest("hex").slice(0, 10)}`,
          name: sName,
          description: sDesc,
          content: sDesc,
          triggers: extractTriggers(`${sName} ${sDesc}`),
          estimatedTokens: estimateTokens(sDesc),
          active: true,
          packName: effectivePack,
          sourcePath: rel,
          sourceHash,
          createdAt: now,
          updatedAt: now
        });
      }
      continue;
    }
    if (upperBase === "SKILL.MD") {
      const { meta, body } = parseYamlFrontmatter(content);
      const folderName = path9.posix.basename(path9.posix.dirname(rel));
      const name = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : folderName && folderName !== "." ? folderName : "skill";
      const desc = typeof meta.description === "string" && meta.description.trim() ? meta.description.trim() : body.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 180) || `Skill from ${rel}`;
      const triggerRaw = Array.isArray(meta.triggers) ? meta.triggers.map(String) : [];
      skills.push({
        id: `skl_${crypto4.createHash("sha256").update(`${effectivePack}:${rel}`).digest("hex").slice(0, 10)}`,
        name,
        description: desc,
        content: body || content,
        triggers: triggerRaw.length > 0 ? triggerRaw : extractTriggers(`${name} ${desc}`),
        estimatedTokens: estimateTokens(body || content),
        active: true,
        packName: effectivePack,
        sourcePath: rel,
        sourceHash,
        createdAt: now,
        updatedAt: now
      });
      continue;
    }
    if (upperBase === "AGENTS.MD" || upperBase === "CLAUDE.MD" || base === ".cursorrules" || base === ".windsurfrules") {
      agents.push({
        id: `agt_${crypto4.createHash("sha256").update(`${effectivePack}:${rel}`).digest("hex").slice(0, 10)}`,
        name: `${effectivePack} (${base})`,
        description: `Imported policy/instruction rules from ${base}`,
        instructions: content,
        policy: enforceHardPolicyDefaults({ mode: "guarded" }),
        active: true,
        packName: effectivePack,
        sourcePath: rel,
        sourceHash,
        createdAt: now,
        updatedAt: now
      });
      continue;
    }
    if (/\.(md|json|js|txt)$/i.test(base)) {
      const { meta, body } = base.endsWith(".md") ? parseYamlFrontmatter(content) : { meta: {}, body: content };
      const name = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : base.replace(/\.[^.]+$/, "");
      const desc = typeof meta.description === "string" && meta.description.trim() ? meta.description.trim() : `Imported from ${base}`;
      skills.push({
        id: `skl_${crypto4.createHash("sha256").update(`${effectivePack}:${rel}`).digest("hex").slice(0, 10)}`,
        name,
        description: desc,
        content: body || content,
        triggers: extractTriggers(`${name} ${desc}`),
        estimatedTokens: estimateTokens(body || content),
        active: true,
        packName: effectivePack,
        sourcePath: rel,
        sourceHash,
        createdAt: now,
        updatedAt: now
      });
    }
  }
  return { agents, skills };
}
async function importFromGitHubUrl(rawUrl, packNameOverride) {
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Provide a valid GitHub URL.");
  }
  if (parsed.hostname !== "github.com" && parsed.hostname !== "raw.githubusercontent.com") {
    throw new Error("Only github.com and raw.githubusercontent.com URLs are supported.");
  }
  if (parsed.hostname === "raw.githubusercontent.com") {
    const res = await safeFetch(parsed.toString(), { timeoutMs: 15e3 });
    if (!res.ok) throw new Error(`GitHub raw fetch failed (HTTP ${res.status}).`);
    const content = await res.text();
    const parts = parsed.pathname.split("/").filter(Boolean);
    const packName2 = packNameOverride?.trim() || parts[1] || "GitHub File";
    const fileName = parts.slice(3).join("/") || "SKILL.md";
    return { packName: packName2, ...parseKnowledgeEntries([{ name: fileName, content }], packName2) };
  }
  const segs = parsed.pathname.split("/").filter(Boolean);
  if (segs.length < 2) throw new Error("Expected https://github.com/<owner>/<repo>.");
  const owner = segs[0];
  const repo = segs[1].replace(/\.git$/i, "");
  if (!/^[a-zA-Z0-9._-]+$/.test(owner) || !/^[a-zA-Z0-9._-]+$/.test(repo)) {
    throw new Error("Invalid GitHub owner or repository name.");
  }
  const packName = packNameOverride?.trim() || `${owner}/${repo}`;
  if (segs[2] === "blob" && segs.length >= 5) {
    const branch2 = segs[3];
    const filePath = segs.slice(4).join("/");
    const apiUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch2}/${filePath}`;
    const res = await safeFetch(apiUrl, { timeoutMs: 15e3 });
    if (!res.ok) throw new Error(`GitHub file fetch failed (HTTP ${res.status}).`);
    const content = await res.text();
    return { packName, ...parseKnowledgeEntries([{ name: filePath, content }], packName) };
  }
  const branch = segs[2] === "tree" && segs[3] ? segs[3] : "HEAD";
  const treeSubPath = segs[2] === "tree" && segs.length > 4 ? `${segs.slice(4).join("/")}/` : "";
  const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
  const treeRes = await safeFetch(treeUrl, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Intensor-v4.0.0" },
    timeoutMs: 2e4
  });
  if (!treeRes.ok) {
    throw new Error(`GitHub Trees API returned HTTP ${treeRes.status}. Check repo visibility or rate limit.`);
  }
  const treeJson = await treeRes.json();
  const candidates = (treeJson.tree ?? []).filter((entry) => entry.type === "blob" && typeof entry.path === "string").filter((entry) => !treeSubPath || entry.path.startsWith(treeSubPath)).filter((entry) => {
    const p = entry.path;
    const b = path9.posix.basename(p).toUpperCase();
    return b === "AGENTS.MD" || b === "CLAUDE.MD" || b === ".CURSORRULES" || b === ".WINDSURFRULES" || b === "SKILL-CATALOG.MD" || b === "SKILL.MD" || p.includes(".claude/agents/") && p.endsWith(".md");
  }).slice(0, 60);
  if (candidates.length === 0) {
    throw new Error("No AGENTS.md, CLAUDE.md, .cursorrules, .windsurfrules, SKILL.md, or .claude/agents/*.md files found in repository.");
  }
  const resolvedBranch = branch === "HEAD" ? "main" : branch;
  const files = [];
  for (const item of candidates) {
    const filePath = item.path;
    const rawFileUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${resolvedBranch}/${filePath}`;
    let fileRes = await safeFetch(rawFileUrl, { timeoutMs: 12e3 }).catch(() => null);
    if ((!fileRes || !fileRes.ok) && branch === "HEAD") {
      fileRes = await safeFetch(`https://raw.githubusercontent.com/${owner}/${repo}/master/${filePath}`, {
        timeoutMs: 12e3
      }).catch(() => null);
    }
    if (fileRes && fileRes.ok) {
      files.push({ name: filePath, content: (await fileRes.text()).slice(0, 12e4) });
    }
  }
  return { packName, ...parseKnowledgeEntries(files, packName) };
}
var CURATED_PLUGIN_MARKETPLACE = [
  {
    id: "emilkowalski-skills",
    name: "Emil Kowalski UI & Motion Skills",
    author: "emilkowalski",
    category: "Design & UI",
    description: "High-craft interface interactions, micro-animations, spring physics, and accessible React UI patterns.",
    githubUrl: "https://github.com/emilkowalski/skills"
  },
  {
    id: "obra-superpowers",
    name: "Superpowers Engineering Workflows",
    author: "obra",
    category: "Workflows",
    description: "Systematic debugging, TDD planning, code review discipline, and verification-before-completion skills.",
    githubUrl: "https://github.com/obra/superpowers"
  },
  {
    id: "anthropics-skills",
    name: "Anthropic Official Skills Collection",
    author: "anthropics",
    category: "Engineering",
    description: "Official Claude SKILL.md library covering frontend design, document generation, testing, and MCP building.",
    githubUrl: "https://github.com/anthropics/skills"
  },
  {
    id: "nextjs-app-router-pro",
    name: "Next.js App Router Architect",
    author: "intensor-official",
    category: "Engineering",
    description: "Server/Client component boundaries, static export hygiene, Tailwind token systems, and WCAG 2.2 AA compliance.",
    builtInSkill: {
      name: "nextjs-app-router-pro",
      description: "Next.js 14/15 App Router, TypeScript strict mode, Tailwind CSS design tokens, and static export best practices.",
      triggers: ["nextjs", "next.js", "app router", "tailwind", "react", "typescript", "component"],
      content: `# Next.js App Router Architect

- Keep Server Components default; add \`'use client'\` only when using hooks, event handlers, or browser APIs.
- Use semantic HTML landmarks, visible \`:focus-visible\` outlines, and WCAG 2.2 AA contrast.
- Respect project design tokens and avoid generic gradient clich\xE9s or unrequested UI dependencies.
- Verify builds with \`npx tsc --noEmit\` and check responsive layout at 375px, 768px, and 1440px.`
    }
  },
  {
    id: "wordpress-builder-pro",
    name: "WordPress Elementor & WPBakery Pro",
    author: "intensor-official",
    category: "WordPress & SEO",
    description: "Zero-plugin REST bridge workflows, automatic revision snapshots, Elementor JSON validation, and WPBakery shortcode safety.",
    builtInSkill: {
      name: "wordpress-builder-pro",
      description: "Safe WordPress REST editing with auto-backups, Elementor hex ID normalization, and WPBakery balanced shortcodes.",
      triggers: ["wordpress", "elementor", "wpbakery", "gutenberg", "woocommerce", "seo"],
      content: `# WordPress Page Builder Pro

1. Always run \`wp_detect_builders\` before editing any page.
2. Snapshot the page via \`wp_backup_page_revision\` before saving changes.
3. For Elementor, validate nested containers/sections/widgets with unique 7-char lowercase hex IDs.
4. For WPBakery, preserve all third-party shortcodes (Contact Form 7, WooCommerce, etc.) and keep \`[vc_row][vc_column]\` tags balanced.`
    }
  },
  {
    id: "security-auditor-pro",
    name: "Full-Stack Security & SSRF Auditor",
    author: "intensor-official",
    category: "Security",
    description: "Checks authz, CSRF, SSRF/cloud metadata blocks, zip-slip protection, secret redaction, and safe SQL/shell handling.",
    builtInSkill: {
      name: "security-auditor-pro",
      description: "Systematic security review for Node/Express/React apps: authz, CSRF, SSRF, XSS, and secrets hygiene.",
      triggers: ["security", "audit", "ssrf", "csrf", "xss", "auth", "vault", "encrypt"],
      content: `# Full-Stack Security Auditor

- Enforce authentication, role checks, and constant-time CSRF token validation on every mutating route.
- Block private/loopback/cloud-metadata IPs on outbound fetches unless explicitly opted in for local dev.
- Never log raw API keys, tokens, or passwords; encrypt secrets at rest with AES-256-GCM.
- Guard all filesystem and archive extraction operations against path traversal, symlinks, and zip bombs.`
    }
  },
  {
    id: "minimalist-saas-design",
    name: "Quiet-Authority Dark SaaS Design",
    author: "intensor-official",
    category: "Design & UI",
    description: "Crisp obsidian surfaces (#050507 / #171c22), disciplined lime accents (#b8e27f), zero clutter, and keyboard-first UX.",
    builtInSkill: {
      name: "minimalist-saas-design",
      description: "Minimalist dark-mode SaaS aesthetic: crisp hierarchy, tight spacing, zero generic startup gradients.",
      triggers: ["design", "ui", "ux", "css", "layout", "dashboard", "polish", "theme"],
      content: `# Quiet-Authority SaaS Design

- Prefer crisp flat surfaces (#050507 canvas, #0B0C10/#171c22 cards, 1px hairline borders) over heavy drop shadows or purple-blue gradients.
- Use a single restrained accent (#b8e27f) strictly for primary actions and active states.
- Keep toolbars uncluttered: 2\u20133 primary actions visible, secondary controls inside accessible overflow menus.
- Ensure every interactive element supports both mouse and keyboard (Tab, Arrow keys, Enter, Esc).`
    }
  },
  {
    id: "seo-content-engine",
    name: "Technical SEO & AI Search Visibility",
    author: "intensor-official",
    category: "WordPress & SEO",
    description: "Structured entity copy, JSON-LD schema, clear H1/H2 hierarchy, and AI search citation readiness.",
    builtInSkill: {
      name: "seo-content-engine",
      description: "Technical SEO, structured data (JSON-LD), search intent briefs, and AI answer-engine optimization.",
      triggers: ["seo", "schema", "json-ld", "keyword", "meta", "ranking", "search", "copywriting"],
      content: `# Technical SEO & AI Search Visibility

- Lead with concrete, citable facts and clear H1/H2/H3 structure before explanatory prose.
- Keep meta titles <= 60 characters and meta descriptions <= 155 characters.
- Validate canonical tags, OpenGraph metadata, and JSON-LD structured data without fabricated claims.`
    }
  }
];

// cli/workspace.ts
var ALWAYS_BLOCKED_SEGMENTS = /* @__PURE__ */ new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  ".git",
  "node_modules",
  ".vault-key"
]);
var ALWAYS_BLOCKED_REL_PATHS = ["data/auth.json", "data/.vault-key"];
function normalizeRelPath(raw) {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}
function isSensitivePath(relPath, forWrite) {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.includes("\0")) return "Invalid empty or null-byte path.";
  const parts = norm.split("/");
  if (parts.includes("..")) return "Parent directory traversal is blocked.";
  if (path10.isAbsolute(relPath)) return "Absolute paths are blocked outside the workspace.";
  for (const blocked of ALWAYS_BLOCKED_REL_PATHS) {
    if (norm === blocked || norm.startsWith(`${blocked}/`)) {
      return `Access to protected path "${blocked}" is blocked.`;
    }
  }
  for (const seg of parts) {
    if (seg === ".git" || seg === ".vault-key") {
      return `Access to "${seg}" is blocked.`;
    }
    if (forWrite && (seg === ".env" || seg === ".env.local" || seg === ".env.production" || seg === ".env.development")) {
      return `Modifying "${seg}" is blocked by workspace safety policy.`;
    }
  }
  return null;
}
function resolveWorkspacePath(workspaceRoot2, relPath, forWrite) {
  let effectivePath = relPath.trim();
  if (path10.isAbsolute(effectivePath)) {
    const absRoot = path10.resolve(workspaceRoot2);
    const absTarget = path10.resolve(effectivePath);
    if (absTarget === absRoot) {
      effectivePath = ".";
    } else if (absTarget.startsWith(`${absRoot}${path10.sep}`)) {
      effectivePath = path10.relative(absRoot, absTarget);
    }
  }
  const check = isSensitivePath(effectivePath, forWrite);
  if (check) throw new Error(check);
  const resolved = resolveInside(workspaceRoot2, effectivePath);
  assertNoSymlink(resolved);
  return resolved;
}
function buildUnifiedDiff(oldText, newText, filePath) {
  const isNewFile = oldText.length === 0 && newText.length > 0;
  const splitLines = (text) => {
    if (!text) return [];
    const norm = text.replace(/\r\n/g, "\n");
    const trimmed = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
    return trimmed.length === 0 ? [] : trimmed.split("\n");
  };
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const lines = [];
  const ctxBefore = Math.max(0, start - 2);
  for (let i = ctxBefore; i < start; i++) {
    lines.push({ kind: "context", text: a[i] });
  }
  let removed = 0;
  for (let i = start; i <= endA; i++) {
    lines.push({ kind: "remove", text: a[i] });
    removed++;
  }
  let added = 0;
  for (let i = start; i <= endB; i++) {
    lines.push({ kind: "add", text: b[i] });
    added++;
  }
  const ctxAfter = Math.min(a.length - 1, endA + 2);
  for (let i = endA + 1; i <= ctxAfter; i++) {
    lines.push({ kind: "context", text: a[i] });
  }
  const cappedLines = lines.length > 80 ? [...lines.slice(0, 80), { kind: "context", text: `... (${lines.length - 80} more diff lines)` }] : lines;
  return { filePath, added, removed, lines: cappedLines, isNewFile };
}
function getPatchesDir(workspaceRoot2) {
  return path10.join(workspaceRoot2, ".intensor", "patches");
}
function savePatchRecord(workspaceRoot2, entry) {
  const dir = getPatchesDir(workspaceRoot2);
  ensureCliDir(dir);
  const diff = buildUnifiedDiff(entry.previousContent, entry.newContent, entry.filePath);
  lastPatchTime = Math.max(Date.now(), lastPatchTime + 1);
  const id = `pch_${lastPatchTime}_${crypto5.randomBytes(3).toString("hex")}`;
  const record = {
    id,
    filePath: normalizeRelPath(entry.filePath),
    reason: entry.reason,
    existedBefore: entry.existedBefore,
    previousContent: entry.previousContent,
    newContent: entry.newContent,
    added: diff.added,
    removed: diff.removed,
    createdAt: new Date(lastPatchTime).toISOString()
  };
  writeCliJsonAtomic(path10.join(dir, `${id}.json`), record, 384);
  return record;
}
var lastPatchTime = 0;
function listPatchRecords(workspaceRoot2) {
  const dir = getPatchesDir(workspaceRoot2);
  if (!fs6.existsSync(dir)) return [];
  const files = fs6.readdirSync(dir).filter((f) => f.startsWith("pch_") && f.endsWith(".json"));
  const out = [];
  for (const f of files) {
    const rec = readCliJson(path10.join(dir, f));
    if (rec?.id) out.push(rec);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
function rewindPatch(workspaceRoot2, patchId) {
  const patches = listPatchRecords(workspaceRoot2);
  if (patches.length === 0) {
    throw new Error("No saved patches available to rewind.");
  }
  const target = patchId ? patches.find((p) => p.id === patchId) : patches[0];
  if (!target) {
    throw new Error(`Patch ${patchId} not found.`);
  }
  const fullPath = resolveWorkspacePath(workspaceRoot2, target.filePath, true);
  if (target.existedBefore) {
    ensureCliDir(path10.dirname(fullPath));
    fs6.writeFileSync(fullPath, target.previousContent, "utf8");
  } else if (fs6.existsSync(fullPath)) {
    fs6.unlinkSync(fullPath);
  }
  const patchFile = path10.join(getPatchesDir(workspaceRoot2), `${target.id}.json`);
  try {
    fs6.unlinkSync(patchFile);
  } catch {
  }
  return { restored: target };
}
function listWorkspaceFiles(workspaceRoot2, relDir = ".", maxEntries = 200) {
  const base = relDir === "." || !relDir.trim() ? workspaceRoot2 : resolveWorkspacePath(workspaceRoot2, relDir, false);
  if (!fs6.existsSync(base)) return [];
  const results = [];
  const walk = (dir, depth) => {
    if (results.length >= maxEntries || depth > 8) return;
    let entries;
    try {
      entries = fs6.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxEntries) return;
      if (ent.isSymbolicLink()) continue;
      if (ALWAYS_BLOCKED_SEGMENTS.has(ent.name)) continue;
      const full = path10.join(dir, ent.name);
      const rel = normalizeRelPath(path10.relative(workspaceRoot2, full));
      if (ALWAYS_BLOCKED_REL_PATHS.some((b) => rel === b || rel.startsWith(`${b}/`))) continue;
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else {
        results.push(rel);
      }
    }
  };
  walk(base, 0);
  return results.sort();
}
function readWorkspaceFile(workspaceRoot2, relPath, maxChars = 4e4) {
  const full = resolveWorkspacePath(workspaceRoot2, relPath, false);
  if (!fs6.existsSync(full)) throw new Error(`File not found: ${relPath}`);
  const stat = fs6.lstatSync(full);
  if (stat.isDirectory()) throw new Error(`Path is a directory: ${relPath}`);
  if (stat.size > 2 * 1024 * 1024) throw new Error(`File too large (${stat.size} bytes): ${relPath}`);
  const raw = fs6.readFileSync(full, "utf8");
  if (raw.length > maxChars) {
    return `${raw.slice(0, maxChars)}
... [truncated ${raw.length - maxChars} chars]`;
  }
  return raw;
}
function pageText(text, offset = 0, size = 11500) {
  const start = Math.max(0, Math.floor(offset) || 0);
  const end = start + size;
  if (start === 0 && end >= text.length) return text;
  const more = end < text.length ? ` Call read_file with offset=${end} for more.` : " End of file.";
  return `${text.slice(start, end)}
... [characters ${start}-${Math.min(end, text.length)} of ${text.length}.${more}]`;
}
function searchWorkspaceFiles(workspaceRoot2, query, maxHits = 50) {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const files = listWorkspaceFiles(workspaceRoot2, ".", 500);
  const hits = [];
  for (const rel of files) {
    if (hits.length >= maxHits) break;
    if (/\.(png|jpg|jpeg|gif|webp|woff2?|ttf|eot|zip|pdf|ico|mp4|webm|lock)$/i.test(rel)) continue;
    try {
      const full = resolveWorkspacePath(workspaceRoot2, rel, false);
      const stat = fs6.lstatSync(full);
      if (stat.size > 512 * 1024) continue;
      const lines = fs6.readFileSync(full, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 180) });
          if (hits.length >= maxHits) break;
        }
      }
    } catch {
    }
  }
  return hits;
}
function applyWriteFile(workspaceRoot2, relPath, content, reason = "write_file") {
  const full = resolveWorkspacePath(workspaceRoot2, relPath, true);
  const existed = fs6.existsSync(full);
  const prev = existed ? fs6.readFileSync(full, "utf8") : "";
  const patch = savePatchRecord(workspaceRoot2, {
    filePath: relPath,
    reason,
    existedBefore: existed,
    previousContent: prev,
    newContent: content
  });
  ensureCliDir(path10.dirname(full));
  fs6.writeFileSync(full, content, "utf8");
  return { patch, diff: buildUnifiedDiff(prev, content, normalizeRelPath(relPath)) };
}
function applyEditFile(workspaceRoot2, relPath, oldText, newText, reason = "edit_file", replaceAll = false) {
  const full = resolveWorkspacePath(workspaceRoot2, relPath, true);
  if (!fs6.existsSync(full)) throw new Error(`File not found: ${relPath}`);
  const prev = fs6.readFileSync(full, "utf8");
  if (!oldText || !prev.includes(oldText)) {
    throw new Error(`Target snippet not found in ${relPath}.`);
  }
  if (oldText === newText) {
    throw new Error(`No-op edit skipped: oldText and newText are identical in ${relPath}.`);
  }
  const updated = replaceAll ? prev.split(oldText).join(newText) : prev.replace(oldText, newText);
  if (updated === prev) {
    throw new Error(`No changes produced in ${relPath}.`);
  }
  const patch = savePatchRecord(workspaceRoot2, {
    filePath: relPath,
    reason,
    existedBefore: true,
    previousContent: prev,
    newContent: updated
  });
  fs6.writeFileSync(full, updated, "utf8");
  return { patch, diff: buildUnifiedDiff(prev, updated, normalizeRelPath(relPath)) };
}
function runWorkspaceCommand(workspaceRoot2, commandLine, options = {}) {
  const timeoutMs = options.timeoutMs ?? 6e4;
  const maxBytes = 32768;
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const child = (() => {
      if (options.allowShell) {
        const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
        const args2 = process.platform === "win32" ? ["/d", "/s", "/c", commandLine] : ["-c", commandLine];
        return spawn(shell, args2, { cwd: workspaceRoot2, stdio: ["ignore", "pipe", "pipe"] });
      }
      const tokens = commandLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
      if (tokens.length === 0) {
        throw new Error("Empty command.");
      }
      const cleaned = tokens.map((t) => t.replace(/^(['"])(.*)\1$/, "$2"));
      return spawn(cleaned[0], cleaned.slice(1), { cwd: workspaceRoot2, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    })();
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, exitCode: code, timedOut, aborted });
    };
    const onAbort = () => {
      aborted = true;
      try {
        child.kill("SIGTERM");
      } catch {
      }
      finish(130);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
      }
      finish(124);
    }, timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString("utf8").slice(0, maxBytes - stdout.length);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < maxBytes) stderr += chunk.toString("utf8").slice(0, maxBytes - stderr.length);
    });
    child.on("error", (err) => {
      stderr += `
${err.message}`;
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 0));
  });
}
function startBackgroundCommand(workspaceRoot2, commandLine, port) {
  return new Promise((resolve) => {
    const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    const args2 = process.platform === "win32" ? ["/d", "/s", "/c", commandLine] : ["-c", commandLine];
    const child = spawn(shell, args2, {
      cwd: workspaceRoot2,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    const onData = (chunk) => {
      if (output.length < 4e3) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const detectedPort = port || Number(commandLine.match(/(?:-p|--port|PORT=)[\s=]*(\d{4,5})/)?.[1] || 0) || void 0;
    setTimeout(() => {
      try {
        child.stdout?.off("data", onData);
        child.stderr?.off("data", onData);
        child.unref();
      } catch {
      }
      const urlMatch = output.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+/i);
      const url = urlMatch?.[0] || (detectedPort ? `http://localhost:${detectedPort}` : void 0);
      resolve({
        pid: child.pid ?? 0,
        started: Boolean(child.pid && !child.killed && child.exitCode === null),
        url,
        preview: output.trim().slice(0, 500) || (url ? `Background server started at ${url}` : "Background process started.")
      });
    }, 3500);
  });
}
function extractDraggedImageAttachments(input) {
  const images = [];
  const mimeMap = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif"
  };
  const pathRegex = /(['"])([^'"]+\.(?:png|jpe?g|webp|gif))\1|(\/(?:[^\s'"]|\\ )+\.(?:png|jpe?g|webp|gif))/gi;
  let cleaned = input;
  const matches = Array.from(input.matchAll(pathRegex));
  for (const m of matches) {
    const rawPath = (m[2] || m[3] || "").replace(/\\ /g, " ").trim();
    if (!rawPath) continue;
    try {
      if (!fs6.existsSync(rawPath)) continue;
      const stat = fs6.statSync(rawPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > 6 * 1024 * 1024) continue;
      const ext = path10.extname(rawPath).toLowerCase();
      const mime = mimeMap[ext];
      if (!mime) continue;
      const b64 = fs6.readFileSync(rawPath).toString("base64");
      images.push({ name: path10.basename(rawPath), path: path10.resolve(rawPath), dataUrl: `data:${mime};base64,${b64}` });
      cleaned = cleaned.replace(m[0], `[Attached image: ${path10.basename(rawPath)} (file: ${path10.resolve(rawPath)})]`);
    } catch {
    }
  }
  return { cleanedInput: cleaned.trim(), images };
}
var COPY_ATTACHMENT_TOOL = {
  type: "function",
  function: {
    name: "copy_attachment",
    description: "Copies an image the user attached into the workspace so a page can use it. List the destination in propose_changes first.",
    parameters: { type: "object", properties: { from: { type: "string" }, to: { type: "string", description: "Path inside the workspace" } }, required: ["from", "to"] }
  }
};
function copyAttachment(workspaceRoot2, attached, from, to) {
  if (!attached.has(path10.resolve(from))) throw new Error("Only images the user attached can be copied.");
  if (!/\.(png|jpe?g|webp|gif)$/i.test(to)) throw new Error("The destination must be an image file name.");
  const dest = resolveWorkspacePath(workspaceRoot2, to, true);
  if (fs6.existsSync(dest)) throw new Error(`${to} already exists. Choose another name.`);
  fs6.mkdirSync(path10.dirname(dest), { recursive: true });
  fs6.copyFileSync(path10.resolve(from), dest);
  return to;
}
function getWorkspaceToolDefinitions() {
  return [
    {
      type: "function",
      function: {
        name: "list_files",
        description: "Lists files inside the current workspace directory (jailed, skips node_modules and .git).",
        parameters: {
          type: "object",
          properties: {
            dir: { type: "string", description: 'Relative subdirectory (default ".")' },
            maxEntries: { type: "number" }
          }
        }
      }
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Reads a UTF-8 file inside the workspace. Large files come in chunks; pass offset to read the next one.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, offset: { type: "number", description: "Character position to start at" } },
          required: ["path"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "search_files",
        description: "Searches text across workspace files and returns matching file/line hits.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" }, maxHits: { type: "number" } },
          required: ["query"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "write_file",
        description: "Creates or overwrites a workspace file (requires approval in Ask/Plan mode; auto-saves rollback patch).",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "edit_file",
        description: "Replaces a snippet inside an existing workspace file (set replace_all=true to replace all occurrences; auto-saves rollback patch). For 3+ scattered edits in one file, use write_file instead.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            oldText: { type: "string" },
            newText: { type: "string" },
            replace_all: { type: "boolean", description: "Replace every occurrence of oldText in the file" }
          },
          required: ["path", "oldText", "newText"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "run_command",
        description: "Runs a shell, install, build, or test command in the workspace (120s timeout). Set background=true to start a dev server and return its URL.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string" },
            background: { type: "boolean", description: "Set true for long-running dev servers (e.g. npm run dev -- -p 3001)" },
            port: { type: "number", description: "Optional port number when background=true" }
          },
          required: ["command"]
        }
      }
    }
  ];
}
function isWorkspaceTool(name) {
  return ["list_files", "read_file", "search_files", "write_file", "edit_file", "run_command"].includes(name);
}
function expandAtFileReferences(workspaceRoot2, input) {
  const expandedFiles = [];
  const errors = [];
  const matches = Array.from(input.matchAll(/(?:^|\s)@([A-Za-z0-9_./-]+)/g), (m) => m[1]);
  const seen = /* @__PURE__ */ new Set();
  const blocks = [];
  for (const rel of matches) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    try {
      const content = readWorkspaceFile(workspaceRoot2, rel, 12e3);
      expandedFiles.push(rel);
      blocks.push(`<attached_file path="${rel}">
${content}
</attached_file>`);
    } catch (err) {
      errors.push(`${rel}: ${err instanceof Error ? err.message : "Unable to read"}`);
    }
  }
  return {
    prompt: blocks.length > 0 ? `${input}

${blocks.join("\n\n")}` : input,
    expandedFiles,
    errors
  };
}
function loadProjectInstructionFiles(workspaceRoot2) {
  const candidates = ["INTENSOR.md", "CLAUDE.md", "AGENTS.md"];
  const loaded = [];
  const sections = [];
  for (const rel of candidates) {
    const full = path10.join(workspaceRoot2, rel);
    try {
      if (!fs6.existsSync(full) || fs6.lstatSync(full).isSymbolicLink()) continue;
      const text = fs6.readFileSync(full, "utf8").trim();
      if (!text) continue;
      loaded.push(rel);
      sections.push(`## Project Instructions (${rel})
${text.slice(0, 8e3)}`);
    } catch {
    }
  }
  return { filesLoaded: loaded, combinedPrompt: sections.join("\n\n") };
}
function getDisabledCliSkillsPath() {
  return path10.join(getCliHomeDir(), "disabled-skills.json");
}
function loadDisabledCliSkills() {
  const raw = readCliJson(getDisabledCliSkillsPath());
  return new Set(Array.isArray(raw?.disabled) ? raw.disabled.map((s) => String(s).toLowerCase()) : []);
}
function toggleCliSkillEnabled(skillName, _installDir) {
  const key2 = skillName.trim().toLowerCase();
  const disabled = loadDisabledCliSkills();
  let nowEnabled;
  if (disabled.has(key2)) {
    disabled.delete(key2);
    nowEnabled = true;
  } else {
    disabled.add(key2);
    nowEnabled = false;
  }
  writeCliJsonAtomic(getDisabledCliSkillsPath(), { disabled: Array.from(disabled) }, 384);
  return nowEnabled;
}
function locateSkillFiles(text, filePath) {
  if (path10.basename(filePath).toLowerCase() !== "skill.md") return text;
  const dir = path10.dirname(filePath);
  const name = path10.basename(dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const own = new RegExp(`(?<![\\w/~.-])\\.(?:agents|claude|codex)/skills/${name}/`, "g");
  return `This skill's folder is ${dir}. Its scripts and reference files are there, not in the project.

${text.replace(own, () => `${dir}/`)}`;
}
function readSkillText(skill) {
  try {
    return locateSkillFiles(fs6.readFileSync(skill.filePath, "utf8").trim(), skill.filePath);
  } catch {
    return skill.content;
  }
}
function discoverMultiPathSkills(workspaceRoot2, installDir2) {
  const home = os2.homedir();
  const disabled = loadDisabledCliSkills();
  const roots = [
    { dir: path10.join(home, ".claude", "skills"), source: "~/.claude/skills" },
    { dir: path10.join(home, ".claude", "plugins"), source: "~/.claude/plugins" },
    { dir: path10.join(home, ".claude", "commands"), source: "~/.claude/commands" },
    { dir: path10.join(home, ".claude", "agents"), source: "~/.claude/agents" },
    { dir: path10.join(home, ".agents", "skills"), source: "~/.agents/skills" },
    { dir: path10.join(home, ".codex", "skills"), source: "~/.codex/skills" },
    { dir: path10.join(home, ".cursor", "skills"), source: "~/.cursor/skills" },
    { dir: getCliPluginsDir(), source: "~/.intensor/plugins" },
    { dir: path10.join(getCliHomeDir(), "skills"), source: "~/.intensor/skills" },
    { dir: path10.join(workspaceRoot2, ".intensor", "skills"), source: "workspace/.intensor/skills" },
    { dir: path10.join(workspaceRoot2, ".claude", "skills"), source: "workspace/.claude/skills" },
    { dir: path10.join(workspaceRoot2, ".claude", "commands"), source: "workspace/.claude/commands" },
    { dir: path10.join(workspaceRoot2, ".claude", "agents"), source: "workspace/.claude/agents" },
    { dir: path10.join(workspaceRoot2, ".agents", "skills"), source: "workspace/.agents/skills" },
    { dir: path10.join(workspaceRoot2, ".codex", "skills"), source: "workspace/.codex/skills" },
    { dir: path10.join(workspaceRoot2, ".impeccable"), source: "workspace/.impeccable" }
  ];
  if (installDir2) {
    roots.push({ dir: path10.join(installDir2, "data", "skills"), source: "data/skills" });
  }
  const found = [];
  const seenFiles = /* @__PURE__ */ new Set();
  const seenNames = /* @__PURE__ */ new Set();
  const visitedDirs = /* @__PURE__ */ new Set();
  const walk = (dir, source, depth) => {
    if (depth > 7 || !fs6.existsSync(dir)) return;
    let realDir = dir;
    try {
      realDir = fs6.realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
    let entries;
    try {
      entries = fs6.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name === ".git" || ent.name === ".DS_Store") continue;
      const full = path10.join(dir, ent.name);
      let stat;
      try {
        stat = fs6.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(full, source, depth + 1);
      } else if (stat.isFile() && stat.size > 0 && stat.size <= 25e4) {
        const lower = ent.name.toLowerCase();
        const root = roots.find((r) => r.source === source).dir;
        const relDirs = path10.relative(root, dir).split(path10.sep);
        const isSkillFile = lower === "skill.md" || lower.endsWith(".skill.md") || lower.endsWith(".md") && lower !== "readme.md" && lower !== "license.md" && lower !== "changelog.md" && (depth === 0 || source.endsWith("/commands") || source.endsWith("/agents") || relDirs.includes("commands") || relDirs.includes("agents") || source === "~/.intensor/plugins" && depth === 1);
        if (!isSkillFile) continue;
        let realFile = full;
        try {
          realFile = fs6.realpathSync(full);
        } catch {
          realFile = full;
        }
        if (seenFiles.has(realFile)) continue;
        seenFiles.add(realFile);
        try {
          const content = fs6.readFileSync(realFile, "utf8").trim();
          if (!content) continue;
          const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? "";
          const nameMatch = /^name:\s*(.+)$/m.exec(front);
          const block = /^description:[ \t]*[|>][+-]?[ \t]*\r?\n((?:(?:[ \t]+.*)?(?:\r?\n|$))+)/m.exec(front);
          const descMatch = block ? [block[0], block[1].replace(/\s+/g, " ")] : /^description:[ \t]*(.+)$/m.exec(front);
          const fallback = lower === "skill.md" ? path10.basename(path10.dirname(full)) : ent.name.replace(/\.md$/i, "");
          const name = (nameMatch?.[1] || fallback || ent.name).trim().replace(/^["']|["']$/g, "");
          const normKey = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
          if (!normKey || normKey === "template" || /[{}[\]]/.test(name) || lower.startsWith("_") || seenNames.has(normKey)) continue;
          seenNames.add(normKey);
          const stripped = content.replace(/^---[\s\S]*?---\s*/, "");
          const firstLine = stripped.split("\n").find((l) => l.trim() && !l.startsWith("#")) || stripped;
          const description = (descMatch?.[1] || firstLine.slice(0, 140).replace(/\s+/g, " ")).trim().replace(/^["']|["']$/g, "");
          found.push({
            id: crypto5.createHash("sha1").update(realFile).digest("hex").slice(0, 10),
            name,
            description,
            source,
            filePath: full,
            content: content.slice(0, 6e3),
            enabled: !disabled.has(name.toLowerCase())
          });
        } catch {
        }
      }
    }
  };
  for (const r of roots) walk(r.dir, r.source, 0);
  void installDir2;
  return found.sort((a, b) => a.name.localeCompare(b.name));
}
async function installMarketplacePluginCli(itemId) {
  const item = CURATED_PLUGIN_MARKETPLACE.find((m) => m.id === itemId);
  if (!item) throw new Error(`Marketplace plugin "${itemId}" not found.`);
  const pluginsRoot = getCliPluginsDir();
  ensureCliDir(pluginsRoot);
  const packDir = resolveInside(pluginsRoot, item.id);
  ensureCliDir(packDir);
  if (item.githubUrl) {
    const imported = await importFromGitHubUrl(item.githubUrl, item.name);
    let count = 0;
    for (const sk of imported.skills) {
      const slug = sk.name.replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase() || `skill-${count}`;
      const subDir = resolveInside(packDir, slug);
      ensureCliDir(subDir);
      const md = `---
name: ${sk.name}
description: ${sk.description.replace(/\n/g, " ")}
---

${sk.content}
`;
      fs6.writeFileSync(resolveInside(subDir, "SKILL.md"), md, "utf8");
      count++;
    }
    for (const ag of imported.agents) {
      const slug = ag.name.replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase() || `agent-${count}`;
      const md = `---
name: ${ag.name}
description: ${ag.description.replace(/\n/g, " ")}
---

${ag.instructions}
`;
      fs6.writeFileSync(resolveInside(packDir, `${slug}.md`), md, "utf8");
      count++;
    }
    return { packName: item.name, filesInstalled: count, targetDir: packDir };
  }
  if (item.builtInSkill) {
    const md = `---
name: ${item.builtInSkill.name}
description: ${item.builtInSkill.description}
---

${item.builtInSkill.content}
`;
    fs6.writeFileSync(resolveInside(packDir, "SKILL.md"), md, "utf8");
    return { packName: item.name, filesInstalled: 1, targetDir: packDir };
  }
  throw new Error("Marketplace item has no installable payload.");
}
async function installCliPlugin(target) {
  const clean = target.trim();
  if (!clean) throw new Error("Specify a local .md/.json/.zip path or https:// URL.");
  const pluginsRoot = getCliPluginsDir();
  ensureCliDir(pluginsRoot);
  if (/^https?:\/\//i.test(clean)) {
    const res = await safeFetch(clean, { method: "GET", allowLocal: false, timeoutMs: 25e3 });
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
    const urlPath = new URL(clean).pathname;
    const baseName2 = path10.basename(urlPath).replace(/[^a-zA-Z0-9._-]/g, "_") || "plugin.md";
    const packName2 = baseName2.replace(/\.(zip|md|json)$/i, "") || "plugin";
    const packDir2 = resolveInside(pluginsRoot, packName2);
    ensureCliDir(packDir2);
    if (baseName2.toLowerCase().endsWith(".zip")) {
      const buf = Buffer.from(await res.arrayBuffer());
      const parsed = await inspectZipBuffer(buf, { maxEntries: 500, maxBytes: 15 * 1024 * 1024 });
      for (const entry of parsed.entries) {
        const dest = resolveInside(packDir2, entry.name);
        ensureCliDir(path10.dirname(dest));
        fs6.writeFileSync(dest, entry.content);
      }
      return { packName: packName2, filesInstalled: parsed.entries.length, targetDir: packDir2 };
    }
    const text = await res.text();
    fs6.writeFileSync(resolveInside(packDir2, baseName2), text, "utf8");
    return { packName: packName2, filesInstalled: 1, targetDir: packDir2 };
  }
  const localPath = path10.resolve(clean);
  if (!fs6.existsSync(localPath)) throw new Error(`File not found: ${clean}`);
  assertNoSymlink(localPath);
  const baseName = path10.basename(localPath);
  const packName = baseName.replace(/\.(zip|md|json)$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_") || "plugin";
  const packDir = resolveInside(pluginsRoot, packName);
  ensureCliDir(packDir);
  if (baseName.toLowerCase().endsWith(".zip")) {
    const buf = fs6.readFileSync(localPath);
    const parsed = await inspectZipBuffer(buf, { maxEntries: 500, maxBytes: 15 * 1024 * 1024 });
    for (const entry of parsed.entries) {
      const dest = resolveInside(packDir, entry.name);
      ensureCliDir(path10.dirname(dest));
      fs6.writeFileSync(dest, entry.content);
    }
    return { packName, filesInstalled: parsed.entries.length, targetDir: packDir };
  }
  fs6.copyFileSync(localPath, resolveInside(packDir, baseName));
  return { packName, filesInstalled: 1, targetDir: packDir };
}
function scanRepositoryMap(workspaceRoot2) {
  const files = listWorkspaceFiles(workspaceRoot2, ".", 1e3);
  const byExtension = {};
  const entries = [];
  for (const rel of files) {
    try {
      const full = resolveWorkspacePath(workspaceRoot2, rel, false);
      const stat = fs6.lstatSync(full);
      const ext = path10.extname(rel).toLowerCase() || "(none)";
      byExtension[ext] = (byExtension[ext] ?? 0) + 1;
      const exports = [];
      if (/\.(ts|tsx|js|jsx|mjs)$/.test(ext) && stat.size < 25e4) {
        const src = fs6.readFileSync(full, "utf8");
        const re = /export\s+(?:async\s+)?(?:function|const|class|interface|type)\s+([A-Za-z0-9_]+)/g;
        let m;
        while ((m = re.exec(src)) !== null && exports.length < 20) {
          exports.push(m[1]);
        }
      }
      entries.push({ path: rel, size: stat.size, ext, exports });
    } catch {
    }
  }
  const outDir = path10.join(workspaceRoot2, ".intensor");
  ensureCliDir(outDir);
  const outputPath = path10.join(outDir, "repo-map.json");
  writeCliJsonAtomic(
    outputPath,
    {
      version: "4.0.0",
      workspaceRoot: workspaceRoot2,
      scannedAt: (/* @__PURE__ */ new Date()).toISOString(),
      totalFiles: entries.length,
      byExtension,
      files: entries
    },
    384
  );
  return { outputPath, totalFiles: entries.length, byExtension };
}
function getCliSessionsDir(workspaceRoot2) {
  return path10.join(workspaceRoot2, ".intensor", "sessions");
}
function getGlobalCliSessionsDir() {
  return path10.join(getCliHomeDir(), "sessions");
}
function saveCliSession(workspaceRoot2, session) {
  const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const payload = {
    ...session,
    id: safeId,
    workspaceRoot: workspaceRoot2,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  const wsDir = getCliSessionsDir(workspaceRoot2);
  ensureCliDir(wsDir);
  writeCliJsonAtomic(path10.join(wsDir, `${safeId}.json`), payload, 384);
  try {
    const globalDir = getGlobalCliSessionsDir();
    ensureCliDir(globalDir);
    writeCliJsonAtomic(path10.join(globalDir, `${safeId}.json`), payload, 384);
  } catch {
  }
}
function listAllResumableSessions(workspaceRoot2, installDir2) {
  const sessions = [];
  const seen = /* @__PURE__ */ new Set();
  const pushUnique = (rec) => {
    if (seen.has(rec.id)) return;
    seen.add(rec.id);
    sessions.push(rec);
  };
  for (const cliDir of [getCliSessionsDir(workspaceRoot2), getGlobalCliSessionsDir()]) {
    if (!fs6.existsSync(cliDir)) continue;
    for (const f of fs6.readdirSync(cliDir).filter((n) => n.endsWith(".json"))) {
      const rec = readCliJson(path10.join(cliDir, f));
      if (rec?.id) pushUnique({ ...rec, source: "cli" });
    }
  }
  const chatDirs = [
    path10.join(workspaceRoot2, "data", "chats"),
    ...installDir2 ? [path10.join(installDir2, "data", "chats")] : []
  ];
  for (const dir of chatDirs) {
    if (!fs6.existsSync(dir)) continue;
    for (const f of fs6.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const rec = readCliJson(path10.join(dir, f));
      if (!rec?.id) continue;
      pushUnique({
        id: rec.id,
        title: rec.title || rec.id,
        provider: rec.provider,
        model: rec.model,
        source: "webapp-chats",
        updatedAt: rec.updatedAt || (/* @__PURE__ */ new Date(0)).toISOString(),
        messages: (rec.messages ?? []).map((m) => ({
          role: m.role === "assistant" || m.role === "system" || m.role === "tool" ? m.role : "user",
          content: String(m.content ?? "")
        })),
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostUsd: 0
      });
    }
  }
  const userDirs = [
    path10.join(workspaceRoot2, "data", "users"),
    ...installDir2 ? [path10.join(installDir2, "data", "users")] : []
  ];
  for (const uDir of userDirs) {
    if (!fs6.existsSync(uDir)) continue;
    let uids = [];
    try {
      uids = fs6.readdirSync(uDir);
    } catch {
      continue;
    }
    for (const uid of uids) {
      const ws = readCliJson(path10.join(uDir, uid, "workspace.json"));
      for (const t of ws?.threads ?? []) {
        pushUnique({
          id: t.id,
          title: t.title || t.id,
          provider: t.provider,
          model: t.model,
          source: "webapp-workspace",
          updatedAt: t.updatedAt || (/* @__PURE__ */ new Date(0)).toISOString(),
          messages: (t.messages ?? []).map((m) => ({
            role: m.role === "assistant" || m.role === "system" || m.role === "tool" ? m.role : "user",
            content: String(m.content ?? "")
          })),
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCostUsd: 0
        });
      }
    }
  }
  return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
function loadResumableSession(workspaceRoot2, threadId, installDir2) {
  return listAllResumableSessions(workspaceRoot2, installDir2).find((s) => s.id === threadId) ?? null;
}
function loadCliPromptHistory() {
  const raw = readCliJson(path10.join(getCliHomeDir(), "history.json"));
  return Array.isArray(raw?.history) ? raw.history.filter((x) => typeof x === "string" && x.trim()).slice(0, 100) : [];
}
function saveCliPromptHistory(entries) {
  writeCliJsonAtomic(path10.join(getCliHomeDir(), "history.json"), { history: entries.slice(0, 100) }, 384);
}

// cli/mcp.ts
import fs7 from "node:fs";
import path12 from "node:path";
import { Client as Client2 } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport as StdioClientTransport2 } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport as StreamableHTTPClientTransport2 } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport as SSEClientTransport2 } from "@modelcontextprotocol/sdk/client/sse.js";

// server/mcpClient.ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";

// server/wpMcpBridge.ts
import crypto6 from "node:crypto";
import path11 from "node:path";
var WP_BACKUPS_DIR = path11.join(DATA_DIR, "wp-backups");
var WP_BRIDGE_TOOL_NAMES = [
  "wp_get_site_info",
  "wp_detect_builders",
  "wp_list_pages",
  "wp_get_page",
  "wp_create_page",
  "wp_update_page",
  "wp_upload_media",
  "wp_get_elementor_data",
  "wp_save_elementor_layout",
  "wp_get_wpbakery_content",
  "wp_save_wpbakery_layout",
  "wp_save_gutenberg_blocks",
  "wp_update_custom_css",
  "wp_backup_page_revision",
  "wp_restore_page_backup"
];
function isWpBridgeTool(name) {
  return WP_BRIDGE_TOOL_NAMES.includes(name);
}
function generateElementorId() {
  return crypto6.randomBytes(4).toString("hex").slice(0, 7);
}
function normalizeElementorTree(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  if (list.length === 0) {
    throw new Error("Elementor layout must be a non-empty array of containers/sections.");
  }
  const seen = /* @__PURE__ */ new Set();
  const hexRe = /^[0-9a-f]{7}$/i;
  const visit = (node, depth) => {
    if (depth > 16) throw new Error("Elementor nesting depth exceeded maximum (16).");
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      throw new Error("Each Elementor node must be an object.");
    }
    const obj = node;
    const elType = typeof obj.elType === "string" && obj.elType.trim() ? obj.elType.trim() : "container";
    if (!["container", "section", "column", "widget"].includes(elType)) {
      throw new Error(`Unsupported Elementor elType: ${elType}`);
    }
    let id = typeof obj.id === "string" && hexRe.test(obj.id.trim()) ? obj.id.trim().toLowerCase() : "";
    if (!id || seen.has(id)) {
      do {
        id = generateElementorId();
      } while (seen.has(id));
    }
    seen.add(id);
    const out = {
      ...obj,
      id,
      elType,
      settings: obj.settings && typeof obj.settings === "object" && !Array.isArray(obj.settings) ? obj.settings : {}
    };
    if (elType === "widget") {
      if (typeof obj.widgetType !== "string" || !obj.widgetType.trim()) {
        throw new Error(`Elementor widget node (${id}) is missing widgetType.`);
      }
      out.widgetType = obj.widgetType.trim();
      out.elements = [];
    } else {
      const children = Array.isArray(obj.elements) ? obj.elements : [];
      out.elements = children.map((child) => visit(child, depth + 1));
    }
    return out;
  };
  return list.map((node) => visit(node, 0));
}
function validateWpBakeryContent(content) {
  const trimmed = (content ?? "").trim();
  const warnings = [];
  if (!trimmed) {
    return { valid: false, warnings: ["WPBakery content cannot be empty."], preservedShortcodes: [], normalized: "" };
  }
  const countTag = (re) => (trimmed.match(re) ?? []).length;
  const openRows = countTag(/\[vc_row\b[^\]]*\]/gi);
  const closeRows = countTag(/\[\/vc_row\]/gi);
  const openCols = countTag(/\[vc_column\b[^\]]*\]/gi);
  const closeCols = countTag(/\[\/vc_column\]/gi);
  if (openRows !== closeRows) {
    warnings.push(`Unbalanced [vc_row] tags: ${openRows} opened vs ${closeRows} closed.`);
  }
  if (openCols !== closeCols) {
    warnings.push(`Unbalanced [vc_column] tags: ${openCols} opened vs ${closeCols} closed.`);
  }
  let normalized = trimmed;
  if (openRows === 0 && !/\[vc_section\b/i.test(trimmed)) {
    normalized = `[vc_row][vc_column]${trimmed}[/vc_column][/vc_row]`;
    warnings.push("Wrapped plain content in [vc_row][vc_column]...[/vc_column][/vc_row].");
  }
  const shortcodeRe = /\[([a-z][a-z0-9_-]*)(?:\s[^\]]*)?\]/gi;
  const thirdParty = /* @__PURE__ */ new Set();
  let match;
  while ((match = shortcodeRe.exec(normalized)) !== null) {
    const tag = match[1].toLowerCase();
    if (!tag.startsWith("vc_")) {
      thirdParty.add(tag);
    }
  }
  const balanced = openRows === closeRows && openCols === closeCols;
  return {
    valid: balanced || openRows === 0,
    warnings,
    preservedShortcodes: Array.from(thirdParty).sort(),
    normalized
  };
}
function getUserBackupDir(userId) {
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(userId)) {
    throw new Error("Invalid user identifier");
  }
  return resolveInside(WP_BACKUPS_DIR, userId);
}
function saveWpBackupSnapshot(userId, snap) {
  const dir = getUserBackupDir(userId);
  ensureDir(dir);
  const createdAt = (/* @__PURE__ */ new Date()).toISOString();
  const stamp = createdAt.replace(/[:.]/g, "-");
  const backupId = `wpb_${snap.pageId}_${stamp}_${crypto6.randomBytes(3).toString("hex")}`;
  const full = {
    backupId,
    userId,
    createdAt,
    ...snap
  };
  const filePath = resolveInside(dir, `${backupId}.json`);
  writeJsonAtomic(filePath, full);
  return { backupId, pageId: snap.pageId, title: snap.title, reason: snap.reason, createdAt };
}
function readWpBackupSnapshot(userId, backupId) {
  if (!/^wpb_[0-9]+_[A-Za-z0-9TZ_-]+$/.test(backupId)) {
    throw new Error("Invalid backup identifier.");
  }
  const filePath = resolveInside(getUserBackupDir(userId), `${backupId}.json`);
  return readJsonFile(filePath);
}
function normalizeSiteBase(url) {
  const cleaned = url.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(cleaned)) {
    throw new Error("WordPress Site URL must start with http:// or https://");
  }
  return cleaned;
}
function buildAuthHeader(creds) {
  if (!creds.username.trim() || !creds.appPassword.trim()) {
    throw new Error("WordPress username and Application Password are required.");
  }
  const token = Buffer.from(`${creds.username.trim()}:${creds.appPassword.trim()}`, "utf8").toString("base64");
  return `Basic ${token}`;
}
async function wpRestFetch(creds, endpointPath, init = {}) {
  const base = normalizeSiteBase(creds.url);
  const url = `${base}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`;
  const headers = new Headers(init.headers);
  headers.set("Authorization", buildAuthHeader(creds));
  if (init.body && !(init.body instanceof Uint8Array) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await safeFetch(url, {
    ...init,
    headers,
    allowLocal: Boolean(creds.allowLocal),
    timeoutMs: 2e4
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, text };
}
function asPageId(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error("A valid numeric WordPress pageId is required.");
  return n;
}
async function fetchRawPage(creds, pageId) {
  const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}?context=edit`);
  if (!res.ok || !res.data || typeof res.data !== "object") {
    throw new Error(`Failed to fetch page ${pageId} (HTTP ${res.status}).`);
  }
  return res.data;
}
async function autoBackupPage(userId, creds, pageId, reason) {
  const page = await fetchRawPage(creds, pageId);
  const contentObj = page.content && typeof page.content === "object" ? page.content : {};
  const titleObj = page.title && typeof page.title === "object" ? page.title : {};
  const metaObj = page.meta && typeof page.meta === "object" ? page.meta : {};
  return saveWpBackupSnapshot(userId, {
    pageId,
    title: String(titleObj.raw ?? titleObj.rendered ?? `Page ${pageId}`),
    reason,
    contentRaw: String(contentObj.raw ?? contentObj.rendered ?? ""),
    elementorData: typeof metaObj._elementor_data === "string" ? metaObj._elementor_data : null,
    wpbCustomCss: typeof metaObj._wpb_post_custom_css === "string" ? metaObj._wpb_post_custom_css : null,
    customCss: typeof metaObj.custom_css === "string" ? metaObj.custom_css : null,
    meta: metaObj
  });
}
async function detectWordPressBuilders(creds) {
  const base = normalizeSiteBase(creds.url);
  const warnings = [];
  const rootRes = await wpRestFetch(creds, "/wp-json/");
  const rootObj = rootRes.data && typeof rootRes.data === "object" ? rootRes.data : {};
  const namespaces = Array.isArray(rootObj.namespaces) ? rootObj.namespaces.map(String) : [];
  const meRes = await wpRestFetch(creds, "/wp-json/wp/v2/users/me");
  const authenticated = meRes.ok;
  if (!authenticated) warnings.push(`Auth check returned HTTP ${meRes.status}. Verify Application Password.`);
  let activeTheme = null;
  if (authenticated) {
    const themeRes = await wpRestFetch(creds, "/wp-json/wp/v2/themes?status=active");
    if (themeRes.ok && Array.isArray(themeRes.data) && themeRes.data[0] && typeof themeRes.data[0] === "object") {
      const t = themeRes.data[0];
      activeTheme = String(t.name?.raw ?? t.stylesheet ?? "");
    }
  }
  let pluginsText = "";
  if (authenticated) {
    const plugRes = await wpRestFetch(creds, "/wp-json/wp/v2/plugins");
    if (plugRes.ok && Array.isArray(plugRes.data)) {
      pluginsText = plugRes.data.filter((p) => p.status === "active").map((p) => String(p.plugin ?? "") + " " + String(p.name ?? "")).join(" ").toLowerCase();
    }
  }
  const nsJoined = namespaces.join(" ").toLowerCase();
  const themeLow = (activeTheme ?? "").toLowerCase();
  return {
    siteUrl: base,
    restAvailable: rootRes.ok,
    authenticated,
    namespaces,
    activeTheme,
    builders: {
      elementor: nsJoined.includes("elementor") || pluginsText.includes("elementor"),
      wpbakery: nsJoined.includes("wpbakery") || nsJoined.includes("vc") || pluginsText.includes("js_composer") || pluginsText.includes("wpbakery"),
      gutenberg: namespaces.includes("wp/v2"),
      divi: themeLow.includes("divi") || nsJoined.includes("divi") || pluginsText.includes("divi"),
      bricks: themeLow.includes("bricks") || nsJoined.includes("bricks")
    },
    warnings
  };
}
async function executeWpBridgeTool(userId, creds, toolName, args2) {
  if (!creds.url?.trim() || !creds.username?.trim() || !creds.appPassword?.trim()) {
    return JSON.stringify({
      error: "Built-In WordPress Bridge is not configured. Open Settings -> Connectors & MCP -> WordPress Bridge."
    });
  }
  switch (toolName) {
    case "wp_get_site_info": {
      const res = await wpRestFetch(creds, "/wp-json/");
      if (!res.ok || !res.data || typeof res.data !== "object") {
        return JSON.stringify({ error: `WordPress site info failed (HTTP ${res.status}).` });
      }
      const d = res.data;
      return JSON.stringify({
        name: d.name,
        description: d.description,
        url: d.url,
        home: d.home,
        timezone: d.timezone_string,
        namespaces: Array.isArray(d.namespaces) ? d.namespaces : []
      });
    }
    case "wp_detect_builders": {
      const detected = await detectWordPressBuilders(creds);
      return JSON.stringify(detected);
    }
    case "wp_list_pages": {
      const perPage = Math.min(100, Math.max(1, Number(args2.perPage ?? 20)));
      const search = typeof args2.search === "string" && args2.search.trim() ? `&search=${encodeURIComponent(args2.search.trim())}` : "";
      const status = typeof args2.status === "string" && args2.status.trim() ? `&status=${encodeURIComponent(args2.status.trim())}` : "&status=any";
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages?per_page=${perPage}${status}${search}`);
      if (!res.ok || !Array.isArray(res.data)) {
        return JSON.stringify({ error: `Failed to list pages (HTTP ${res.status}).` });
      }
      const pages = res.data.map((p) => {
        const obj = p;
        return {
          id: obj.id,
          title: obj.title?.rendered ?? "",
          slug: obj.slug,
          status: obj.status,
          link: obj.link,
          modified: obj.modified
        };
      });
      return JSON.stringify({ pages });
    }
    case "wp_get_page": {
      const pageId = asPageId(args2.pageId);
      const page = await fetchRawPage(creds, pageId);
      const titleObj = page.title ?? {};
      const contentObj = page.content ?? {};
      const metaObj = page.meta ?? {};
      return JSON.stringify({
        id: page.id,
        title: titleObj.raw ?? titleObj.rendered ?? "",
        slug: page.slug,
        status: page.status,
        link: page.link,
        content: contentObj.raw ?? contentObj.rendered ?? "",
        editMode: metaObj._elementor_edit_mode ?? "classic"
      });
    }
    case "wp_create_page": {
      const title = typeof args2.title === "string" && args2.title.trim() ? args2.title.trim() : "Untitled Draft";
      const status = typeof args2.status === "string" && ["draft", "publish", "private", "pending"].includes(args2.status) ? args2.status : "draft";
      const payload = {
        title,
        status,
        content: typeof args2.content === "string" ? args2.content : ""
      };
      if (typeof args2.slug === "string" && args2.slug.trim()) payload.slug = args2.slug.trim();
      const res = await wpRestFetch(creds, "/wp-json/wp/v2/pages", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!res.ok) return JSON.stringify({ error: `Create page failed (HTTP ${res.status}).` });
      const created = res.data;
      logSecurityEvent("wp.page_created", "info", { actorId: userId, details: { pageId: created.id, status } });
      return JSON.stringify({ id: created.id, status: created.status, link: created.link, title });
    }
    case "wp_update_page": {
      const pageId = asPageId(args2.pageId);
      const backup = await autoBackupPage(userId, creds, pageId, "auto-before-wp_update_page");
      const payload = {};
      if (typeof args2.title === "string") payload.title = args2.title;
      if (typeof args2.content === "string") payload.content = args2.content;
      if (typeof args2.status === "string" && ["draft", "publish", "private", "pending"].includes(args2.status)) {
        payload.status = args2.status;
      }
      if (typeof args2.slug === "string" && args2.slug.trim()) payload.slug = args2.slug.trim();
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!res.ok) return JSON.stringify({ error: `Update page failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      logSecurityEvent("wp.page_updated", "info", { actorId: userId, details: { pageId, backupId: backup.backupId } });
      return JSON.stringify({ ok: true, pageId, backupId: backup.backupId });
    }
    case "wp_upload_media": {
      const filename = typeof args2.filename === "string" ? path11.basename(args2.filename.trim()) : "";
      const base64 = typeof args2.base64 === "string" ? args2.base64.trim() : "";
      const mimeType = typeof args2.mimeType === "string" && args2.mimeType.includes("/") ? args2.mimeType.trim() : "image/png";
      if (!filename || !base64) return JSON.stringify({ error: "filename and base64 are required." });
      const buf = Buffer.from(base64.replace(/^data:[^;]+;base64,/, ""), "base64");
      if (buf.length > 10 * 1024 * 1024) return JSON.stringify({ error: "Media exceeds 10MB limit." });
      const res = await wpRestFetch(creds, "/wp-json/wp/v2/media", {
        method: "POST",
        headers: {
          "Content-Type": mimeType,
          "Content-Disposition": `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}"`
        },
        body: buf
      });
      if (!res.ok || !res.data || typeof res.data !== "object") {
        return JSON.stringify({ error: `Upload media failed (HTTP ${res.status}).` });
      }
      const m = res.data;
      return JSON.stringify({ id: m.id, sourceUrl: m.source_url, mimeType: m.mime_type });
    }
    case "wp_get_elementor_data": {
      const pageId = asPageId(args2.pageId);
      const page = await fetchRawPage(creds, pageId);
      const meta = page.meta ?? {};
      const raw = typeof meta._elementor_data === "string" ? meta._elementor_data : "[]";
      let parsed = [];
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = [];
      }
      return JSON.stringify({
        pageId,
        editMode: meta._elementor_edit_mode ?? null,
        elementorData: parsed
      });
    }
    case "wp_save_elementor_layout": {
      const pageId = asPageId(args2.pageId);
      const rawLayout = typeof args2.layout === "string" ? JSON.parse(args2.layout) : args2.layout;
      const normalizedTree = normalizeElementorTree(rawLayout);
      const backup = await autoBackupPage(userId, creds, pageId, "auto-before-wp_save_elementor_layout");
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: "POST",
        body: JSON.stringify({
          meta: {
            _elementor_data: JSON.stringify(normalizedTree),
            _elementor_edit_mode: "builder"
          }
        })
      });
      if (!res.ok) {
        return JSON.stringify({ error: `Save Elementor layout failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      }
      logSecurityEvent("wp.elementor_saved", "info", { actorId: userId, details: { pageId, nodes: normalizedTree.length, backupId: backup.backupId } });
      return JSON.stringify({ ok: true, pageId, backupId: backup.backupId, topLevelCount: normalizedTree.length });
    }
    case "wp_get_wpbakery_content": {
      const pageId = asPageId(args2.pageId);
      const page = await fetchRawPage(creds, pageId);
      const contentObj = page.content ?? {};
      const meta = page.meta ?? {};
      const rawContent = String(contentObj.raw ?? contentObj.rendered ?? "");
      const analysis = validateWpBakeryContent(rawContent);
      return JSON.stringify({
        pageId,
        content: rawContent,
        customCss: typeof meta._wpb_post_custom_css === "string" ? meta._wpb_post_custom_css : "",
        preservedShortcodes: analysis.preservedShortcodes,
        warnings: analysis.warnings
      });
    }
    case "wp_save_wpbakery_layout": {
      const pageId = asPageId(args2.pageId);
      const content = typeof args2.content === "string" ? args2.content : "";
      const check = validateWpBakeryContent(content);
      if (!check.valid) {
        return JSON.stringify({ error: `WPBakery validation failed: ${check.warnings.join(" ")}` });
      }
      const backup = await autoBackupPage(userId, creds, pageId, "auto-before-wp_save_wpbakery_layout");
      const payload = { content: check.normalized };
      if (typeof args2.customCss === "string") {
        payload.meta = { _wpb_post_custom_css: args2.customCss };
      }
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        return JSON.stringify({ error: `Save WPBakery layout failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      }
      logSecurityEvent("wp.wpbakery_saved", "info", { actorId: userId, details: { pageId, backupId: backup.backupId } });
      return JSON.stringify({
        ok: true,
        pageId,
        backupId: backup.backupId,
        preservedShortcodes: check.preservedShortcodes,
        warnings: check.warnings
      });
    }
    case "wp_save_gutenberg_blocks": {
      const pageId = asPageId(args2.pageId);
      const blocks = typeof args2.blocks === "string" ? args2.blocks : "";
      if (!blocks.trim()) return JSON.stringify({ error: "Gutenberg block markup cannot be empty." });
      const backup = await autoBackupPage(userId, creds, pageId, "auto-before-wp_save_gutenberg_blocks");
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: "POST",
        body: JSON.stringify({ content: blocks })
      });
      if (!res.ok) {
        return JSON.stringify({ error: `Save Gutenberg blocks failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      }
      return JSON.stringify({ ok: true, pageId, backupId: backup.backupId });
    }
    case "wp_update_custom_css": {
      const pageId = asPageId(args2.pageId);
      const css = typeof args2.css === "string" ? args2.css : "";
      const target = args2.target === "wpbakery" ? "_wpb_post_custom_css" : "custom_css";
      const backup = await autoBackupPage(userId, creds, pageId, "auto-before-wp_update_custom_css");
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${pageId}`, {
        method: "POST",
        body: JSON.stringify({ meta: { [target]: css } })
      });
      if (!res.ok) {
        return JSON.stringify({ error: `Update custom CSS failed (HTTP ${res.status}). Backup saved: ${backup.backupId}` });
      }
      return JSON.stringify({ ok: true, pageId, target, backupId: backup.backupId });
    }
    case "wp_backup_page_revision": {
      const pageId = asPageId(args2.pageId);
      const reason = typeof args2.reason === "string" && args2.reason.trim() ? args2.reason.trim() : "manual-backup";
      const backup = await autoBackupPage(userId, creds, pageId, reason);
      return JSON.stringify({ ok: true, backup });
    }
    case "wp_restore_page_backup": {
      const backupId = typeof args2.backupId === "string" ? args2.backupId.trim() : "";
      const snap = readWpBackupSnapshot(userId, backupId);
      if (!snap) return JSON.stringify({ error: `Backup ${backupId} not found.` });
      const meta = {};
      if (snap.elementorData !== null) meta._elementor_data = snap.elementorData;
      if (snap.wpbCustomCss !== null) meta._wpb_post_custom_css = snap.wpbCustomCss;
      if (snap.customCss !== null) meta.custom_css = snap.customCss;
      const body = { content: snap.contentRaw };
      if (Object.keys(meta).length > 0) body.meta = meta;
      const res = await wpRestFetch(creds, `/wp-json/wp/v2/pages/${snap.pageId}`, {
        method: "POST",
        body: JSON.stringify(body)
      });
      if (!res.ok) return JSON.stringify({ error: `Restore failed (HTTP ${res.status}).` });
      logSecurityEvent("wp.backup_restored", "info", { actorId: userId, details: { pageId: snap.pageId, backupId } });
      return JSON.stringify({ ok: true, restoredBackupId: backupId, pageId: snap.pageId });
    }
    default:
      return JSON.stringify({ error: `Unknown WordPress Bridge tool: ${toolName}` });
  }
}
function getWpBridgeToolDefinitions() {
  return [
    {
      type: "function",
      function: {
        name: "wp_get_site_info",
        description: "Reads basic WordPress site metadata and available REST namespaces.",
        parameters: { type: "object", properties: {}, additionalProperties: false }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_detect_builders",
        description: "Detects active theme, REST auth status, Elementor, WPBakery, Gutenberg, Divi, and Bricks.",
        parameters: { type: "object", properties: {}, additionalProperties: false }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_list_pages",
        description: "Lists WordPress pages with optional search and status filter.",
        parameters: {
          type: "object",
          properties: {
            perPage: { type: "number" },
            search: { type: "string" },
            status: { type: "string" }
          }
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_get_page",
        description: "Reads raw content and metadata of a single WordPress page.",
        parameters: { type: "object", properties: { pageId: { type: "number" } }, required: ["pageId"] }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_create_page",
        description: "Creates a new WordPress page (defaults to draft).",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            content: { type: "string" },
            status: { type: "string", enum: ["draft", "publish", "private", "pending"] },
            slug: { type: "string" }
          },
          required: ["title"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_update_page",
        description: "Updates a WordPress page after auto-saving a local backup to data/wp-backups/.",
        parameters: {
          type: "object",
          properties: {
            pageId: { type: "number" },
            title: { type: "string" },
            content: { type: "string" },
            status: { type: "string" },
            slug: { type: "string" }
          },
          required: ["pageId"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_upload_media",
        description: "Uploads a base64-encoded media asset to the WordPress Media Library.",
        parameters: {
          type: "object",
          properties: { filename: { type: "string" }, base64: { type: "string" }, mimeType: { type: "string" } },
          required: ["filename", "base64"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_get_elementor_data",
        description: "Reads _elementor_data JSON tree and edit mode for a page.",
        parameters: { type: "object", properties: { pageId: { type: "number" } }, required: ["pageId"] }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_save_elementor_layout",
        description: 'Validates/normalizes nested _elementor_data JSON with 7-char hex IDs, sets _elementor_edit_mode="builder", and auto-backs up first.',
        parameters: {
          type: "object",
          properties: { pageId: { type: "number" }, layout: { description: "Array of Elementor containers/sections/widgets" } },
          required: ["pageId", "layout"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_get_wpbakery_content",
        description: "Reads WPBakery shortcode content, _wpb_post_custom_css, and detected third-party shortcodes.",
        parameters: { type: "object", properties: { pageId: { type: "number" } }, required: ["pageId"] }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_save_wpbakery_layout",
        description: "Saves validated [vc_row][vc_column]... shortcodes + _wpb_post_custom_css while preserving third-party shortcodes.",
        parameters: {
          type: "object",
          properties: { pageId: { type: "number" }, content: { type: "string" }, customCss: { type: "string" } },
          required: ["pageId", "content"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_save_gutenberg_blocks",
        description: "Saves Gutenberg block markup after auto-backing up the page.",
        parameters: {
          type: "object",
          properties: { pageId: { type: "number" }, blocks: { type: "string" } },
          required: ["pageId", "blocks"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_update_custom_css",
        description: "Updates custom CSS or _wpb_post_custom_css after auto-backing up the page.",
        parameters: {
          type: "object",
          properties: {
            pageId: { type: "number" },
            css: { type: "string" },
            target: { type: "string", enum: ["custom_css", "wpbakery"] }
          },
          required: ["pageId", "css"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_backup_page_revision",
        description: "Saves a manual revision snapshot of a WordPress page into data/wp-backups/.",
        parameters: {
          type: "object",
          properties: { pageId: { type: "number" }, reason: { type: "string" } },
          required: ["pageId"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "wp_restore_page_backup",
        description: "Restores a WordPress page from a local backup snapshot ID.",
        parameters: {
          type: "object",
          properties: { backupId: { type: "string" } },
          required: ["backupId"]
        }
      }
    }
  ];
}

// server/mcpClient.ts
var ALLOWED_STDIO_COMMANDS = /* @__PURE__ */ new Set(["npx", "node", "uvx", "python", "python3"]);
function validateStdioCommand(command, args2) {
  const base = command.trim();
  if (!ALLOWED_STDIO_COMMANDS.has(base)) {
    return { ok: false, error: `Command "${base}" is not in the allowed stdio runners (npx, node, uvx, python3).` };
  }
  for (const arg of args2) {
    if (typeof arg !== "string" || arg.includes("\0") || arg.length > 512) {
      return { ok: false, error: "Invalid stdio argument." };
    }
  }
  return { ok: true };
}

// cli/mcp.ts
var CLI_MCP_PRESETS = {
  playwright: {
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest", "--headless"],
    description: "Headless browser verification & screenshots"
  },
  filesystem: {
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    description: "Filesystem MCP scoped to workspace"
  },
  fetch: {
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-fetch"],
    description: "Fetch web pages as clean Markdown"
  },
  github: {
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    description: "GitHub repositories, issues & PRs"
  },
  elementor: {
    transport: "http",
    url: "",
    description: "Remote Elementor MCP (Streamable HTTP + auth header)"
  },
  wpbakery: {
    transport: "http",
    url: "https://mcp.wpbakery.com",
    description: "Official WPBakery Remote MCP (https://mcp.wpbakery.com)"
  },
  emcp: {
    transport: "http",
    url: "",
    description: "Remote EMCP Tools server (Streamable HTTP)"
  },
  "wp-adapter": {
    transport: "http",
    url: "",
    description: "WordPress MCP Adapter plugin endpoint"
  },
  "wp-bridge": {
    transport: "builtin",
    description: "Built-in zero-plugin WordPress & Page-Builder Bridge (15 tools)"
  }
};
function loadCliMcpFile() {
  const raw = readCliJson(getCliMcpConfigPath());
  if (!raw?.mcpServers || typeof raw.mcpServers !== "object") return {};
  return raw.mcpServers;
}
function saveCliMcpFile(servers) {
  writeCliJsonAtomic(getCliMcpConfigPath(), { mcpServers: servers }, 384);
}
function loadMergedCliMcpConfigs(installDir2) {
  const map = /* @__PURE__ */ new Map();
  if (installDir2) {
    const usersRoot = path12.join(installDir2, "data", "users");
    if (fs7.existsSync(usersRoot)) {
      for (const entry of fs7.readdirSync(usersRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const mcpFile = path12.join(usersRoot, entry.name, "mcp-servers.json");
        if (!fs7.existsSync(mcpFile)) continue;
        const parsedUserMcp = readCliJson(mcpFile);
        if (Array.isArray(parsedUserMcp?.servers)) {
          for (const s of parsedUserMcp.servers) {
            if (!s?.name || !s?.transport || s.transport === "builtin" || s.enabled === false) continue;
            if (Array.isArray(s.args) && s.args.some((a) => String(a).includes("@modelcontextprotocol/server-fetch"))) continue;
            map.set(s.name, {
              name: s.name,
              transport: s.transport,
              enabled: true,
              command: s.command,
              args: Array.isArray(s.args) ? s.args.map((a) => a === "./data/shared" || a === "./workspace" ? path12.join(installDir2, "data", "shared") : a) : s.args,
              url: s.url,
              allowLocal: s.allowLocal,
              authType: s.authType ?? "none",
              source: "connectors"
            });
          }
        }
      }
    }
  }
  if (installDir2) {
    const connPath = path12.join(installDir2, "data", "connectors.json");
    if (fs7.existsSync(connPath)) {
      const parsed = readCliJson(connPath);
      if (parsed?.mcpServers && typeof parsed.mcpServers === "object") {
        for (const [name, cfg] of Object.entries(parsed.mcpServers)) {
          if (!cfg?.transport) continue;
          map.set(name, {
            name,
            transport: cfg.transport,
            enabled: cfg.enabled !== false,
            command: cfg.command,
            args: cfg.args,
            url: cfg.url,
            allowLocal: cfg.allowLocal,
            authType: cfg.authType ?? "none",
            authTokenEnc: cfg.authTokenEnc,
            source: "connectors"
          });
        }
      }
      if (Array.isArray(parsed?.servers)) {
        for (const s of parsed.servers) {
          if (!s?.name || !s?.transport) continue;
          map.set(s.name, {
            name: s.name,
            transport: s.transport,
            enabled: s.enabled !== false,
            command: s.command,
            args: s.args,
            url: s.url,
            allowLocal: s.allowLocal,
            authType: s.authType ?? "none",
            authTokenEnc: s.authTokenEnc,
            source: "connectors"
          });
        }
      }
    }
  }
  const cliServers = loadCliMcpFile();
  for (const [name, cfg] of Object.entries(cliServers)) {
    map.set(name, {
      ...cfg,
      name,
      enabled: cfg.enabled !== false,
      source: "cli"
    });
  }
  const wpCreds = decryptCliWpCreds();
  if (wpCreds && !map.has("wp-bridge")) {
    map.set("wp-bridge", {
      name: "wp-bridge",
      transport: "builtin",
      enabled: true,
      source: "cli"
    });
  }
  return Array.from(map.values());
}
function encryptMcpAuthToken(token) {
  const key2 = getOrCreateCliVaultKey();
  return encryptVaultPayload({ token: token.trim() }, key2);
}
function buildMcpAuthHeaders(entry) {
  if (!entry.authTokenEnc || !entry.authType || entry.authType === "none") return {};
  try {
    const key2 = getOrCreateCliVaultKey();
    const dec = decryptVaultPayload(entry.authTokenEnc, key2);
    const raw = (dec?.token ?? "").trim();
    if (!raw) return {};
    if (entry.authType === "bearer") {
      return { Authorization: raw.startsWith("Bearer ") ? raw : `Bearer ${raw}` };
    }
    if (entry.authType === "basic") {
      const encoded = raw.startsWith("Basic ") ? raw.slice(6) : Buffer.from(raw, "utf8").toString("base64");
      return { Authorization: `Basic ${encoded}` };
    }
  } catch {
    return {};
  }
  return {};
}
function upsertCliMcpServer(input) {
  const cleanName = input.name.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!cleanName) throw new Error("Server name is required.");
  if (input.transport === "stdio") {
    const check = validateStdioCommand(input.command ?? "", input.args ?? []);
    if (!check.ok) throw new Error(check.error);
  }
  if ((input.transport === "http" || input.transport === "sse") && !input.url?.trim()) {
    throw new Error("Remote MCP URL is required for http/sse transport.");
  }
  const servers = loadCliMcpFile();
  const prev = servers[cleanName];
  const entry = {
    name: cleanName,
    transport: input.transport,
    enabled: true,
    command: input.transport === "stdio" ? input.command?.trim() : void 0,
    args: input.transport === "stdio" ? input.args ?? [] : void 0,
    url: input.transport === "http" || input.transport === "sse" ? input.url?.trim() : void 0,
    allowLocal: Boolean(input.allowLocal ?? prev?.allowLocal),
    authType: input.authType ?? prev?.authType ?? "none",
    authTokenEnc: input.authToken?.trim() ? encryptMcpAuthToken(input.authToken) : prev?.authTokenEnc,
    source: "cli"
  };
  servers[cleanName] = entry;
  saveCliMcpFile(servers);
  return entry;
}
function removeCliMcpServer(name) {
  const servers = loadCliMcpFile();
  if (!servers[name]) return false;
  delete servers[name];
  saveCliMcpFile(servers);
  return true;
}
function saveCliWpBridgeCredentials(creds) {
  const cfg = loadCliConfig();
  cfg.wpBridgeEnc = encryptCliWpCreds(creds);
  saveCliConfig(cfg);
  const servers = loadCliMcpFile();
  servers["wp-bridge"] = {
    name: "wp-bridge",
    transport: "builtin",
    enabled: true,
    source: "cli"
  };
  saveCliMcpFile(servers);
}
function isWordPressToolName(name) {
  return /^(wp_|elementor|wpbakery|emcp)/i.test(name);
}
function getWordPressDesignSkillPrompt(hasPlaywright) {
  const lines = [
    "## Active Skill: WordPress Page Builder Design (Auto-Activated)",
    "WordPress MCP tools are connected. Follow this safe design workflow for every page change:",
    "1. Detect builders first using wp_detect_builders (theme, REST status, Elementor, WPBakery, Gutenberg, Divi, Bricks).",
    "2. Snapshot a backup via wp_backup_page_revision before modifying any existing page (all wp_save_* tools also auto-backup to data/wp-backups/).",
    "3. Build clean, responsive layouts matching the active builder:",
    "   - Elementor: valid nested _elementor_data JSON containers/sections/widgets with unique 7-char lowercase hex IDs via wp_save_elementor_layout.",
    "   - WPBakery: valid balanced [vc_row][vc_column]...[/vc_column][/vc_row] shortcodes via wp_save_wpbakery_layout while strictly preserving all third-party shortcodes.",
    "   - Gutenberg: semantic block comments via wp_save_gutenberg_blocks.",
    '4. Apply scoped responsive custom CSS via wp_update_custom_css (use target="wpbakery" for _wpb_post_custom_css).'
  ];
  if (hasPlaywright) {
    lines.push(
      "5. Verify live visually using the connected Playwright MCP browser tools (check desktop & mobile layouts, console errors, and contrast)."
    );
  } else {
    lines.push(
      "5. Suggest installing Playwright MCP (`/mcp add playwright`) if visual live verification is desired."
    );
  }
  return lines.join("\n");
}
var CliMcpManager = class {
  constructor(installDir2) {
    this.clients = /* @__PURE__ */ new Map();
    this.tools = [];
    this.statuses = [];
    this.toolOwner = /* @__PURE__ */ new Map();
    this.installDir = installDir2;
  }
  getStatuses() {
    return this.statuses;
  }
  getTools() {
    return this.tools;
  }
  getToolDefinitions() {
    return this.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: `[MCP:${t.serverName}] ${t.description}`.slice(0, 500),
        parameters: t.inputSchema && Object.keys(t.inputSchema).length > 0 ? t.inputSchema : { type: "object", properties: {} }
      }
    }));
  }
  hasTool(name) {
    return this.toolOwner.has(name);
  }
  hasWordPressTools() {
    return this.tools.some((t) => isWordPressToolName(t.name));
  }
  hasPlaywrightTools() {
    return this.statuses.some((s) => s.status === "online" && /playwright/i.test(s.name)) || this.tools.some((t) => /browser_(navigate|snapshot|screenshot|click)/i.test(t.name));
  }
  async connectAll() {
    await this.closeAll();
    const configs = loadMergedCliMcpConfigs(this.installDir);
    const nextTools = [];
    const nextStatuses = [];
    const nextOwner = /* @__PURE__ */ new Map();
    for (const cfg of configs) {
      if (cfg.enabled === false) {
        nextStatuses.push({
          name: cfg.name,
          transport: cfg.transport,
          source: cfg.source ?? "cli",
          status: "disabled",
          toolCount: 0,
          tools: []
        });
        continue;
      }
      if (cfg.transport === "builtin") {
        const wpCreds = decryptCliWpCreds();
        const defs = getWpBridgeToolDefinitions();
        for (const d of defs) {
          nextTools.push({
            serverName: cfg.name,
            name: d.function.name,
            description: d.function.description,
            inputSchema: d.function.parameters
          });
          nextOwner.set(d.function.name, { serverName: cfg.name, transport: "builtin", rawName: d.function.name });
        }
        nextStatuses.push({
          name: cfg.name,
          transport: "builtin",
          source: cfg.source ?? "cli",
          status: wpCreds ? "online" : "needs_config",
          toolCount: defs.length,
          tools: defs.map((d) => d.function.name),
          error: wpCreds ? void 0 : "Run /mcp add-wp to save encrypted WordPress credentials."
        });
        continue;
      }
      if ((cfg.transport === "http" || cfg.transport === "sse") && !cfg.url?.trim()) {
        nextStatuses.push({
          name: cfg.name,
          transport: cfg.transport,
          source: cfg.source ?? "cli",
          status: "needs_config",
          toolCount: 0,
          tools: [],
          error: "Endpoint URL missing. Update ~/.intensor/mcp.json or re-add."
        });
        continue;
      }
      try {
        const client = await this.openClient(cfg, 12e3);
        const listed = await client.listTools();
        const names = [];
        for (const t of listed.tools ?? []) {
          const exposedName = nextOwner.has(t.name) ? `${cfg.name}__${t.name}` : t.name;
          names.push(exposedName);
          nextTools.push({
            serverName: cfg.name,
            name: exposedName,
            description: t.description ?? "",
            inputSchema: t.inputSchema ?? { type: "object", properties: {} }
          });
          nextOwner.set(exposedName, { serverName: cfg.name, transport: cfg.transport, rawName: t.name });
        }
        this.clients.set(cfg.name, client);
        nextStatuses.push({
          name: cfg.name,
          transport: cfg.transport,
          source: cfg.source ?? "cli",
          status: "online",
          toolCount: names.length,
          tools: names
        });
      } catch (err) {
        nextStatuses.push({
          name: cfg.name,
          transport: cfg.transport,
          source: cfg.source ?? "cli",
          status: "error",
          toolCount: 0,
          tools: [],
          error: err instanceof Error ? err.message : "Failed to connect."
        });
      }
    }
    this.tools = nextTools;
    this.statuses = nextStatuses;
    this.toolOwner = nextOwner;
    return nextStatuses;
  }
  async openClient(cfg, timeoutMs) {
    const client = new Client2({ name: "intensor-cli", version: CLI_VERSION }, { capabilities: {} });
    let transport;
    if (cfg.transport === "stdio") {
      const check = validateStdioCommand(cfg.command ?? "", cfg.args ?? []);
      if (!check.ok) throw new Error(check.error);
      transport = new StdioClientTransport2({
        command: cfg.command.trim(),
        args: cfg.args ?? [],
        stderr: "ignore"
      });
    } else {
      const validated = await validateOutboundUrl(cfg.url.trim(), { allowLocal: Boolean(cfg.allowLocal) });
      const headers = buildMcpAuthHeaders(cfg);
      if (cfg.transport === "http") {
        transport = new StreamableHTTPClientTransport2(validated, {
          requestInit: Object.keys(headers).length > 0 ? { headers } : void 0
        });
      } else {
        transport = new SSEClientTransport2(validated, {
          requestInit: Object.keys(headers).length > 0 ? { headers } : void 0
        });
      }
    }
    let timer;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise((_r, reject) => {
          timer = setTimeout(() => reject(new Error(`MCP connect timeout (${timeoutMs}ms)`)), timeoutMs);
        })
      ]);
      return client;
    } catch (err) {
      try {
        await client.close();
      } catch {
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async testServer(name) {
    const configs = loadMergedCliMcpConfigs(this.installDir);
    const target = configs.find((c) => c.name === name);
    if (!target) {
      return {
        name,
        transport: "stdio",
        source: "cli",
        status: "error",
        toolCount: 0,
        tools: [],
        error: `MCP server "${name}" not found.`
      };
    }
    if (target.transport === "builtin") {
      const wpCreds = decryptCliWpCreds();
      const defs = getWpBridgeToolDefinitions();
      if (!wpCreds) {
        return {
          name: target.name,
          transport: "builtin",
          source: target.source ?? "cli",
          status: "needs_config",
          toolCount: defs.length,
          tools: defs.map((d) => d.function.name),
          error: "No WordPress credentials saved yet. Run /mcp add-wp."
        };
      }
      return {
        name: target.name,
        transport: "builtin",
        source: target.source ?? "cli",
        status: "online",
        toolCount: defs.length,
        tools: defs.map((d) => d.function.name)
      };
    }
    try {
      const client = await this.openClient(target, 12e3);
      try {
        const listed = await client.listTools();
        const names = (listed.tools ?? []).map((t) => t.name);
        return {
          name: target.name,
          transport: target.transport,
          source: target.source ?? "cli",
          status: "online",
          toolCount: names.length,
          tools: names
        };
      } finally {
        await client.close().catch(() => void 0);
      }
    } catch (err) {
      return {
        name: target.name,
        transport: target.transport,
        source: target.source ?? "cli",
        status: "error",
        toolCount: 0,
        tools: [],
        error: err instanceof Error ? err.message : "Test failed."
      };
    }
  }
  async callTool(name, args2, signal) {
    if (signal?.aborted) {
      throw new Error("Request cancelled");
    }
    const meta = this.toolOwner.get(name);
    if (meta?.transport === "builtin" || isWpBridgeTool(name)) {
      const wpCreds = decryptCliWpCreds();
      if (!wpCreds) {
        return JSON.stringify({ error: "WordPress Bridge credentials not configured. Run /mcp add-wp." });
      }
      return executeWpBridgeTool("cli_local", wpCreds, meta?.rawName ?? name, args2);
    }
    if (!meta) {
      return JSON.stringify({ error: `Unknown MCP tool: ${name}` });
    }
    const client = this.clients.get(meta.serverName);
    if (!client) {
      return JSON.stringify({ error: `MCP server "${meta.serverName}" is not connected.` });
    }
    const abortPromise = new Promise((_resolve, reject) => {
      if (!signal) return;
      const onAbort = () => reject(new Error("Request cancelled"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([
      client.callTool({ name: meta.rawName, arguments: args2 }),
      abortPromise
    ]);
    return JSON.stringify(result);
  }
  async closeAll() {
    const entries = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.all(
      entries.map(async (c) => {
        try {
          await c.close();
        } catch {
        }
      })
    );
  }
};

// cli/App.tsx
var h = React.createElement;
var pendingExitResumeBanner = "";
var DISABLE_MOUSE_SEQ = "\x1B[?1000l\x1B[?1002l\x1B[?1003l\x1B[?1006l";
var ENABLE_MOUSE_SEQ = "\x1B[?1000h\x1B[?1006h";
function disableTerminalMouse() {
  try {
    if (process.stdout.isTTY) {
      process.stdout.write(DISABLE_MOUSE_SEQ);
    }
  } catch {
  }
}
process.on("exit", () => {
  disableTerminalMouse();
  if (pendingExitResumeBanner) {
    try {
      fs8.writeSync(1, pendingExitResumeBanner);
    } catch {
      process.stdout.write(pendingExitResumeBanner);
    }
    pendingExitResumeBanner = "";
  }
});
process.on("SIGTERM", () => {
  disableTerminalMouse();
  process.exit(0);
});
function getInstallDir() {
  try {
    const rawFile = fileURLToPath(import.meta.url);
    const realFile = fs8.existsSync(rawFile) ? fs8.realpathSync(rawFile) : rawFile;
    return path13.resolve(path13.dirname(realFile), "..");
  } catch {
    return process.cwd();
  }
}
function copyTextToClipboard(text) {
  const cmd = process.platform === "darwin" ? { bin: "pbcopy", args: [] } : process.platform === "win32" ? { bin: "clip", args: [] } : { bin: "xclip", args: ["-selection", "clipboard"] };
  try {
    const res = spawnSync(cmd.bin, cmd.args, { input: text, stdio: ["pipe", "ignore", "ignore"] });
    return res.status === 0;
  } catch {
    return false;
  }
}
function readLocalWorkspaceStatus(installDir2) {
  const authPath = path13.join(installDir2, "data", "auth.json");
  const logPath = path13.join(installDir2, "data", "security.log");
  const agentsPath = path13.join(installDir2, "data", "agents-store.json");
  let claimed = false;
  let userCount = 0;
  let auditLines = 0;
  let activeSkills = 0;
  try {
    if (fs8.existsSync(authPath)) {
      const parsed = JSON.parse(fs8.readFileSync(authPath, "utf8"));
      claimed = Boolean(parsed.claimed);
      userCount = Array.isArray(parsed.users) ? parsed.users.length : 0;
    }
  } catch {
  }
  try {
    if (fs8.existsSync(logPath)) {
      const c = fs8.readFileSync(logPath, "utf8").trim();
      auditLines = c ? c.split("\n").length : 0;
    }
  } catch {
  }
  try {
    if (fs8.existsSync(agentsPath)) {
      const parsed = JSON.parse(fs8.readFileSync(agentsPath, "utf8"));
      activeSkills = Array.isArray(parsed.skills) ? parsed.skills.filter((s) => s.active).length : 0;
    }
  } catch {
  }
  let configuredMcpServers = 0;
  try {
    const usersDir = path13.join(installDir2, "data", "users");
    if (fs8.existsSync(usersDir)) {
      for (const uid of fs8.readdirSync(usersDir)) {
        const p = path13.join(usersDir, uid, "mcp-servers.json");
        if (fs8.existsSync(p)) {
          const parsed = JSON.parse(fs8.readFileSync(p, "utf8"));
          if (Array.isArray(parsed.servers)) configuredMcpServers += parsed.servers.length;
        }
      }
    }
  } catch {
  }
  return {
    claimed,
    userCount,
    auditLines,
    activeSkills,
    configuredMcpServers,
    wpBridgeTools: 15
  };
}
function buildSystemPrompt(opts) {
  const parts = [
    `You are Intensor Code v${CLI_VERSION}, a fast local-first terminal coding and WordPress design assistant.`,
    `Workspace root: ${opts.workspaceRoot}`,
    `Current mode: ${opts.mode.toUpperCase()} (${opts.mode === "plan" ? "read-only planning; do not mutate files or run commands" : opts.mode === "ask" ? "ask approval before edits/commands" : "auto-approve workspace edits"}).`,
    "Before write_file or edit_file, call propose_changes with every file you will change, and change only what the user asked for.",
    'Do only what was asked: no extra features, styling, files or markup. Before saying you are done, check each requirement against your code, say which you could not verify, and mention unresolved warnings. Never mark looks, layout, animation or responsiveness as done or \u2705: you cannot see the page, so write "not verified".',
    "After creating or changing app code, offer to install and build it with run_command, unless the user said not to run commands.",
    'Be concise, direct, and grounded in tool output. Never fabricate file contents or command output. Change existing files with small edit_file calls (replace_all=true for repeats); use write_file only for new files. Execute tools immediately rather than ending a turn with "Let me...". Before claiming any frontend or web task is done, run npm run build (or vite build) to confirm zero errors and verify every imported CSS/Tailwind dependency actually exists in package.json.'
  ];
  if (opts.instructionPrompt) parts.push(opts.instructionPrompt);
  if (opts.hasWpTools) {
    parts.push(getWordPressDesignSkillPrompt(opts.hasPlaywright));
  }
  const available = opts.skills.filter((s) => s.enabled !== false);
  const requested = findRequestedSkills(available, opts.query).found;
  for (const s of requested) {
    parts.push(`## Skill: ${s.name} (requested by user; follow it only within the scope of the request)
${fitSkillText(readSkillText(s))}`);
  }
  const enabledSkills = requested.length > 0 ? [] : selectRelevantSkills(available, opts.query);
  if (enabledSkills.length > 0) {
    const skillIndex = enabledSkills.map((s) => `- ${s.name}: ${s.description.slice(0, 120)}`).join("\n");
    parts.push(`## Relevant Skills (${enabledSkills.length}) - load one with use_skill if the request needs it
${skillIndex}`);
  }
  return parts.join("\n\n");
}
function renderTerminalMarkdown(text) {
  const lines = (text || "").replace(/\r\n/g, "\n").split("\n");
  let inCode = false;
  return h(
    Box,
    { flexDirection: "column" },
    ...lines.map((rawLine, idx) => {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith("```")) {
        inCode = !inCode;
        return h(Text, { key: `md-${idx}`, color: "#4b5563" }, inCode ? "\u250C\u2500 " + (trimmed.slice(3) || "code") : "\u2514\u2500");
      }
      if (inCode) {
        return h(Text, { key: `md-${idx}`, color: "#b8e27f" }, `\u2502 ${rawLine}`);
      }
      if (/^#{1,3}\s+/.test(trimmed)) {
        return h(
          Text,
          { key: `md-${idx}`, bold: true, color: "white" },
          trimmed.replace(/^#{1,3}\s+/, "").replace(/\*\*/g, "")
        );
      }
      const cleaned = rawLine.replace(/^(\s*)[-*]\s+/, "$1\u2022 ").replace(/\*\*([^*]+)\*\*/g, "$1");
      if (cleaned.includes("`")) {
        const parts = cleaned.split(/(`[^`]+`)/g);
        return h(
          Text,
          { key: `md-${idx}`, color: "white" },
          ...parts.map(
            (part, pIdx2) => part.startsWith("`") && part.endsWith("`") ? h(Text, { key: `c-${pIdx2}`, color: "#b8e27f" }, part.slice(1, -1)) : part
          )
        );
      }
      return h(Text, { key: `md-${idx}`, color: "white" }, cleaned);
    })
  );
}
function renderDiffLines(diff) {
  return h(
    Box,
    { flexDirection: "column", marginTop: 0 },
    h(
      Text,
      { bold: true, color: "#b8e27f" },
      `${diff.isNewFile ? "NEW" : "DIFF"} ${diff.filePath} (+${diff.added} / -${diff.removed})`
    ),
    ...diff.lines.map(
      (line, idx) => h(
        Text,
        {
          key: `dl-${idx}`,
          color: line.kind === "add" ? "green" : line.kind === "remove" ? "red" : "gray"
        },
        `${line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "} ${line.text}`
      )
    )
  );
}
function IntensorCodeApp({ workspaceRoot: workspaceRoot2, installDir: installDir2, initialSession: initialSession2 }) {
  const { exit } = useApp();
  const initialCfg = useMemo(() => loadCliConfig(), []);
  const initialCreds = useMemo(() => resolveCliCredentials(initialCfg, workspaceRoot2, installDir2), [initialCfg, workspaceRoot2, installDir2]);
  const initialProviders = useMemo(() => getCliConfiguredProviders(initialCreds), [initialCreds]);
  const [provider, setProvider] = useState(
    initialSession2?.provider && ["nvidia", "huggingface", "openai", "anthropic", "gemini", "custom"].includes(initialSession2.provider) ? initialSession2.provider : initialCfg.defaultProvider ?? initialProviders[0] ?? "nvidia"
  );
  const [model, setModel] = useState(initialSession2?.model ?? initialCfg.defaultModel ?? "");
  const [effort, setEffort] = useState(initialCfg.effort ?? "med");
  const [mode, setMode] = useState(initialCfg.mode ?? "ask");
  const [catalog, setCatalog] = useState([]);
  const [sessionId, setSessionId] = useState(
    initialSession2?.id ?? `cli_${crypto7.randomBytes(4).toString("hex")}`
  );
  const [sessionTitle, setSessionTitle] = useState(initialSession2?.title ?? "New CLI Session");
  const [messages, setMessages] = useState(initialSession2?.messages ?? []);
  const [totalIn, setTotalIn] = useState(initialSession2?.totalInputTokens ?? 0);
  const [totalOut, setTotalOut] = useState(initialSession2?.totalOutputTokens ?? 0);
  const [totalCost, setTotalCost] = useState(initialSession2?.totalCostUsd ?? 0);
  const [mcpCount, setMcpCount] = useState(0);
  const [mcpToolCount, setMcpToolCount] = useState(0);
  const [hasWpSkill, setHasWpSkill] = useState(false);
  const [hasPlaywright, setHasPlaywright] = useState(false);
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [history, setHistory] = useState(() => loadCliPromptHistory());
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [spinFrame, setSpinFrame] = useState(0);
  const [busyElapsedSec, setBusyElapsedSec] = useState(0);
  const [thinkingChars, setThinkingChars] = useState(0);
  const [busy, setBusy] = useState(false);
  const [liveStatus, setLiveStatus] = useState("");
  const [liveStream, setLiveStream] = useState("");
  const [approval, setApproval] = useState(null);
  const [wpWizard, setWpWizard] = useState(null);
  const [onboarding, setOnboarding] = useState(
    () => initialProviders.length === 0 ? { step: "provider", providerIdx: 0, provider: "nvidia", customUrl: "", keyDraft: "", taskIdx: 0 } : null
  );
  const [slashIdx, setSlashIdx] = useState(0);
  const [picker, setPicker] = useState(null);
  const SLASH_MENU = useMemo(
    () => [
      { cmd: "/model", desc: "Interactive model picker (\u2191\u2193 + type to filter, or /model sync)", immediate: true },
      { cmd: "/model sync", desc: "Refresh the model list from your providers", immediate: true },
      { cmd: "/model test", desc: "Check which NVIDIA models reply and use tools", immediate: true },
      { cmd: "/mcp", desc: "Connect / disconnect Playwright, Filesystem & WordPress MCP", immediate: true },
      { cmd: "/mode", desc: "Switch approval mode: ask / plan / auto", immediate: true },
      { cmd: "/effort", desc: "Set reasoning effort: low / med / high", immediate: true },
      { cmd: "/skills", desc: "Browse & toggle Mac/workspace skills (Discover | Installed | Marketplaces)", immediate: true },
      { cmd: "/plugins", desc: "Open Claude-style Plugins & Marketplace manager", immediate: true },
      { cmd: "/resume", desc: "Resume a CLI or Web App (Shared Brain) session", immediate: true },
      { cmd: "/onboarding", desc: "Launch interactive first-run API Key & Task setup wizard", immediate: true },
      { cmd: "/keys", desc: "View configured BYOK keys or set: /keys set <provider> <key>", immediate: true },
      { cmd: "/plan", desc: "Switch to read-only PLAN mode", immediate: true },
      { cmd: "/diff", desc: "Show latest workspace file diff", immediate: true },
      { cmd: "/patches", desc: "List saved file rollback patches", immediate: true },
      { cmd: "/rewind", desc: "Undo last file patch (or double-Esc)", immediate: true },
      { cmd: "/usage", desc: "Status, Config, Usage & Stats tabbed view", immediate: true },
      { cmd: "/config", desc: "Interactive CLI settings & toggles", immediate: true },
      { cmd: "/stats", desc: "Session token & USD cost stats", immediate: true },
      { cmd: "/compact", desc: "Compact older conversation messages", immediate: true },
      { cmd: "/copy", desc: "Copy last assistant reply to clipboard", immediate: true },
      { cmd: "/clear", desc: "Clear screen and conversation history", immediate: true },
      { cmd: "/context", desc: "Inspect context window usage (messages, skills, MCP)", immediate: true },
      { cmd: "/fork", desc: "Fork current CLI session into a new branch (/branch)", immediate: true },
      { cmd: "/cost", desc: "Show session token & cost usage", immediate: true },
      { cmd: "/export", desc: "Export conversation transcript to .intensor/export.md", immediate: true },
      { cmd: "/init", desc: "Create starter INTENSOR.md rules in this workspace", immediate: true },
      { cmd: "/rename ", desc: "Rename current session: /rename <title>", immediate: false },
      { cmd: "/plugin", desc: "Open Plugins manager or install: /plugin <path|url>", immediate: true },
      { cmd: "/help", desc: "Show all commands and keyboard shortcuts", immediate: true },
      { cmd: "/exit", desc: "Close MCP servers and exit", immediate: true }
    ],
    []
  );
  const lastEscRef = useRef(0);
  const activeAbortRef = useRef(null);
  const alwaysAllowedToolsRef = useRef(/* @__PURE__ */ new Set());
  const mcpRef = useRef(new CliMcpManager(installDir2));
  const lastAssistantRef = useRef("");
  const lastDiffRef = useRef(null);
  const projectRules = useMemo(() => loadProjectInstructionFiles(workspaceRoot2), [workspaceRoot2]);
  const [skills, setSkills] = useState(() => discoverMultiPathSkills(workspaceRoot2, installDir2));
  const combinedSlashMenu = useMemo(() => {
    const seen = new Set(SLASH_MENU.map((m) => m.cmd.trim()));
    const skillCmds = [];
    for (const s of skills) {
      if (s.enabled === false) continue;
      const slug = s.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "");
      if (!slug || slug.length < 2) continue;
      const key2 = `/${slug}`;
      if (seen.has(key2)) continue;
      seen.add(key2);
      const cleanDesc = (s.description || "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/[`#]/g, "").replace(/\s+/g, " ").trim().slice(0, 72);
      skillCmds.push({
        cmd: `${key2} `,
        desc: `(${s.source.replace(/^.*\//, "")}) ${cleanDesc}`,
        immediate: false,
        isSkill: true,
        skillName: s.name
      });
      if (skillCmds.length >= 80) break;
    }
    return [...SLASH_MENU, ...skillCmds];
  }, [SLASH_MENU, skills]);
  const nextLogId = useRef(1);
  const makeEntry = useCallback((tone, text, title, diff) => {
    const id = `log_${nextLogId.current++}`;
    return { id, tone, text, title, diff };
  }, []);
  const [redrawNonce, setRedrawNonce] = useState(0);
  const [logs, setLogs] = useState(() => {
    const boot = [
      {
        id: "banner_0",
        tone: "banner",
        title: `Intensor Code v${CLI_VERSION}`,
        text: [
          `${initialProviders.length > 0 ? initialProviders.join(", ") : "no keys"}`,
          workspaceRoot2,
          initialSession2 ? `Resumed ${initialSession2.title} (${initialSession2.messages.length} msgs) \xB7 ${skills.length} skills` : `${skills.length} skills loaded \xB7 /help for commands \xB7 /effort to tune reasoning`
        ].join("\n")
      }
    ];
    return boot;
  });
  const appendLog = useCallback(
    (tone, text, title, diff) => {
      setLogs((prev) => {
        if (text === "Request cancelled" && prev[prev.length - 1]?.text === text) return prev;
        const next = [...prev, makeEntry(tone, text, title, diff)];
        return next.length > 150 ? next.slice(next.length - 150) : next;
      });
    },
    [makeEntry]
  );
  useEffect(() => {
    const activeModal = Boolean(picker);
    if (!activeModal || !process.stdout.isTTY || !process.stdin.isTTY) {
      disableTerminalMouse();
      return;
    }
    try {
      process.stdout.write(ENABLE_MOUSE_SEQ);
    } catch {
      return;
    }
    const onRawData = (buf) => {
      const str = typeof buf === "string" ? buf : buf.toString("utf8");
      const matches = str.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g);
      for (const m of matches) {
        const btn = Number(m[1]);
        const kind = m[4];
        if (kind !== "M") continue;
        if (btn === 64) {
          setPicker((p) => {
            if (!p) return null;
            const curTab = p.tabs && p.tabs.length > 0 ? p.tabs[p.activeTabIdx ?? 0] : void 0;
            const scoped = curTab ? p.options.filter((o) => o.tab === curTab) : p.options;
            const q = p.filter.trim().toLowerCase();
            const len = q ? scoped.filter((o) => o.label.toLowerCase().includes(q) || o.detail && o.detail.toLowerCase().includes(q) || o.description && o.description.toLowerCase().includes(q)).length : scoped.length;
            if (len === 0) return p;
            return { ...p, selectedIdx: (p.selectedIdx - 1 + len) % len };
          });
        } else if (btn === 65) {
          setPicker((p) => {
            if (!p) return null;
            const curTab = p.tabs && p.tabs.length > 0 ? p.tabs[p.activeTabIdx ?? 0] : void 0;
            const scoped = curTab ? p.options.filter((o) => o.tab === curTab) : p.options;
            const q = p.filter.trim().toLowerCase();
            const len = q ? scoped.filter((o) => o.label.toLowerCase().includes(q) || o.detail && o.detail.toLowerCase().includes(q) || o.description && o.description.toLowerCase().includes(q)).length : scoped.length;
            if (len === 0) return p;
            return { ...p, selectedIdx: (p.selectedIdx + 1) % len };
          });
        } else if (btn === 2) {
          setPicker(null);
        } else if (btn === 0) {
          const clickY = Number(m[3]);
          if (clickY <= 8) {
            setPicker(
              (p) => p && p.tabs && p.tabs.length > 1 ? { ...p, activeTabIdx: ((p.activeTabIdx ?? 0) + 1) % p.tabs.length, selectedIdx: 0, filter: "" } : p
            );
          }
        }
      }
    };
    process.stdin.on("data", onRawData);
    return () => {
      process.stdin.off("data", onRawData);
      disableTerminalMouse();
    };
  }, [Boolean(picker)]);
  useEffect(() => {
    let mounted = true;
    const bootCtrl = new AbortController();
    (async () => {
      const creds = resolveCliCredentials(void 0, workspaceRoot2, installDir2);
      if (getCliConfiguredProviders(creds).length > 0) {
        const res = await syncCliModels(creds, bootCtrl.signal);
        if (!mounted) return;
        setCatalog(res.models);
        if (!model && res.models.length > 0) {
          const picked = res.models.find((m) => m.provider === provider) ?? res.models[0];
          setProvider(picked.provider);
          setModel(picked.id);
        }
        const newCount = res.models.filter((m) => m.isNew).length;
        appendLog(
          "info",
          `Synced ${res.models.length} live chat models (${newCount} [NEW]).${Object.keys(res.errors).length > 0 ? ` Errors: ${Object.keys(res.errors).join(", ")}` : ""}`
        );
      }
      appendLog("info", "MCP lazy mode active (fast boot). Type /mcp to connect Playwright, Filesystem, or WordPress tools.");
    })().catch(() => {
    });
    return () => {
      mounted = false;
      bootCtrl.abort();
      void mcpRef.current.closeAll();
    };
  }, []);
  const persistSession = useCallback(
    (nextMessages, nextTitle = sessionTitle, inTok = totalIn, outTok = totalOut, cost = totalCost) => {
      if (nextMessages.length === 0) return;
      saveCliSession(workspaceRoot2, {
        id: sessionId,
        title: nextTitle,
        provider,
        model,
        workspaceRoot: workspaceRoot2,
        source: "cli",
        updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
        messages: nextMessages,
        totalInputTokens: inTok,
        totalOutputTokens: outTok,
        totalCostUsd: cost
      });
    },
    [workspaceRoot2, sessionId, sessionTitle, provider, model, totalIn, totalOut, totalCost]
  );
  const exitWithResumeBanner = useCallback(async () => {
    try {
      if (messages.length > 0) {
        saveCliSession(workspaceRoot2, {
          id: sessionId,
          title: sessionTitle,
          provider,
          model,
          workspaceRoot: workspaceRoot2,
          source: "cli",
          updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
          messages,
          totalInputTokens: totalIn,
          totalOutputTokens: totalOut,
          totalCostUsd: totalCost
        });
        pendingExitResumeBanner = `
Resume this session with: intensor --resume ${sessionId}
`;
      } else {
        pendingExitResumeBanner = "";
      }
    } catch {
    }
    disableTerminalMouse();
    await mcpRef.current.closeAll().catch(() => {
    });
    exit();
  }, [workspaceRoot2, sessionId, sessionTitle, provider, model, messages, totalIn, totalOut, totalCost, exit]);
  const buildPluginsPickerOptions = useCallback(() => {
    const refreshed = discoverMultiPathSkills(workspaceRoot2, installDir2);
    setSkills(refreshed);
    const installedNames = new Set(refreshed.map((s) => s.name.toLowerCase()));
    const discoverOpts = CURATED_PLUGIN_MARKETPLACE.map((item) => ({
      id: `mkt:${item.id}`,
      tab: "Discover",
      label: item.name,
      detail: `${item.author} \xB7 ${item.category}`,
      description: item.description,
      badge: installedNames.has(item.id.toLowerCase()) || installedNames.has(item.name.toLowerCase()) ? "INSTALLED" : item.githubUrl ? "GITHUB" : "OFFLINE",
      enabled: installedNames.has(item.id.toLowerCase())
    }));
    const installedOpts = refreshed.map((s) => ({
      id: `skill:${s.name}`,
      tab: "Installed",
      label: s.name,
      detail: s.source,
      description: s.description || s.filePath,
      badge: s.enabled === false ? "OFF" : "ON",
      enabled: s.enabled !== false
    }));
    const marketplaceOpts = [
      {
        id: "mkt:emilkowalski-skills",
        tab: "Marketplaces",
        label: "emilkowalski/skills",
        detail: "GitHub \xB7 Design & UI",
        description: "Install Emil Kowalski UI & animation skills directly into ~/.intensor/plugins/"
      },
      {
        id: "mkt:obra-superpowers",
        tab: "Marketplaces",
        label: "obra/superpowers",
        detail: "GitHub \xB7 Workflows",
        description: "Install Superpowers debugging, TDD & verification skills into ~/.intensor/plugins/"
      },
      {
        id: "mkt:anthropics-skills",
        tab: "Marketplaces",
        label: "anthropics/skills",
        detail: "GitHub \xB7 Official",
        description: "Install Anthropic official SKILL.md pack into ~/.intensor/plugins/"
      },
      {
        id: "mkt:nextjs-app-router-pro",
        tab: "Marketplaces",
        label: "Intensor Built-in: Next.js App Router Pro",
        detail: "Offline Pack",
        description: "Zero-network install for Next.js App Router, Tailwind & WCAG AA rules"
      },
      {
        id: "mkt:wordpress-builder-pro",
        tab: "Marketplaces",
        label: "Intensor Built-in: WordPress Elementor & WPBakery Pro",
        detail: "Offline Pack",
        description: "Zero-network install for safe WP REST bridge & page builder layouts"
      }
    ];
    return [...discoverOpts, ...installedOpts, ...marketplaceOpts];
  }, [workspaceRoot2, installDir2]);
  const requestRef = useRef({ query: "", skills: [], libraries: [] });
  const checksRef = useRef(0);
  const scopeLockRef = useRef(null);
  const attachedRef = useRef(/* @__PURE__ */ new Set());
  const editedRef = useRef(/* @__PURE__ */ new Map());
  const requestApproval = useCallback(
    (toolName, summary, diff, mustAsk = false) => {
      if (!mustAsk && (mode === "auto" || alwaysAllowedToolsRef.current.has(toolName))) {
        return Promise.resolve("y");
      }
      return new Promise((resolve) => {
        setApproval({
          id: `apr_${Date.now()}`,
          toolName,
          summary,
          diff,
          once: mustAsk,
          resolve: (decision) => {
            if (decision === "a" && !mustAsk) alwaysAllowedToolsRef.current.add(toolName);
            setApproval(null);
            resolve(decision);
          }
        });
      });
    },
    [mode]
  );
  const executeTool = useCallback(
    async (name, args2, signal) => {
      if (signal.aborted) throw new Error("Request cancelled");
      if (name === "propose_changes") {
        if (mode === "plan") {
          return JSON.stringify({ error: "Blocked in PLAN mode (read-only). Describe the plan in your reply instead." });
        }
        const proposal = parseProposal(workspaceRoot2, args2);
        if (!proposal) return JSON.stringify({ error: "List at least one file with a path and a reason." });
        const { skills: used, libraries } = requestRef.current;
        const plan = `Files to change:
${proposal.summary}
Skills: ${used.join(", ") || "none"}
Libraries you asked for: ${libraries.join(", ") || "none"}`;
        const decision = await requestApproval(name, plan, void 0, true);
        if (decision === "n") {
          appendLog("warn", "Plan rejected");
          return JSON.stringify({ error: "User rejected the file list. Do not write; ask what to change." });
        }
        scopeLockRef.current = proposal.paths;
        appendLog("tool", `Scope locked to:
${proposal.summary}`);
        return JSON.stringify({ ok: true, approved: [...proposal.paths] });
      }
      if (name === "copy_attachment") {
        if (mode === "plan") return JSON.stringify({ error: "Blocked in PLAN mode (read-only)." });
        const to = String(args2.to ?? "");
        const blocked = isFilePath(to) ? scopeBlock(workspaceRoot2, scopeLockRef.current, to) : "to must be a file path.";
        if (blocked) return JSON.stringify({ error: blocked });
        const from = String(args2.from ?? "");
        const decision = await requestApproval(name, `Copy ${from} to ${to}`);
        if (decision === "n") return JSON.stringify({ error: "User denied the copy." });
        try {
          copyAttachment(workspaceRoot2, attachedRef.current, from, to);
        } catch (err) {
          return JSON.stringify({ error: err instanceof Error ? err.message : "Copy failed." });
        }
        appendLog("tool", `Copied image to ${to}`);
        return JSON.stringify({ ok: true, path: to });
      }
      if (name === "use_skill") {
        const wanted = String(args2.name ?? "");
        const skill = findSkillByName(skills.filter((s) => s.enabled !== false), wanted);
        if (!skill) return JSON.stringify({ error: `Skill not found: ${wanted}` });
        const text = readSkillText(skill);
        if (!requestRef.current.skills.includes(skill.name)) requestRef.current.skills.push(skill.name);
        appendLog("tool", `Loaded skill ${skill.name}${text.length > MAX_SKILL_CHARS ? " (truncated)" : ""}`);
        return fitSkillText(text);
      }
      if (isWorkspaceTool(name)) {
        if (name === "list_files") {
          const files = listWorkspaceFiles(workspaceRoot2, String(args2.dir ?? "."), Number(args2.maxEntries ?? 200));
          return JSON.stringify({ files });
        }
        if (name === "read_file") {
          return pageText(readWorkspaceFile(workspaceRoot2, String(args2.path ?? ""), 2 * 1024 * 1024), Number(args2.offset ?? 0));
        }
        if (name === "search_files") {
          const hits = searchWorkspaceFiles(workspaceRoot2, String(args2.query ?? ""), Number(args2.maxHits ?? 40));
          return JSON.stringify({ hits });
        }
        if (name === "write_file" || name === "edit_file") {
          if (mode === "plan") {
            return JSON.stringify({ error: "Blocked in PLAN mode (read-only). Press Shift+Tab to switch to Ask or Auto." });
          }
          const relPath = String(args2.path ?? "");
          if (!isFilePath(relPath)) {
            appendLog("warn", `Rejected ${name}: the model put file content in the file name`);
            return JSON.stringify({ error: "path must be only a file path. Put the file text in content (write_file) or oldText/newText (edit_file)." });
          }
          const blocked = scopeBlock(workspaceRoot2, scopeLockRef.current, relPath);
          if (blocked) {
            appendLog("warn", `Blocked ${name} on ${relPath} (scope lock)`);
            return JSON.stringify({ error: blocked });
          }
          let previewDiff;
          let before = "";
          let rewrite = false;
          if (name === "write_file") {
            let fullPath;
            try {
              fullPath = resolveWorkspacePath(workspaceRoot2, relPath, true);
            } catch (err) {
              return JSON.stringify({ error: err instanceof Error ? err.message : "Path blocked by workspace jail." });
            }
            const prev = fs8.existsSync(fullPath) ? fs8.readFileSync(fullPath, "utf8") : "";
            before = prev;
            rewrite = prev.length > 0;
            previewDiff = buildUnifiedDiff(prev, String(args2.content ?? ""), relPath);
          } else {
            const prev = readWorkspaceFile(workspaceRoot2, relPath, 2e5);
            const oldText = String(args2.oldText ?? "");
            const newText = String(args2.newText ?? "");
            if (!oldText || !prev.includes(oldText)) {
              return JSON.stringify({ error: `Target snippet not found in ${relPath}.` });
            }
            before = prev;
            previewDiff = buildUnifiedDiff(prev, prev.replace(oldText, newText), relPath);
          }
          lastDiffRef.current = previewDiff;
          const decision = await requestApproval(
            name,
            rewrite ? `FULL REWRITE of existing file ${relPath}` : `${name}: ${relPath}`,
            previewDiff,
            rewrite
          );
          if (decision === "n") {
            appendLog("warn", `Denied ${name} on ${relPath}`);
            return JSON.stringify({ error: "User denied file modification." });
          }
          const applied = name === "write_file" ? applyWriteFile(workspaceRoot2, relPath, String(args2.content ?? "")) : applyEditFile(
            workspaceRoot2,
            relPath,
            String(args2.oldText ?? ""),
            String(args2.newText ?? ""),
            "edit_file",
            Boolean(args2.replace_all)
          );
          appendLog("diff", `Applied patch ${applied.patch.id} to ${relPath}`, `${name}: ${relPath}`, applied.diff);
          const after = fs8.readFileSync(resolveWorkspacePath(workspaceRoot2, relPath, false), "utf8");
          if (!editedRef.current.has(relPath)) editedRef.current.set(relPath, before);
          checksRef.current = 0;
          const warnings = checkHtmlEdit(workspaceRoot2, relPath, before, after);
          if (warnings.length > 0) appendLog("warn", `Check ${relPath}:
${warnings.join("\n")}
Undo with /rewind.`);
          return JSON.stringify({
            ok: true,
            patchId: applied.patch.id,
            path: relPath,
            added: applied.diff.added,
            removed: applied.diff.removed,
            ...warnings.length > 0 ? { warnings, note: "Your edit introduced these problems. Fix them with edit_file." } : {}
          });
        }
        if (name === "run_command") {
          if (mode === "plan") {
            return JSON.stringify({ error: "Blocked in PLAN mode (read-only). Press Shift+Tab to switch to Ask or Auto." });
          }
          const cmd = String(args2.command ?? "").trim();
          checksRef.current += 1;
          const stop = checkLimit(checksRef.current);
          if (stop) {
            appendLog("warn", "Stopped repeated checks. Asking the model to report what it found.");
            return JSON.stringify({ error: stop });
          }
          const decision = await requestApproval("run_command", `Run command: ${cmd}`, void 0, scopeLockRef.current !== null);
          if (decision === "n") {
            appendLog("warn", `Denied command: ${cmd}`);
            return JSON.stringify({ error: "User denied command execution." });
          }
          const isBg = Boolean(args2.background) || !/\bcreate\b/i.test(cmd) && /\b(next\s+dev|npm\s+run\s+dev|yarn\s+dev|pnpm\s+dev|vite\s+dev|vite\s+--|nodemon)\b/i.test(cmd);
          if (isBg) {
            const bg = await startBackgroundCommand(workspaceRoot2, cmd, typeof args2.port === "number" ? args2.port : void 0);
            appendLog("tool", `$ ${cmd}
${bg.preview}`, bg.url ? `dev server (${bg.url})` : `background pid ${bg.pid}`);
            return JSON.stringify(bg);
          }
          const out = await runWorkspaceCommand(workspaceRoot2, cmd, { signal, timeoutMs: /\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci)\b|create-next-app/.test(cmd) ? 6e5 : 12e4, allowShell: true });
          const npmWarnings = installWarnings(`${out.stderr}
${out.stdout}`);
          if (npmWarnings.length > 0) appendLog("warn", npmWarnings.join("\n"));
          const summary = out.exitCode === 0 ? "exit 0" : `exit ${out.exitCode}${out.timedOut ? " (timed out)" : ""}`;
          const preview = [out.stderr.trim(), out.stdout.trim()].filter(Boolean).join("\n").slice(0, 240);
          appendLog(
            out.exitCode === 0 ? "tool" : "warn",
            preview ? `$ ${cmd}
${preview}` : `$ ${cmd} (${summary})`,
            `run_command (${summary})`
          );
          return JSON.stringify({
            command: cmd,
            exitCode: out.exitCode,
            timedOut: out.timedOut,
            stdout: out.stdout.slice(0, 8e3),
            stderr: out.stderr.slice(0, 4e3),
            ...npmWarnings.length > 0 ? { warnings: npmWarnings, note: "Act on these or tell the user about them." } : {}
          });
        }
      }
      if (mcpRef.current.hasTool(name)) {
        const raw = await mcpRef.current.callTool(name, args2, signal);
        return raw.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/g, "[image-base64-omitted]").replace(/[A-Za-z0-9+/=]{1500,}/g, "[binary-base64-omitted]");
      }
      return JSON.stringify({ error: `Unknown tool: ${name}` });
    },
    [workspaceRoot2, mode, requestApproval, appendLog, skills]
  );
  const connectMcpServers = useCallback(async () => {
    setBusy(true);
    setLiveStatus("Connecting MCP servers...");
    try {
      const statuses = await mcpRef.current.connectAll();
      const online = statuses.filter((s) => s.status === "online");
      setMcpCount(online.length);
      setMcpToolCount(mcpRef.current.getTools().length);
      const wpActive = mcpRef.current.hasWordPressTools();
      const pwActive = mcpRef.current.hasPlaywrightTools();
      setHasWpSkill(wpActive);
      setHasPlaywright(pwActive);
      appendLog(
        online.length > 0 ? "info" : "warn",
        statuses.length === 0 ? "No enabled MCP servers configured. Add one in Web Settings \u2192 Connectors & MCP or /mcp add-wp." : `MCP connected: ${online.length}/${statuses.length} servers \xB7 ${mcpRef.current.getTools().length} tools${wpActive ? " \xB7 WP-Skill" : ""}${pwActive ? " \xB7 Playwright" : ""}`
      );
    } finally {
      setBusy(false);
      setLiveStatus("");
    }
  }, [appendLog]);
  const handleSlashCommand = useCallback(
    async (raw) => {
      const [cmdRaw, ...rest] = raw.trim().split(/\s+/);
      const cmd = cmdRaw.toLowerCase() === "/key" ? "/keys" : cmdRaw.toLowerCase();
      const arg = rest.join(" ").trim();
      if (cmd === "/model" && !arg) {
        if (catalog.length === 0) {
          appendLog("info", "No synced models yet. Run /model sync or configure /keys first.");
          return;
        }
        const status = loadModelStatus();
        const shown = arrangeModels(catalog, status, model);
        const activeIdx = Math.max(0, shown.findIndex((m) => m.id === model && m.provider === provider));
        setPicker({
          kind: "model",
          title: `Select Model (${shown.length} of ${catalog.length} synced \u2014 type to filter, \u2191\u2193 navigate, Enter select, Esc close)`,
          filter: "",
          selectedIdx: activeIdx,
          options: shown.map((m) => {
            const checked = m.provider === "nvidia" ? status[m.id] : void 0;
            return {
              id: m.id,
              provider: m.provider,
              label: m.id,
              detail: checked ? `${m.provider} \xB7 ${STATE_BADGE[checked.state]}` : m.provider,
              badge: m.id === model && m.provider === provider ? "ACTIVE" : m.isNew ? "NEW" : void 0
            };
          })
        });
        return;
      }
      if (cmd === "/mode" && !arg) {
        const opts = [
          { id: "ask", label: "ASK", detail: "Confirm before file edits or shell commands", badge: mode === "ask" ? "ACTIVE" : void 0 },
          { id: "plan", label: "PLAN", detail: "Read-only planning and analysis", badge: mode === "plan" ? "ACTIVE" : void 0 },
          { id: "auto", label: "AUTO", detail: "Auto-approve workspace edits & MCP tools", badge: mode === "auto" ? "ACTIVE" : void 0 }
        ];
        setPicker({ kind: "mode", title: "Approval Mode (\u2191\u2193 select, Enter apply, Esc close)", filter: "", selectedIdx: Math.max(0, opts.findIndex((o) => o.id === mode)), options: opts });
        return;
      }
      if (cmd === "/effort" && !arg) {
        const opts = [
          { id: "low", label: "LOW", detail: "Fastest responses, lighter reasoning", badge: effort === "low" ? "ACTIVE" : void 0 },
          { id: "med", label: "MED", detail: "Balanced speed and depth", badge: effort === "med" ? "ACTIVE" : void 0 },
          { id: "high", label: "HIGH", detail: "Deepest reasoning trace", badge: effort === "high" ? "ACTIVE" : void 0 }
        ];
        setPicker({ kind: "effort", title: "Reasoning Effort (\u2191\u2193 select, Enter apply, Esc close)", filter: "", selectedIdx: Math.max(0, opts.findIndex((o) => o.id === effort)), options: opts });
        return;
      }
      if ((cmd === "/skills" || cmd === "/plugins" || cmd === "/plugin") && !arg) {
        const opts = buildPluginsPickerOptions();
        const startTab = cmd === "/skills" ? 1 : 0;
        setPicker({
          kind: "plugins",
          title: "Plugins",
          tabs: ["Discover", "Installed", "Marketplaces"],
          activeTabIdx: startTab,
          filter: "",
          selectedIdx: 0,
          options: opts
        });
        return;
      }
      if (cmd === "/resume" && !arg) {
        const sessions = listAllResumableSessions(workspaceRoot2, installDir2).filter((s) => s.messages.length > 0);
        if (sessions.length === 0) {
          appendLog("info", "No saved CLI or Web App sessions found yet. Send a message to save a session.");
          return;
        }
        setPicker({
          kind: "resume",
          title: "Resume Session (last 10)",
          filter: "",
          selectedIdx: 0,
          options: sessions.slice(0, 10).map((s, idx) => ({
            id: s.id,
            label: `${idx === 0 ? "[LATEST] " : ""}${s.title || s.id}`,
            detail: `${s.messages.length} msgs \xB7 ${s.source}`,
            description: `${s.id}${s.workspaceRoot ? ` \xB7 ${path13.basename(s.workspaceRoot)}` : ""} \xB7 ${new Date(s.updatedAt).toLocaleString()}`,
            badge: s.source === "cli" ? "CLI" : "WEB"
          }))
        });
        return;
      }
      if (cmd === "/mcp" && (!arg || arg === "connect")) {
        if (arg === "connect") {
          await connectMcpServers();
          return;
        }
        const liveStatuses = mcpRef.current.getStatuses();
        const mergedConfigs = loadMergedCliMcpConfigs(installDir2);
        const liveMap = new Map(liveStatuses.map((s) => [s.name, s]));
        const configuredOpts = mergedConfigs.length > 0 ? mergedConfigs.map((cfg) => {
          const st = liveMap.get(cfg.name);
          return {
            id: `cfg:${cfg.name}`,
            tab: "Configured",
            label: cfg.name,
            detail: `${cfg.transport} \xB7 ${cfg.source ?? "cli"}`,
            description: st ? `${st.status.toUpperCase()} \xB7 ${st.toolCount} tools${st.error ? ` (${st.error})` : ""}` : "Standby (press Enter to connect all MCP servers)",
            badge: st?.status === "online" ? "ONLINE" : "STANDBY",
            enabled: st?.status === "online"
          };
        }) : [
          {
            id: "act:none",
            tab: "Configured",
            label: "No MCP servers configured yet",
            description: "Switch to Marketplace tab (\u2192) to install Playwright, Filesystem, GitHub, or WordPress Bridge."
          }
        ];
        const marketOpts = Object.entries(CLI_MCP_PRESETS).map(([presetId, preset]) => ({
          id: `preset:${presetId}`,
          tab: "Marketplace",
          label: presetId,
          detail: preset.transport,
          description: preset.description,
          badge: mergedConfigs.some((c) => c.name.toLowerCase() === presetId.toLowerCase()) ? "INSTALLED" : "ADD"
        }));
        const actionOpts = [
          { id: "act:connect", tab: "Actions", label: "Connect all configured MCP servers", description: "Attach Playwright, Filesystem & remote servers now" },
          { id: "act:disconnect", tab: "Actions", label: "Disconnect all MCP servers", description: "Close background headless browser & stdio child processes cleanly" },
          { id: "act:add-wp", tab: "Actions", label: "Setup Built-in WordPress Bridge", description: "Interactive wizard for Site URL + Application Password (15 tools)" },
          { id: "act:status", tab: "Actions", label: "Print detailed MCP status", description: "Log all configured servers and connected tool counts" }
        ];
        setPicker({
          kind: "mcp",
          title: "MCP Servers",
          tabs: ["Configured", "Marketplace", "Actions"],
          activeTabIdx: 0,
          filter: "",
          selectedIdx: 0,
          options: [...configuredOpts, ...marketOpts, ...actionOpts]
        });
        return;
      }
      if (cmd === "/onboarding") {
        setOnboarding({ step: "provider", providerIdx: 0, provider: "nvidia", customUrl: "", keyDraft: "", taskIdx: 0 });
        return;
      }
      if (cmd === "/exit" || cmd === "/quit") {
        await exitWithResumeBanner();
        return;
      }
      if (cmd === "/help") {
        appendLog(
          "info",
          [
            "/keys                         Show masked keys or set: /keys set <provider> <value>",
            "/model [sync|<id>]            List synced models ([NEW]), sync live, or select/add ID",
            "/effort <low|med|high>        Set reasoning effort",
            "/mode <ask|plan|auto>         Switch approval mode (or Shift+Tab)",
            "/plan                         Shortcut for /mode plan",
            "/skills                       List discovered multi-path skills",
            "/plugin <path|url>            Install skill/plugin into ~/.intensor/plugins/",
            "/mcp [add|add-wp|remove|test|reconnect]  Manage Dual-Transport MCP & WP Bridge",
            "/diff                         Show latest file diff",
            "/patches                      List saved rollback patches",
            "/rewind [patchId]             Undo last file patch (or double-Esc when idle)",
            "/init                         Create starter INTENSOR.md in workspace",
            "/copy                         Copy last assistant reply to clipboard",
            "/resume [threadId]            List or resume Shared Brain / CLI sessions",
            "/rename <title>               Rename current session",
            "/stats                        Show token & USD cost summary",
            "/compact                      Summarize conversation context in-place",
            "/clear                        Clear active chat message history",
            "/exit                         Close MCP connections and exit",
            "Tips: @path/to/file expands context \xB7 !cmd runs shell command \xB7 Esc cancels stream"
          ].join("\n"),
          "Intensor Code v4.0 Commands"
        );
        return;
      }
      if (cmd === "/clear") {
        process.stdout.write("\x1B[2J\x1B[3J\x1B[H");
        setMessages([]);
        setLiveStream("");
        setLogs((prev) => {
          const banner = prev.find((item) => item.tone === "banner");
          const notice = makeEntry("info", "Conversation history cleared. (Tip: press Ctrl+L to redraw if VS Code Cmd+K clears the screen.)");
          return banner ? [banner, notice] : [notice];
        });
        setRedrawNonce((n) => n + 1);
        return;
      }
      if (cmd === "/context") {
        const msgChars = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
        const estTok = Math.ceil(msgChars / 4);
        const activeSkillsCount = skills.filter((s) => s.enabled !== false).length;
        appendLog(
          "info",
          `Model: ${provider}/${model || "unset"}
Messages: ${messages.length} (~${estTok.toLocaleString()} tokens)
Active skills: ${activeSkillsCount} / ${skills.length}
MCP servers: ${mcpCount} online (${mcpToolCount} tools)
Session total: ${(totalIn + totalOut).toLocaleString()} tok ($${totalCost.toFixed(5)})`,
          "Context Window"
        );
        return;
      }
      if (cmd === "/fork" || cmd === "/branch") {
        const newId = `cli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const forkTitle = `${sessionTitle} (fork)`;
        setSessionId(newId);
        setSessionTitle(forkTitle);
        persistSession(messages, forkTitle, totalIn, totalOut, totalCost);
        appendLog("info", `Forked session into ${newId}. Resume later with: intensor --resume ${newId}`);
        return;
      }
      if (cmd === "/cost") {
        void handleSlashCommand("/usage");
        return;
      }
      if (cmd === "/export") {
        const outDir = path13.join(workspaceRoot2, ".intensor");
        fs8.mkdirSync(outDir, { recursive: true });
        const outPath = path13.join(outDir, `export-${sessionId}.md`);
        const md = [
          `# Intensor Session: ${sessionTitle}`,
          `Model: ${provider}/${model} \xB7 Session: ${sessionId}`,
          "",
          ...messages.map((m) => `## ${m.role.toUpperCase()}

${m.content}
`)
        ].join("\n");
        fs8.writeFileSync(outPath, md, "utf8");
        appendLog("info", `Exported transcript to ${outPath}`);
        return;
      }
      if (cmd === "/compact") {
        if (messages.length <= 4) {
          appendLog("info", "Conversation is already compact.");
          return;
        }
        const summary = messages.slice(0, -4).map((m) => `${m.role}: ${m.content.replace(/\s+/g, " ").slice(0, 140)}`).join("\n");
        const next = [
          { role: "system", content: `Compacted earlier context:
${summary.slice(0, 2e3)}` },
          ...messages.slice(-4)
        ];
        setMessages(next);
        persistSession(next);
        appendLog("info", `Compacted ${messages.length - 4} older messages into context summary.`);
        return;
      }
      if (cmd === "/usage" || cmd === "/config" || cmd === "/status") {
        const startIdx = cmd === "/config" ? 1 : cmd === "/usage" ? 2 : 0;
        const st = readLocalWorkspaceStatus(installDir2);
        const cfgOpts = [
          { id: "st:version", tab: "Status", label: "Version", detail: `Intensor Code v${CLI_VERSION}` },
          { id: "st:workspace", tab: "Status", label: "Workspace", detail: workspaceRoot2 },
          { id: "st:model", tab: "Status", label: "Active model", detail: `${provider}/${model || "unset"}` },
          { id: "st:skills", tab: "Status", label: "Discovered skills", detail: `${skills.filter((s) => s.enabled !== false).length} active / ${skills.length} total` },
          { id: "st:mcp", tab: "Status", label: "MCP servers", detail: `${mcpCount} online (${mcpToolCount} tools) \xB7 ${st.configuredMcpServers} configured` },
          { id: "st:session", tab: "Status", label: "Session ID", detail: sessionId },
          { id: "cfg:mode", tab: "Config", label: "Approval mode", detail: mode, description: "Press Enter to cycle ask -> plan -> auto" },
          { id: "cfg:effort", tab: "Config", label: "Reasoning effort", detail: effort, description: "Press Enter to cycle low -> med -> high" },
          { id: "cfg:compact", tab: "Config", label: "Auto-compact", detail: "true" },
          { id: "cfg:mcp-lazy", tab: "Config", label: "MCP lazy boot", detail: "true" },
          { id: "cfg:wp-bridge", tab: "Config", label: "Built-in WP Bridge tools", detail: `${st.wpBridgeTools}` },
          { id: "usg:in", tab: "Usage", label: "Input tokens", detail: totalIn.toLocaleString() },
          { id: "usg:out", tab: "Usage", label: "Output tokens", detail: totalOut.toLocaleString() },
          { id: "usg:cost", tab: "Usage", label: "Session cost (USD)", detail: `$${totalCost.toFixed(6)}` },
          { id: "usg:provider", tab: "Usage", label: "Billing tier", detail: provider === "nvidia" || provider === "huggingface" ? "Free ($0.00)" : "BYOK metered" },
          { id: "sts:msgs", tab: "Stats", label: "Messages in session", detail: String(messages.length) },
          { id: "sts:patches", tab: "Stats", label: "Rollback patches saved", detail: String(listPatchRecords(workspaceRoot2).length) },
          { id: "sts:audit", tab: "Stats", label: "Security audit events", detail: String(st.auditLines) }
        ];
        setPicker({
          kind: "settings",
          title: "",
          tabs: ["Status", "Config", "Usage", "Stats"],
          activeTabIdx: startIdx,
          filter: "",
          selectedIdx: 0,
          options: cfgOpts
        });
        return;
      }
      if (cmd === "/stats") {
        appendLog(
          "info",
          `Session: ${sessionTitle} (${sessionId})
Provider: ${provider} \xB7 Model: ${model || "unset"}
Input tokens: ${totalIn.toLocaleString()} \xB7 Output tokens: ${totalOut.toLocaleString()}
Estimated cost: $${totalCost.toFixed(6)}
Messages: ${messages.length} \xB7 Patches: ${listPatchRecords(workspaceRoot2).length}`,
          "Usage & Cost Stats"
        );
        return;
      }
      if (cmd === "/rename") {
        if (!arg) {
          appendLog("warn", "Usage: /rename <new title>");
          return;
        }
        setSessionTitle(arg);
        persistSession(messages, arg);
        appendLog("info", `Renamed session to "${arg}".`);
        return;
      }
      if (cmd === "/copy") {
        if (!lastAssistantRef.current) {
          appendLog("warn", "No assistant reply to copy yet.");
          return;
        }
        const ok = copyTextToClipboard(lastAssistantRef.current);
        appendLog(ok ? "info" : "warn", ok ? "Copied last reply to clipboard." : "Clipboard utility unavailable on this system.");
        return;
      }
      if (cmd === "/plan") {
        setMode("plan");
        appendLog("info", "Switched to PLAN mode (read-only).");
        return;
      }
      if (cmd === "/mode") {
        if (arg === "ask" || arg === "plan" || arg === "auto") {
          setMode(arg);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, mode: arg });
          appendLog("info", `Approval mode set to ${arg.toUpperCase()}.`);
        } else {
          appendLog("warn", `Current mode: ${mode.toUpperCase()}. Usage: /mode <ask|plan|auto>`);
        }
        return;
      }
      if (cmd === "/effort") {
        if (arg === "low" || arg === "med" || arg === "high") {
          setEffort(arg);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, effort: arg });
          appendLog("info", `Reasoning effort set to ${arg.toUpperCase()}.`);
        } else {
          appendLog("warn", `Current effort: ${effort}. Usage: /effort <low|med|high>`);
        }
        return;
      }
      if (cmd === "/keys") {
        const sub = rest[0]?.toLowerCase();
        if (sub === "set" && rest[1] && rest[2]) {
          const target = rest[1].toLowerCase();
          const val = rest.slice(2).join(" ").trim();
          const cfg = loadCliConfig();
          if (target === "nvidia") {
            cfg.nvidiaKeys = Array.from(/* @__PURE__ */ new Set([...cfg.nvidiaKeys ?? [], val]));
          } else if (target === "huggingface" || target === "hf") cfg.hfApiKey = val;
          else if (target === "openai") cfg.openaiApiKey = val;
          else if (target === "anthropic") cfg.anthropicApiKey = val;
          else if (target === "gemini") cfg.geminiApiKey = val;
          else if (target === "custom_url") cfg.customLlmUrl = val;
          else if (target === "custom_key") cfg.customLlmApiKey = val;
          else {
            appendLog("warn", "Providers: nvidia, huggingface, openai, anthropic, gemini, custom_url, custom_key");
            return;
          }
          saveCliConfig(cfg);
          appendLog("info", `Saved ${target} key to ~/.intensor/config.json (mode 0600). Run /model sync to refresh.`);
          return;
        }
        const creds = resolveCliCredentials(void 0, workspaceRoot2, installDir2);
        appendLog(
          "info",
          [
            ...formatKeysSummary(creds),
            "",
            "Tip: Add a key anytime with /keys set <provider> <apiKey>",
            "     Example: /keys set gemini AIzaSy...  (then run /model sync)"
          ].join("\n"),
          "Configured BYOK Keys"
        );
        return;
      }
      if (cmd === "/model") {
        if (arg === "test") {
          const creds = resolveCliCredentials(void 0, workspaceRoot2, installDir2);
          const ids = catalog.filter((m) => m.provider === "nvidia").map((m) => m.id);
          if (ids.length === 0 || creds.nvidiaKeys.length === 0) {
            appendLog("warn", "No NVIDIA models to test. Configure a key with /keys, then run /model sync.");
            return;
          }
          const ctrl = new AbortController();
          activeAbortRef.current = ctrl;
          setBusy(true);
          setLiveStatus(`Testing models 0/${ids.length}`);
          try {
            const status = await runModelCheck(ids, creds.nvidiaKeys, ctrl.signal, (id, state, done) => {
              setLiveStatus(`Testing models ${done}/${ids.length}`);
              appendLog("info", `${STATE_BADGE[state]}  ${id}`);
            });
            const passed = ids.filter((id) => status[id]?.state === "ok").length;
            appendLog("info", ctrl.signal.aborted ? "Model test cancelled; finished results are saved." : `Model test done: ${passed}/${ids.length} passed. Open /model to see them.`);
          } finally {
            activeAbortRef.current = null;
            setBusy(false);
            setLiveStatus("");
          }
          return;
        }
        if (arg === "sync") {
          const creds = resolveCliCredentials(void 0, workspaceRoot2, installDir2);
          const res = await syncCliModels(creds);
          setCatalog(res.models);
          if (!model && res.models.length > 0) {
            setProvider(res.models[0].provider);
            setModel(res.models[0].id);
          }
          appendLog("info", `Synced ${res.models.length} live chat models (${res.models.filter((m) => m.isNew).length} [NEW]).`);
          return;
        }
        if (arg) {
          const matched = catalog.find((m) => m.id === arg || m.id.endsWith(`/${arg}`));
          const nextProvider = matched?.provider ?? provider;
          const nextModel = matched?.id ?? arg;
          if (!matched) {
            addCliCustomModel(nextProvider, nextModel);
          }
          setProvider(nextProvider);
          setModel(nextModel);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, defaultProvider: nextProvider, defaultModel: nextModel });
          appendLog("info", `Active model set to ${nextProvider} / ${nextModel}${matched ? "" : " (added as custom)"}`);
          return;
        }
        if (catalog.length === 0) {
          appendLog("info", "No synced models yet. Configure a key with /keys or .env, then run /model sync.");
          return;
        }
        const lines = catalog.slice(0, 35).map(
          (m) => `${m.id === model && m.provider === provider ? "\u25CF" : "\u25CB"} [${m.provider}] ${m.id}${m.isNew ? " [NEW]" : ""}${m.isCustom ? " [CUSTOM]" : ""}`
        );
        if (catalog.length > 35) lines.push(`... +${catalog.length - 35} more`);
        appendLog("info", lines.join("\n"), `Live Models (${catalog.length})`);
        return;
      }
      if (cmd === "/skills") {
        const refreshed = discoverMultiPathSkills(workspaceRoot2, installDir2);
        setSkills(refreshed);
        const lines = refreshed.map((s) => `- ${s.name} (${s.source}): ${s.description.slice(0, 90)}`);
        if (hasWpSkill) {
          lines.unshift("\u2605 WordPress Page Builder Design Skill (AUTO-ACTIVE)");
        }
        appendLog("info", lines.length > 0 ? lines.join("\n") : "No external skills found.", `Skills (${refreshed.length + (hasWpSkill ? 1 : 0)})`);
        return;
      }
      if (cmd === "/plugin") {
        if (!arg) {
          appendLog("warn", "Usage: /plugin <local-path.md|.json|.zip | https://url>");
          return;
        }
        try {
          const installed = await installCliPlugin(arg);
          setSkills(discoverMultiPathSkills(workspaceRoot2, installDir2));
          appendLog("info", `Installed ${installed.filesInstalled} file(s) from ${installed.packName} into ${installed.targetDir}`);
        } catch (err) {
          appendLog("error", err instanceof Error ? err.message : "Plugin install failed.");
        }
        return;
      }
      if (cmd === "/init") {
        const target = path13.join(workspaceRoot2, "INTENSOR.md");
        if (fs8.existsSync(target)) {
          appendLog("info", "INTENSOR.md already exists in this workspace.");
          return;
        }
        const content = [
          "# INTENSOR.md",
          "",
          "Project conventions, architecture notes, and safety rules loaded automatically by Intensor Code v4.0.",
          "",
          "- Keep changes minimal and strictly typed.",
          "- Run `npx tsc --noEmit` and `npm test` after edits.",
          ""
        ].join("\n");
        const res = applyWriteFile(workspaceRoot2, "INTENSOR.md", content, "/init");
        appendLog("diff", `Created INTENSOR.md (patch ${res.patch.id})`, "Initialized INTENSOR.md", res.diff);
        return;
      }
      if (cmd === "/diff") {
        if (!lastDiffRef.current) {
          appendLog("info", "No diff recorded in this session yet.");
          return;
        }
        appendLog("diff", `Latest diff for ${lastDiffRef.current.filePath}`, "Latest Diff", lastDiffRef.current);
        return;
      }
      if (cmd === "/patches") {
        const patches = listPatchRecords(workspaceRoot2);
        if (patches.length === 0) {
          appendLog("info", "No rollback patches saved in .intensor/patches/.");
          return;
        }
        appendLog(
          "info",
          patches.slice(0, 20).map((p) => `${p.id}  ${p.filePath} (+${p.added}/-${p.removed})  ${p.createdAt}`).join("\n"),
          `Saved Patches (${patches.length})`
        );
        return;
      }
      if (cmd === "/rewind") {
        try {
          const { restored } = rewindPatch(workspaceRoot2, arg || void 0);
          appendLog("info", `Rewound ${restored.filePath} (patch ${restored.id}).`);
        } catch (err) {
          appendLog("error", err instanceof Error ? err.message : "Rewind failed.");
        }
        return;
      }
      if (cmd === "/resume") {
        const allSessions = listAllResumableSessions(workspaceRoot2, installDir2);
        if (!arg) {
          if (allSessions.length === 0) {
            appendLog("info", "No saved sessions found.");
            return;
          }
          const top10 = allSessions.slice(0, 10);
          setPicker({
            kind: "resume",
            title: "Resume Session (last 10)",
            filter: "",
            selectedIdx: 0,
            options: top10.map((s, idx) => ({
              id: s.id,
              label: `${idx === 0 ? "[LATEST] " : ""}${s.title.slice(0, 48)}`,
              detail: `${s.id} \xB7 ${s.messages.length} msgs \xB7 ${s.source}`,
              description: `Updated ${new Date(s.updatedAt).toLocaleString()}`
            }))
          });
          return;
        }
        const found = loadResumableSession(workspaceRoot2, arg, installDir2);
        if (!found) {
          appendLog("error", `Session "${arg}" not found.`);
          return;
        }
        const newerSessions = allSessions.filter((s) => s.id !== found.id && s.updatedAt > found.updatedAt);
        let resumedMsgs = [...found.messages];
        if (newerSessions.length > 0) {
          const latest = newerSessions[0];
          const recentPatches = listPatchRecords(workspaceRoot2).filter((p) => p.createdAt > found.updatedAt).slice(0, 10).map((p) => p.filePath);
          const uniqueChanged = Array.from(new Set(recentPatches));
          const driftNote = [
            `[Workspace Drift Notice] You resumed an older session (${found.id}, updated ${found.updatedAt}).`,
            `${newerSessions.length} newer session(s) ran after this point (latest: "${latest.title}" \xB7 ${latest.id}).`,
            uniqueChanged.length > 0 ? `Files modified since this session: ${uniqueChanged.join(", ")}. Inspect current workspace files before editing so you do not overwrite newer work.` : "Inspect current workspace files before editing to account for any changes made in newer sessions."
          ].join(" ");
          resumedMsgs = [...resumedMsgs, { role: "system", content: driftNote }];
          appendLog("warn", driftNote, "Workspace Drift Detected");
        }
        setSessionId(found.id);
        setSessionTitle(found.title);
        setMessages(resumedMsgs);
        if (found.provider && ["nvidia", "huggingface", "openai", "anthropic", "gemini", "custom"].includes(found.provider)) {
          setProvider(found.provider);
        }
        if (found.model) setModel(found.model);
        appendLog("info", `Resumed "${found.title}" (${found.id} \xB7 ${found.messages.length} messages from ${found.source}).`);
        const recent = found.messages.slice(-6);
        for (const msg of recent) {
          if (msg.role === "user") appendLog("user", msg.content.slice(0, 600));
          else if (msg.role === "assistant") appendLog("assistant", msg.content.slice(0, 1200));
        }
        return;
      }
      if (cmd === "/mcp") {
        const sub = rest[0]?.toLowerCase();
        if (!sub || sub === "list") {
          const live = mcpRef.current.getStatuses();
          const merged = loadMergedCliMcpConfigs(installDir2);
          const lines = live.length > 0 ? live.map((s) => `${s.status === "online" ? "\u25CF" : "\u25CB"} ${s.name} [${s.transport}] (${s.status}) \xB7 ${s.toolCount} tools${s.error ? ` \u2014 ${s.error}` : ""}`) : merged.length > 0 ? merged.map((s) => `\u25CB ${s.name} [${s.transport}] (standby \u2014 run /mcp connect)`) : ["No MCP servers configured."];
          lines.push(`Presets: ${Object.keys(CLI_MCP_PRESETS).join(", ")}`);
          appendLog("info", lines.join("\n"), `MCP Servers (${Math.max(live.length, merged.length)})`);
          return;
        }
        if (sub === "add-wp") {
          setWpWizard({ step: "url", url: "", username: "", appPassword: "" });
          return;
        }
        if (sub === "add") {
          const nameOrPreset = rest[1];
          if (!nameOrPreset) {
            appendLog("warn", `Usage: /mcp add <preset|name> [url|stdio-cmd] [args...] \xB7 Presets: ${Object.keys(CLI_MCP_PRESETS).join(", ")}`);
            return;
          }
          try {
            const preset = CLI_MCP_PRESETS[nameOrPreset.toLowerCase()];
            if (preset) {
              const overrideUrl = rest[2];
              const authToken = rest[3];
              if (preset.transport === "builtin") {
                setWpWizard({ step: "url", url: "", username: "", appPassword: "" });
                return;
              }
              upsertCliMcpServer({
                name: nameOrPreset.toLowerCase(),
                transport: preset.transport,
                command: preset.command,
                args: preset.args,
                url: overrideUrl ?? preset.url,
                authType: authToken ? "bearer" : "none",
                authToken
              });
            } else {
              const target = rest[2] ?? "";
              if (/^https?:\/\//i.test(target)) {
                const transport = target.includes("/sse") ? "sse" : "http";
                upsertCliMcpServer({
                  name: nameOrPreset,
                  transport,
                  url: target,
                  authType: rest[3] ? "bearer" : "none",
                  authToken: rest[3]
                });
              } else {
                upsertCliMcpServer({
                  name: nameOrPreset,
                  transport: "stdio",
                  command: target || "npx",
                  args: rest.slice(3)
                });
              }
            }
            const statuses = await mcpRef.current.connectAll();
            setMcpCount(statuses.filter((s) => s.status === "online").length);
            setMcpToolCount(mcpRef.current.getTools().length);
            setHasWpSkill(mcpRef.current.hasWordPressTools());
            setHasPlaywright(mcpRef.current.hasPlaywrightTools());
            appendLog("info", `Added MCP server "${nameOrPreset}" and reconnected.`);
          } catch (err) {
            appendLog("error", err instanceof Error ? err.message : "Failed to add MCP server.");
          }
          return;
        }
        if (sub === "remove" && rest[1]) {
          const ok = removeCliMcpServer(rest[1]);
          await mcpRef.current.connectAll();
          setMcpCount(mcpRef.current.getStatuses().filter((s) => s.status === "online").length);
          setMcpToolCount(mcpRef.current.getTools().length);
          setHasWpSkill(mcpRef.current.hasWordPressTools());
          appendLog(ok ? "info" : "warn", ok ? `Removed MCP server "${rest[1]}".` : `Server "${rest[1]}" not found in ~/.intensor/mcp.json.`);
          return;
        }
        if (sub === "test") {
          const targetName = rest[1];
          const targets = targetName ? [targetName] : mcpRef.current.getStatuses().map((s) => s.name);
          if (targets.length === 0) {
            appendLog("info", "No MCP servers configured to test.");
            return;
          }
          const results = [];
          for (const t of targets) {
            const r = await mcpRef.current.testServer(t);
            results.push(`${r.status === "online" ? "PASS" : r.status.toUpperCase()} ${r.name} [${r.transport}] \xB7 ${r.toolCount} tools${r.error ? ` \u2014 ${r.error}` : ""}`);
          }
          appendLog("info", results.join("\n"), "MCP Test Results");
          return;
        }
        if (sub === "reconnect") {
          const statuses = await mcpRef.current.connectAll();
          setMcpCount(statuses.filter((s) => s.status === "online").length);
          setMcpToolCount(mcpRef.current.getTools().length);
          setHasWpSkill(mcpRef.current.hasWordPressTools());
          setHasPlaywright(mcpRef.current.hasPlaywrightTools());
          appendLog("info", `Reconnected ${statuses.filter((s) => s.status === "online").length}/${statuses.length} MCP servers.`);
          return;
        }
        appendLog("warn", "Usage: /mcp [list|add|add-wp|remove|test|reconnect]");
        return;
      }
      const matchedSkill = skills.find(
        (s) => s.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "") === cmd.slice(1)
      );
      if (matchedSkill) {
        const task = arg || `Apply the "${matchedSkill.name}" skill to this workspace.`;
        setInput(`Use the ${matchedSkill.name} skill: ${task}`);
        setCursor(`Use the ${matchedSkill.name} skill: ${task}`.length);
        appendLog("info", `Loaded skill "${matchedSkill.name}" (${matchedSkill.source}). Press Enter to send.`);
        return;
      }
      appendLog("warn", `Unknown command "${cmd}". Type /help for commands.`);
    },
    [
      exit,
      appendLog,
      messages,
      persistSession,
      sessionTitle,
      sessionId,
      provider,
      model,
      totalIn,
      totalOut,
      totalCost,
      workspaceRoot2,
      mode,
      effort,
      catalog,
      installDir2,
      hasWpSkill
    ]
  );
  const handleSubmit = useCallback(
    async (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      if (wpWizard) {
        setInput("");
        setCursor(0);
        if (wpWizard.step === "url") {
          setWpWizard({ ...wpWizard, url: line, step: "username" });
          return;
        }
        if (wpWizard.step === "username") {
          setWpWizard({ ...wpWizard, username: line, step: "password" });
          return;
        }
        if (wpWizard.step === "password") {
          setWpWizard({ ...wpWizard, appPassword: line, step: "allowLocal" });
          return;
        }
        const allowLocal = /^y/i.test(line);
        try {
          saveCliWpBridgeCredentials({
            url: wpWizard.url,
            username: wpWizard.username,
            appPassword: wpWizard.appPassword,
            allowLocal
          });
          setWpWizard(null);
          const statuses = await mcpRef.current.connectAll();
          setMcpCount(statuses.filter((s) => s.status === "online").length);
          setMcpToolCount(mcpRef.current.getTools().length);
          setHasWpSkill(mcpRef.current.hasWordPressTools());
          setHasPlaywright(mcpRef.current.hasPlaywrightTools());
          appendLog("info", `Saved encrypted WordPress Bridge for ${wpWizard.url} and activated 15 native wp_* tools + WP Page Builder Design Skill.`);
        } catch (err) {
          setWpWizard(null);
          appendLog("error", err instanceof Error ? err.message : "Failed to save WordPress credentials.");
        }
        return;
      }
      setHistory((prev) => {
        const next = [line, ...prev.filter((item) => item !== line)].slice(0, 100);
        saveCliPromptHistory(next);
        return next;
      });
      setHistoryIdx(-1);
      setInput("");
      setCursor(0);
      if (line.startsWith("/")) {
        await handleSlashCommand(line);
        return;
      }
      if (line.startsWith("!")) {
        const shellCmd = line.slice(1).trim();
        if (!shellCmd) return;
        appendLog("user", line);
        const ctrl2 = new AbortController();
        activeAbortRef.current = ctrl2;
        setBusy(true);
        setLiveStatus(`Running !${shellCmd}`);
        const res = await runWorkspaceCommand(workspaceRoot2, shellCmd, {
          signal: ctrl2.signal,
          timeoutMs: 6e4,
          allowShell: true
        });
        activeAbortRef.current = null;
        setBusy(false);
        setLiveStatus("");
        if (res.aborted) {
          appendLog("warn", "Request cancelled");
          return;
        }
        const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n") || `(exit ${res.exitCode})`;
        appendLog(res.exitCode === 0 ? "tool" : "error", combined, `! ${shellCmd} (exit ${res.exitCode})`);
        return;
      }
      const dragged = extractDraggedImageAttachments(line);
      const expanded = expandAtFileReferences(workspaceRoot2, dragged.cleanedInput);
      if (expanded.errors.length > 0) {
        appendLog("warn", `@file warnings: ${expanded.errors.join("; ")}`);
      }
      const attLabels = [
        ...expanded.expandedFiles.map((f) => `@${f}`),
        ...dragged.images.map((img) => `\u{1F5BC} ${img.name}`)
      ];
      appendLog("user", dragged.cleanedInput || line, attLabels.length > 0 ? `You (${attLabels.join(", ")})` : "You");
      const creds = resolveCliCredentials(void 0, workspaceRoot2, installDir2);
      let activeProvider = provider;
      let activeModel = model;
      if (!activeModel) {
        const synced = catalog[0];
        if (synced) {
          activeProvider = synced.provider;
          activeModel = synced.id;
          setProvider(activeProvider);
          setModel(activeModel);
        } else {
          appendLog("error", "No active model configured. Run /keys set <provider> <key> and /model sync.");
          return;
        }
      }
      for (const img of dragged.images) attachedRef.current.add(img.path);
      editedRef.current.clear();
      const userMsg = {
        role: "user",
        content: expanded.prompt,
        ...dragged.images.length > 0 ? { images: dragged.images } : {}
      };
      const nextHistory = [...messages, userMsg];
      setMessages(nextHistory);
      const nextTitle = messages.length === 0 ? line.slice(0, 48) : sessionTitle;
      if (messages.length === 0) setSessionTitle(nextTitle);
      const ctrl = new AbortController();
      activeAbortRef.current = ctrl;
      setBusy(true);
      setLiveStream("");
      setLiveStatus("");
      setThinkingChars(0);
      const asked = findRequestedSkills(skills.filter((s) => s.enabled !== false), expanded.prompt);
      if (asked.found.length > 0) {
        appendLog("info", `Loaded skills: ${asked.found.map((s) => readSkillText(s).length > MAX_SKILL_CHARS ? `${s.name} (truncated)` : s.name).join(", ")}`);
      }
      if (asked.ambiguous.length > 0) appendLog("warn", `Several skills match; use the full name.
${asked.ambiguous.join("\n")}`);
      if (asked.missing.length > 0) appendLog("warn", `Skill not found: ${asked.missing.join(", ")} (see /skills)`);
      requestRef.current = { query: expanded.prompt, skills: asked.found.map((s) => s.name), libraries: requestedLibraries(expanded.prompt) };
      const systemPrompt = buildSystemPrompt({
        workspaceRoot: workspaceRoot2,
        mode,
        instructionPrompt: projectRules.combinedPrompt,
        skills,
        query: expanded.prompt,
        hasWpTools: mcpRef.current.hasWordPressTools(),
        hasPlaywright: mcpRef.current.hasPlaywrightTools()
      });
      const nativeTools = getWorkspaceToolDefinitions();
      const blockedMcpFsTools = /* @__PURE__ */ new Set([
        ...nativeTools.map((t) => t.function.name),
        "list_directory",
        "list_directory_with_sizes",
        "list_allowed_directories",
        "directory_tree",
        "read_text_file",
        "read_media_file",
        "read_multiple_files",
        "create_directory",
        "move_file",
        "get_file_info"
      ]);
      const mcpTools = mcpRef.current.getToolDefinitions().filter((t) => !blockedMcpFsTools.has(t.function.name)).filter((t) => !/^browser_/.test(t.function.name) || /browser|screenshot|playwright|page|site|https?:|\bui\b|design|preview|wordpress/i.test(
        nextHistory.filter((m) => m.role === "user").slice(-3).map((m) => m.content).join(" ")
      ));
      scopeLockRef.current = null;
      checksRef.current = 0;
      const tools2 = [...nativeTools, PROPOSE_CHANGES_TOOL, ...attachedRef.current.size > 0 ? [COPY_ATTACHMENT_TOOL] : [], ...mcpTools, ...skills.length > 0 ? [USE_SKILL_TOOL] : []];
      const readBurst = { read: 0, list: 0, search: 0 };
      const flushReadBurst = () => {
        const parts = [];
        if (readBurst.read > 0) parts.push(`Read ${readBurst.read} file${readBurst.read === 1 ? "" : "s"}`);
        if (readBurst.list > 0) parts.push(`Listed ${readBurst.list} dir${readBurst.list === 1 ? "" : "s"}`);
        if (readBurst.search > 0) parts.push(`Searched ${readBurst.search}x`);
        if (parts.length > 0) {
          appendLog("tool", parts.join(" \xB7 "));
          readBurst.read = 0;
          readBurst.list = 0;
          readBurst.search = 0;
        }
      };
      try {
        const result = await runCliChatStream({
          provider: activeProvider,
          model: activeModel,
          systemPrompt,
          messages: nextHistory,
          creds,
          effort,
          tools: tools2,
          executeTool,
          signal: ctrl.signal,
          callbacks: {
            onContent: (delta) => {
              setLiveStatus("");
              setLiveStream((prev) => prev + delta);
            },
            onActivity: (chars) => setThinkingChars((prev) => prev + chars),
            onReasoning: (delta) => {
              setLiveStatus("");
              setThinkingChars((prev) => prev + delta.length);
            },
            onStepText: (stepText) => {
              flushReadBurst();
              setLiveStream("");
              appendLog("info", stepText);
            },
            onWarning: (msg) => {
              flushReadBurst();
              appendLog("warn", msg);
            },
            onToolStart: ({ name, step }) => {
              if (name !== "read_file" && name !== "list_files" && name !== "search_files") {
                flushReadBurst();
              }
              setLiveStatus(`step ${step}: running ${name}...`);
            },
            onToolDone: ({ name, durationMs }) => {
              setLiveStatus("");
              setThinkingChars(0);
              setLiveStream("");
              if (name === "read_file") readBurst.read += 1;
              else if (name === "list_files") readBurst.list += 1;
              else if (name === "search_files") readBurst.search += 1;
              else if (name !== "run_command" && name !== "use_skill" && name !== "propose_changes" && name !== "copy_attachment") {
                appendLog("tool", `${name} completed in ${durationMs}ms`);
              }
            }
          }
        });
        flushReadBurst();
        for (const [file, original] of editedRef.current) {
          try {
            const left = checkHtmlEdit(workspaceRoot2, file, original, fs8.readFileSync(resolveWorkspacePath(workspaceRoot2, file, false), "utf8"));
            if (left.length > 0) appendLog("warn", `Still unresolved in ${file}:
${left.join("\n")}`);
          } catch {
          }
        }
        try {
          const notes = checkTurn(workspaceRoot2, requestRef.current.query, [...editedRef.current.keys()]);
          if (notes.length > 0) appendLog("warn", notes.join("\n"));
        } catch {
        }
        activeAbortRef.current = null;
        setBusy(false);
        setLiveStatus("");
        setLiveStream("");
        const finalText = result.content || "(empty response)";
        lastAssistantRef.current = finalText;
        const assistantMsg = { role: "assistant", content: finalText };
        const updatedMsgs = [...nextHistory, assistantMsg];
        setMessages(updatedMsgs);
        const nextIn = totalIn + result.inputTokens;
        const nextOut = totalOut + result.outputTokens;
        const nextCost = Number((totalCost + result.costUsd).toFixed(6));
        setTotalIn(nextIn);
        setTotalOut(nextOut);
        setTotalCost(nextCost);
        persistSession(updatedMsgs, nextTitle, nextIn, nextOut, nextCost);
        if (result.promotedReasoning) {
          appendLog(
            "warn",
            "Model hit its reasoning limit before emitting a final response. Try a shorter prompt or lower /effort.",
            `${activeModel} \xB7 ${result.outputTokens} tok \xB7 ${(result.latencyMs / 1e3).toFixed(1)}s`
          );
        } else {
          appendLog(
            "assistant",
            finalText,
            `${activeModel} \xB7 ${result.outputTokens} tok \xB7 $${result.costUsd.toFixed(5)} \xB7 ${(result.latencyMs / 1e3).toFixed(1)}s`
          );
        }
      } catch (err) {
        activeAbortRef.current = null;
        setBusy(false);
        setLiveStatus("");
        setLiveStream("");
        if (ctrl.signal.aborted || err instanceof Error && err.name === "AbortError") {
          appendLog("warn", "Request cancelled");
        } else {
          const message = err instanceof Error ? err.message : "Request failed.";
          appendLog("error", message);
          if (/\(5\d\d\)|connection to .* dropped|content safety/i.test(message)) {
            const tested = loadModelStatus();
            const others = Object.keys(tested).filter((id) => tested[id].state === "ok" && id !== model).slice(0, 3);
            appendLog("info", `This came from the provider, not your project. Try again later${others.length ? `, or switch with /model ${others.join(" | ")}` : ""}.`);
          }
        }
      }
    },
    [
      wpWizard,
      handleSlashCommand,
      appendLog,
      workspaceRoot2,
      installDir2,
      provider,
      model,
      catalog,
      messages,
      sessionTitle,
      mode,
      projectRules,
      skills,
      effort,
      executeTool,
      totalIn,
      totalOut,
      totalCost,
      persistSession
    ]
  );
  useEffect(() => {
    if (!busy) {
      setBusyElapsedSec(0);
      setThinkingChars(0);
      return;
    }
    if (approval) {
      return;
    }
    const started = Date.now();
    const spinTimer = setInterval(() => {
      setSpinFrame((f) => (f + 1) % 10);
      setBusyElapsedSec(Math.floor((Date.now() - started) / 1e3));
    }, 500);
    return () => clearInterval(spinTimer);
  }, [busy, approval]);
  useInput((ch, key2) => {
    if (key2.ctrl && ch.toLowerCase() === "l") {
      process.stdout.write("\x1B[2J\x1B[3J\x1B[H");
      setRedrawNonce((n) => n + 1);
      return;
    }
    if (ch && /^\[?<\d+;\d+;\d+[Mm]/.test(ch)) return;
    if (key2.ctrl && ch === "c") {
      activeAbortRef.current?.abort();
      void exitWithResumeBanner();
      return;
    }
    if (onboarding) {
      const ONB_PROVIDERS = [
        { id: "nvidia", label: "NVIDIA NIM (Free Endpoint \u2014 Recommended)", hint: "Get key at build.nvidia.com" },
        { id: "huggingface", label: "Hugging Face Router (Free Chat Backup)", hint: "hf_..." },
        { id: "openai", label: "OpenAI", hint: "sk-..." },
        { id: "anthropic", label: "Anthropic Claude", hint: "sk-ant-..." },
        { id: "gemini", label: "Google Gemini", hint: "AIza..." },
        { id: "custom", label: "Custom OpenAI-Compatible URL", hint: "Ollama / OpenRouter / Groq" }
      ];
      const ONB_TASKS = [
        { label: "Full-Stack & Next.js Engineering", effort: "med" },
        { label: "WordPress, Elementor & SEO Automation", effort: "med" },
        { label: "Research, Strategy & Architecture", effort: "high" },
        { label: "Fast Terminal & Quick Answers", effort: "low" }
      ];
      if (key2.escape) {
        setOnboarding(null);
        appendLog("info", "Onboarding skipped. Run /onboarding or /keys anytime to configure keys.");
        return;
      }
      if (onboarding.step === "provider") {
        if (key2.upArrow) {
          setOnboarding((o) => o ? { ...o, providerIdx: (o.providerIdx - 1 + ONB_PROVIDERS.length) % ONB_PROVIDERS.length } : null);
          return;
        }
        if (key2.downArrow) {
          setOnboarding((o) => o ? { ...o, providerIdx: (o.providerIdx + 1) % ONB_PROVIDERS.length } : null);
          return;
        }
        if (key2.return) {
          const chosen = ONB_PROVIDERS[onboarding.providerIdx];
          setOnboarding(
            (o) => o ? { ...o, provider: chosen.id, step: chosen.id === "custom" ? "customUrl" : "key", keyDraft: "" } : null
          );
          return;
        }
        return;
      }
      if (onboarding.step === "customUrl") {
        if (key2.return) {
          if (!onboarding.customUrl.trim()) return;
          setOnboarding((o) => o ? { ...o, step: "key", keyDraft: "" } : null);
          return;
        }
        if (key2.backspace || key2.delete) {
          setOnboarding((o) => o ? { ...o, customUrl: o.customUrl.slice(0, -1) } : null);
          return;
        }
        if (ch && !key2.ctrl && !key2.meta) {
          setOnboarding((o) => o ? { ...o, customUrl: o.customUrl + ch } : null);
        }
        return;
      }
      if (onboarding.step === "key") {
        if (key2.return) {
          const val = onboarding.keyDraft.trim();
          if (val || onboarding.provider === "custom") {
            const cfg = loadCliConfig();
            if (onboarding.provider === "nvidia" && val) {
              cfg.nvidiaKeys = Array.from(/* @__PURE__ */ new Set([...cfg.nvidiaKeys ?? [], val]));
            } else if (onboarding.provider === "huggingface" && val) cfg.hfApiKey = val;
            else if (onboarding.provider === "openai" && val) cfg.openaiApiKey = val;
            else if (onboarding.provider === "anthropic" && val) cfg.anthropicApiKey = val;
            else if (onboarding.provider === "gemini" && val) cfg.geminiApiKey = val;
            else if (onboarding.provider === "custom") {
              cfg.customLlmUrl = onboarding.customUrl.trim();
              if (val) cfg.customLlmApiKey = val;
            }
            cfg.defaultProvider = onboarding.provider;
            saveCliConfig(cfg);
          }
          setOnboarding((o) => o ? { ...o, step: "task" } : null);
          return;
        }
        if (key2.backspace || key2.delete) {
          setOnboarding((o) => o ? { ...o, keyDraft: o.keyDraft.slice(0, -1) } : null);
          return;
        }
        if (ch && !key2.ctrl && !key2.meta) {
          setOnboarding((o) => o ? { ...o, keyDraft: o.keyDraft + ch } : null);
        }
        return;
      }
      if (onboarding.step === "task") {
        if (key2.upArrow) {
          setOnboarding((o) => o ? { ...o, taskIdx: (o.taskIdx - 1 + ONB_TASKS.length) % ONB_TASKS.length } : null);
          return;
        }
        if (key2.downArrow) {
          setOnboarding((o) => o ? { ...o, taskIdx: (o.taskIdx + 1) % ONB_TASKS.length } : null);
          return;
        }
        if (key2.return) {
          const chosenTask = ONB_TASKS[onboarding.taskIdx];
          const chosenProv = onboarding.provider;
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, effort: chosenTask.effort, defaultProvider: chosenProv });
          setEffort(chosenTask.effort);
          setProvider(chosenProv);
          setOnboarding(null);
          appendLog("info", `Setup saved (${chosenProv} \xB7 ${chosenTask.label}). Syncing live models...`);
          void (async () => {
            const nextCreds = resolveCliCredentials(void 0, workspaceRoot2, installDir2);
            const res = await syncCliModels(nextCreds);
            setCatalog(res.models);
            if (res.models.length > 0) {
              const pick = res.models.find((m) => m.provider === chosenProv) ?? res.models[0];
              setProvider(pick.provider);
              setModel(pick.id);
              appendLog("info", `Ready! Synced ${res.models.length} models. Active: ${pick.provider}/${pick.id}`);
            }
          })();
          return;
        }
        return;
      }
    }
    if (approval) {
      const low = ch.toLowerCase();
      if (low === "y") approval.resolve("y");
      else if (low === "a") approval.resolve("a");
      else if (low === "n" || key2.escape) approval.resolve("n");
      return;
    }
    if (key2.escape) {
      if (picker) {
        setPicker(null);
        return;
      }
      if (input.startsWith("/")) {
        setInput("");
        setCursor(0);
        setSlashIdx(0);
        return;
      }
      if (wpWizard) {
        setWpWizard(null);
        setInput("");
        setCursor(0);
        appendLog("warn", "WordPress Bridge setup cancelled.");
        return;
      }
      if (busy && activeAbortRef.current) {
        activeAbortRef.current.abort();
        activeAbortRef.current = null;
        setBusy(false);
        setLiveStatus("");
        setLiveStream("");
        appendLog("warn", "Request cancelled");
        return;
      }
      const now = Date.now();
      if (now - lastEscRef.current < 500) {
        lastEscRef.current = 0;
        void handleSlashCommand("/rewind");
      } else {
        lastEscRef.current = now;
      }
      return;
    }
    if (key2.shift && key2.tab) {
      const order = ["ask", "plan", "auto"];
      const next = order[(order.indexOf(mode) + 1) % order.length];
      setMode(next);
      return;
    }
    if (busy) return;
    if (picker) {
      const currentTab = picker.tabs && picker.tabs.length > 0 ? picker.tabs[picker.activeTabIdx ?? 0] : void 0;
      const tabScoped = currentTab ? picker.options.filter((o) => o.tab === currentTab) : picker.options;
      const q = picker.filter.trim().toLowerCase();
      const filtered = q ? tabScoped.filter(
        (o) => o.label.toLowerCase().includes(q) || o.detail && o.detail.toLowerCase().includes(q) || o.description && o.description.toLowerCase().includes(q)
      ) : tabScoped;
      if (key2.escape) {
        setPicker(null);
        return;
      }
      if (picker.tabs && picker.tabs.length > 1 && (key2.leftArrow || key2.rightArrow || key2.tab)) {
        const delta = key2.leftArrow ? -1 : 1;
        setPicker(
          (p) => p && p.tabs ? { ...p, activeTabIdx: ((p.activeTabIdx ?? 0) + delta + p.tabs.length) % p.tabs.length, selectedIdx: 0, filter: "" } : null
        );
        return;
      }
      if (key2.upArrow) {
        if (filtered.length > 0) {
          setPicker((p) => p ? { ...p, selectedIdx: (p.selectedIdx - 1 + filtered.length) % filtered.length } : null);
        }
        return;
      }
      if (key2.downArrow) {
        if (filtered.length > 0) {
          setPicker((p) => p ? { ...p, selectedIdx: (p.selectedIdx + 1) % filtered.length } : null);
        }
        return;
      }
      if (key2.pageUp) {
        if (filtered.length > 0) {
          setPicker((p) => p ? { ...p, selectedIdx: Math.max(0, p.selectedIdx - 5) } : null);
        }
        return;
      }
      if (key2.pageDown) {
        if (filtered.length > 0) {
          setPicker((p) => p ? { ...p, selectedIdx: Math.min(filtered.length - 1, p.selectedIdx + 5) } : null);
        }
        return;
      }
      if (ch === " " && !picker.filter && picker.kind === "plugins") {
        const chosen = filtered[Math.min(picker.selectedIdx, Math.max(0, filtered.length - 1))];
        if (chosen && chosen.id.startsWith("skill:")) {
          const sName = chosen.id.slice(6);
          const nowOn = toggleCliSkillEnabled(sName, installDir2);
          const refreshedOpts = buildPluginsPickerOptions();
          setPicker((p) => p ? { ...p, options: refreshedOpts } : null);
          appendLog("info", `Skill "${sName}" ${nowOn ? "ENABLED" : "DISABLED"}.`);
          return;
        }
      }
      if (key2.return) {
        const chosen = filtered[Math.min(picker.selectedIdx, Math.max(0, filtered.length - 1))];
        const kind = picker.kind;
        if (!chosen) {
          setPicker(null);
          return;
        }
        const keepOpenInSettings = kind === "settings" && (chosen.id === "cfg:mode" || chosen.id === "cfg:effort");
        if (!keepOpenInSettings) {
          setPicker(null);
        }
        if (kind === "model") {
          const nextProv = chosen.provider ?? provider;
          setProvider(nextProv);
          setModel(chosen.id);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, defaultProvider: nextProv, defaultModel: chosen.id });
          appendLog("info", `Active model set to ${nextProv} / ${chosen.id}`);
        } else if (kind === "mode") {
          const mVal = chosen.id;
          setMode(mVal);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, mode: mVal });
          appendLog("info", `Approval mode set to ${mVal.toUpperCase()}.`);
        } else if (kind === "effort") {
          const eVal = chosen.id;
          setEffort(eVal);
          const cfg = loadCliConfig();
          saveCliConfig({ ...cfg, effort: eVal });
          appendLog("info", `Reasoning effort set to ${eVal.toUpperCase()}.`);
        } else if (kind === "plugins" || kind === "skills") {
          if (chosen.id.startsWith("mkt:")) {
            const mktId = chosen.id.slice(4);
            setBusy(true);
            setLiveStatus(`Installing ${chosen.label}...`);
            void installMarketplacePluginCli(mktId).then((res) => {
              setSkills(discoverMultiPathSkills(workspaceRoot2, installDir2));
              appendLog("info", `Installed "${res.packName}" (${res.filesInstalled} file(s)) into ${res.targetDir}`);
            }).catch((err) => {
              appendLog("error", err instanceof Error ? err.message : "Marketplace install failed.");
            }).finally(() => {
              setBusy(false);
              setLiveStatus("");
            });
          } else if (chosen.id.startsWith("skill:")) {
            const sName = chosen.id.slice(6);
            appendLog("info", `${sName} (${chosen.detail || "local"})
${chosen.description || ""}`, "Skill Details");
          }
        } else if (kind === "settings") {
          if (chosen.id === "cfg:mode") {
            const order = ["ask", "plan", "auto"];
            const next = order[(order.indexOf(mode) + 1) % order.length];
            setMode(next);
            const cfg = loadCliConfig();
            saveCliConfig({ ...cfg, mode: next });
            setPicker(
              (p) => p ? { ...p, options: p.options.map((o) => o.id === "cfg:mode" ? { ...o, detail: next } : o) } : null
            );
          } else if (chosen.id === "cfg:effort") {
            const order = ["low", "med", "high"];
            const next = order[(order.indexOf(effort) + 1) % order.length];
            setEffort(next);
            const cfg = loadCliConfig();
            saveCliConfig({ ...cfg, effort: next });
            setPicker(
              (p) => p ? { ...p, options: p.options.map((o) => o.id === "cfg:effort" ? { ...o, detail: next } : o) } : null
            );
          }
        } else if (kind === "resume") {
          void handleSlashCommand(`/resume ${chosen.id}`);
        } else if (kind === "mcp") {
          if (chosen.id === "act:connect" || chosen.id.startsWith("cfg:")) {
            void connectMcpServers();
          } else if (chosen.id === "act:disconnect") {
            void mcpRef.current.closeAll().then(() => {
              setMcpCount(0);
              setMcpToolCount(0);
              setHasWpSkill(false);
              setHasPlaywright(false);
              appendLog("info", "Disconnected all MCP servers.");
            });
          } else if (chosen.id === "act:add-wp") {
            void handleSlashCommand("/mcp add-wp");
          } else if (chosen.id === "act:status") {
            void handleSlashCommand("/mcp list");
          } else if (chosen.id.startsWith("preset:")) {
            const presetName = chosen.id.slice(7);
            void handleSlashCommand(`/mcp add ${presetName}`);
          }
        }
        return;
      }
      if (key2.backspace || key2.delete) {
        setPicker((p) => p ? { ...p, filter: p.filter.slice(0, -1), selectedIdx: 0 } : null);
        return;
      }
      if (ch && !key2.ctrl && !key2.meta) {
        setPicker((p) => p ? { ...p, filter: p.filter + ch, selectedIdx: 0 } : null);
      }
      return;
    }
    const slashQuery = !wpWizard && historyIdx === -1 && input.startsWith("/") && !input.includes(" ") ? input.toLowerCase() : "";
    const slashMatches = slashQuery ? combinedSlashMenu.filter((m) => m.cmd.trim().startsWith(slashQuery)) : [];
    if (slashMatches.length > 0) {
      if (key2.upArrow) {
        setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (key2.downArrow) {
        setSlashIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (key2.tab) {
        const pick = slashMatches[Math.min(slashIdx, slashMatches.length - 1)];
        setInput(pick.cmd);
        setCursor(pick.cmd.length);
        setSlashIdx(0);
        return;
      }
      if (key2.return) {
        const pick = slashMatches[Math.min(slashIdx, slashMatches.length - 1)];
        setSlashIdx(0);
        if (pick.immediate) {
          setInput("");
          setCursor(0);
          void handleSubmit(pick.cmd.trim());
        } else {
          setInput(pick.cmd);
          setCursor(pick.cmd.length);
        }
        return;
      }
    }
    if (key2.return) {
      setSlashIdx(0);
      void handleSubmit(input);
      return;
    }
    if (key2.ctrl && ch === "l") {
      setLiveStream("");
      setLiveStatus("Scrollback refreshed.");
      return;
    }
    if (key2.ctrl && ch === "a") {
      setCursor(0);
      return;
    }
    if (key2.ctrl && ch === "e") {
      setCursor(input.length);
      return;
    }
    if (key2.ctrl && ch === "u") {
      setInput(input.slice(cursor));
      setCursor(0);
      return;
    }
    if (key2.ctrl && ch === "w") {
      const left = input.slice(0, cursor).replace(/\s+$/, "");
      const cut = left.lastIndexOf(" ") + 1;
      setInput(left.slice(0, cut) + input.slice(cursor));
      setCursor(cut);
      return;
    }
    if (key2.home) {
      setCursor(0);
      return;
    }
    if (key2.end) {
      setCursor(input.length);
      return;
    }
    if ((key2.meta || key2.ctrl) && key2.leftArrow) {
      const left = input.slice(0, cursor).replace(/\s+$/, "");
      const idx = left.lastIndexOf(" ");
      setCursor(idx >= 0 ? idx + 1 : 0);
      return;
    }
    if ((key2.meta || key2.ctrl) && key2.rightArrow) {
      const right = input.slice(cursor);
      const m = right.match(/^\s*\S+/);
      setCursor(m ? cursor + m[0].length : input.length);
      return;
    }
    if (key2.leftArrow || key2.meta && ch === "b") {
      if (key2.meta) {
        const before = input.slice(0, cursor);
        const m = before.match(/\S+\s*$/);
        setCursor(m ? cursor - m[0].length : 0);
      } else {
        setCursor((c) => Math.max(0, c - 1));
      }
      return;
    }
    if (key2.rightArrow || key2.meta && ch === "f") {
      if (key2.meta) {
        const after = input.slice(cursor);
        const m = after.match(/^\s*\S+/);
        setCursor(m ? cursor + m[0].length : input.length);
      } else {
        setCursor((c) => Math.min(input.length, c + 1));
      }
      return;
    }
    if (key2.upArrow) {
      if (history.length > 0) {
        const nextIdx = Math.min(history.length - 1, historyIdx + 1);
        setHistoryIdx(nextIdx);
        setInput(history[nextIdx]);
        setCursor(history[nextIdx].length);
      }
      return;
    }
    if (key2.downArrow) {
      if (historyIdx > 0) {
        const nextIdx = historyIdx - 1;
        setHistoryIdx(nextIdx);
        setInput(history[nextIdx]);
        setCursor(history[nextIdx].length);
      } else {
        setHistoryIdx(-1);
        setInput("");
        setCursor(0);
      }
      return;
    }
    if (key2.backspace || key2.delete) {
      setHistoryIdx(-1);
      if (cursor > 0) {
        if (key2.meta) {
          const before = input.slice(0, cursor);
          const m = before.match(/\S+\s*$/);
          const nextCursor = m ? cursor - m[0].length : 0;
          setInput(input.slice(0, nextCursor) + input.slice(cursor));
          setCursor(nextCursor);
        } else {
          setInput(input.slice(0, cursor - 1) + input.slice(cursor));
          setCursor(cursor - 1);
        }
      }
      return;
    }
    if (ch === "?" && input === "" && !key2.ctrl && !key2.meta) {
      void handleSlashCommand("/help");
      return;
    }
    if (ch && !key2.ctrl && !key2.meta) {
      const text = ch.replace(/\r\n?/g, "\n");
      setHistoryIdx(-1);
      setInput(input.slice(0, cursor) + text + input.slice(cursor));
      setCursor(cursor + text.length);
    }
  });
  const displayInput = wpWizard?.step === "password" ? "\u2022".repeat(input.length) : input;
  const promptLabel = wpWizard ? wpWizard.step === "url" ? "WP Site URL > " : wpWizard.step === "username" ? "WP Username > " : wpWizard.step === "password" ? "WP App Password (masked) > " : "Allow localhost/LAN? (y/n) > " : `${mode.toUpperCase()} > `;
  return h(
    Box,
    { flexDirection: "column" },
    h(
      Static,
      {
        key: `static-${redrawNonce}`,
        items: logs,
        children: (item) => {
          if (item.tone === "banner") {
            return h(
              Box,
              {
                key: item.id,
                flexDirection: "column",
                marginBottom: 1,
                paddingX: 1
              },
              h(
                Box,
                { gap: 1 },
                h(Text, { bold: true, color: "#b8e27f" }, "\u25E2\u25E3"),
                h(Text, { bold: true, color: "white" }, item.title ?? `Intensor Code v${CLI_VERSION}`),
                h(Text, { color: "gray" }, "\xB7 Local-first BYOK Workspace")
              ),
              h(Text, { color: "gray" }, item.text)
            );
          }
          const color = item.tone === "user" ? "#b8e27f" : item.tone === "error" ? "red" : item.tone === "warn" ? "yellow" : item.tone === "tool" ? "cyan" : item.tone === "info" ? "gray" : "white";
          const isUser = item.tone === "user";
          const isInfo = item.tone === "info" || item.tone === "warn";
          return h(
            Box,
            { key: item.id, flexDirection: "column", marginBottom: 1, paddingX: 1 },
            item.title && !isUser ? h(Text, { bold: true, color }, item.title) : null,
            item.diff ? renderDiffLines(item.diff) : isUser ? h(Text, { bold: true, color: "#b8e27f" }, `\u276F ${item.text}`) : isInfo && !item.title ? h(Text, { color: item.tone === "warn" ? "yellow" : "gray" }, `  \u2514 ${item.text}`) : item.tone === "assistant" ? renderTerminalMarkdown(item.text) : h(Text, { color }, item.text)
          );
        }
      }
    ),
    approval ? h(
      Box,
      {
        flexDirection: "column",
        borderStyle: "single",
        borderColor: "yellow",
        paddingX: 1,
        marginBottom: 1
      },
      h(Text, { bold: true, color: "yellow" }, `Approval Required: ${approval.summary}`),
      approval.diff ? renderDiffLines(approval.diff) : null,
      h(Text, { color: "white" }, approval.once ? "[y] Approve   [n] Reject" : "[y] Approve once   [a] Always allow this tool   [n] Deny")
    ) : null,
    busy ? h(
      Box,
      { flexDirection: "column", marginBottom: 1 },
      h(
        Text,
        { color: "cyan" },
        `${["\u280B", "\u2819", "\u2839", "\u2838", "\u283C", "\u2834", "\u2826", "\u2827", "\u2807", "\u280F"][spinFrame]} ${liveStatus || (liveStream ? `Streaming (${liveStream.length.toLocaleString()} chars)` : thinkingChars > 0 ? `Thinking (${thinkingChars.toLocaleString()} chars)` : `Waiting for server...${busyElapsedSec >= 30 ? " no reply yet, possibly queued at the provider. You can keep waiting, or press Esc and try /model" : ""}`)} \xB7 ${busyElapsedSec}s (Esc to cancel)`
      ),
      liveStream ? h(Text, { color: "white" }, liveStream.slice(-800)) : null
    ) : null,
    onboarding ? (() => {
      const provs = [
        "NVIDIA NIM (Free Endpoint \u2014 build.nvidia.com)",
        "Hugging Face Router (Free \u2014 hf_...)",
        "OpenAI (sk-...)",
        "Anthropic Claude (sk-ant-...)",
        "Google Gemini (AIza...)",
        "Custom OpenAI-Compatible URL (Ollama / OpenRouter / Groq)"
      ];
      const tasks = [
        "Full-Stack & Next.js Engineering (Med effort)",
        "WordPress, Elementor & SEO Automation (Med effort)",
        "Research, Strategy & Architecture (High effort)",
        "Fast Terminal & Quick Answers (Low effort)"
      ];
      return h(
        Box,
        { flexDirection: "column", borderStyle: "round", borderColor: "#b8e27f", paddingX: 2, paddingY: 1, marginBottom: 1 },
        h(Text, { bold: true, color: "#b8e27f" }, "Intensor Code \u2014 First-Run Onboarding"),
        onboarding.step === "provider" ? h(
          Box,
          { flexDirection: "column", marginTop: 1 },
          h(Text, { color: "white" }, "Step 1/3 \xB7 Choose your AI provider (keys saved locally in ~/.intensor/config.json):"),
          ...provs.map(
            (label, i) => h(
              Text,
              { key: label, bold: i === onboarding.providerIdx, color: i === onboarding.providerIdx ? "#b8e27f" : "gray" },
              `${i === onboarding.providerIdx ? "\u276F \u25CF " : "  \u25CB "}${label}`
            )
          ),
          h(Box, { marginTop: 1 }, h(Text, { color: "gray" }, "\u2191\u2193 choose \xB7 Enter continue \xB7 Esc skip"))
        ) : onboarding.step === "customUrl" ? h(
          Box,
          { flexDirection: "column", marginTop: 1 },
          h(Text, { color: "white" }, "Step 2/3 \xB7 Enter your Custom OpenAI-Compatible Base URL:"),
          h(
            Box,
            { borderStyle: "single", borderColor: "#374151", paddingX: 1, marginTop: 1 },
            h(Text, { color: "white" }, onboarding.customUrl || "https://openrouter.ai/api/v1")
          ),
          h(Box, { marginTop: 1 }, h(Text, { color: "gray" }, "Type or paste URL \xB7 Enter continue \xB7 Esc skip"))
        ) : onboarding.step === "key" ? h(
          Box,
          { flexDirection: "column", marginTop: 1 },
          h(Text, { color: "white" }, `Step 2/3 \xB7 Paste your ${onboarding.provider.toUpperCase()} API Key (masked):`),
          h(
            Box,
            { borderStyle: "single", borderColor: "#374151", paddingX: 1, marginTop: 1 },
            h(
              Text,
              { color: onboarding.keyDraft ? "#b8e27f" : "gray" },
              onboarding.keyDraft ? "\u2022".repeat(Math.min(40, onboarding.keyDraft.length)) : "Paste API key and press Enter..."
            )
          ),
          h(Box, { marginTop: 1 }, h(Text, { color: "gray" }, "Saved locally (chmod 0600) \xB7 Enter save \xB7 Esc skip"))
        ) : h(
          Box,
          { flexDirection: "column", marginTop: 1 },
          h(Text, { color: "white" }, "Step 3/3 \xB7 Select your primary workflow focus:"),
          ...tasks.map(
            (label, i) => h(
              Text,
              { key: label, bold: i === onboarding.taskIdx, color: i === onboarding.taskIdx ? "#b8e27f" : "gray" },
              `${i === onboarding.taskIdx ? "\u276F \u25CF " : "  \u25CB "}${label}`
            )
          ),
          h(Box, { marginTop: 1 }, h(Text, { color: "gray" }, "\u2191\u2193 choose \xB7 Enter finish & sync models \xB7 Esc skip"))
        )
      );
    })() : null,
    picker ? (() => {
      const currentTab = picker.tabs && picker.tabs.length > 0 ? picker.tabs[picker.activeTabIdx ?? 0] : void 0;
      const tabScoped = currentTab ? picker.options.filter((o) => o.tab === currentTab) : picker.options;
      const q = picker.filter.trim().toLowerCase();
      const filtered = q ? tabScoped.filter(
        (o) => o.label.toLowerCase().includes(q) || o.detail && o.detail.toLowerCase().includes(q) || o.description && o.description.toLowerCase().includes(q)
      ) : tabScoped;
      const safeIdx = Math.min(picker.selectedIdx, Math.max(0, filtered.length - 1));
      const winSize = 6;
      const start = Math.max(0, Math.min(safeIdx - Math.floor(winSize / 2), Math.max(0, filtered.length - winSize)));
      const visible = filtered.slice(start, start + winSize);
      return h(
        Box,
        { flexDirection: "column", borderStyle: "single", borderTop: true, borderBottom: false, borderLeft: false, borderRight: false, borderColor: "#4b5563", paddingX: 1, marginBottom: 1 },
        h(
          Box,
          { gap: 2, marginBottom: 1 },
          h(Text, { bold: true, color: "white" }, picker.title),
          ...picker.tabs ? picker.tabs.map((tName, tIdx) => {
            const isTabActive = tIdx === (picker.activeTabIdx ?? 0);
            return h(
              Text,
              {
                key: tName,
                bold: isTabActive,
                color: isTabActive ? "#050507" : "gray",
                backgroundColor: isTabActive ? "#b8e27f" : void 0
              },
              ` ${tName} `
            );
          }) : [],
          h(Text, { color: "gray" }, `(${filtered.length === 0 ? 0 : safeIdx + 1}/${filtered.length})`)
        ),
        h(
          Box,
          { borderStyle: "single", borderColor: "#374151", paddingX: 1, marginBottom: 1 },
          h(Text, { color: picker.filter ? "white" : "gray" }, `\u2315 ${picker.filter || "Search..."}`)
        ),
        ...visible.length === 0 ? [h(Text, { key: "empty", color: "yellow" }, "  No matching items")] : visible.map((opt, idx) => {
          const absIdx = start + idx;
          const active = absIdx === safeIdx;
          const bullet = opt.enabled === true ? "\u25CF" : "\u25CB";
          return h(
            Box,
            { key: `${opt.id}_${absIdx}`, flexDirection: "column", marginBottom: opt.description ? 1 : 0 },
            h(
              Box,
              { gap: 1 },
              h(
                Text,
                { bold: active, color: active ? "#b8e27f" : "white" },
                `${active ? "\u276F" : " "} ${bullet} ${opt.label}`
              ),
              opt.detail ? h(Text, { color: "gray" }, `\xB7 ${opt.detail}`) : null,
              opt.badge ? h(
                Text,
                { color: opt.badge === "ON" || opt.badge === "ONLINE" || opt.badge === "ACTIVE" || opt.badge === "INSTALLED" ? "#b8e27f" : "gray" },
                `[${opt.badge}]`
              ) : null
            ),
            opt.description ? h(Text, { color: "gray" }, `    ${opt.description.slice(0, 96)}`) : null
          );
        }),
        start + winSize < filtered.length ? h(Text, { color: "gray" }, `  \u2193 ${filtered.length - (start + winSize)} more below`) : null,
        h(
          Box,
          { marginTop: 1 },
          h(
            Text,
            { color: "gray" },
            picker.tabs ? "type to search \xB7 \u2191\u2193/scroll navigate \xB7 \u2190\u2192/Tab tab \xB7 Space toggle \xB7 Enter select \xB7 Esc/right-click back" : "type to search \xB7 \u2191\u2193 navigate \xB7 Enter select \xB7 Esc back"
          )
        )
      );
    })() : null,
    !onboarding && !picker ? h(
      Box,
      { flexDirection: "column" },
      h(
        Box,
        { borderStyle: "single", borderTop: true, borderBottom: true, borderLeft: false, borderRight: false, borderColor: mode === "plan" ? "cyan" : "#374151", paddingX: 1 },
        h(Text, { bold: true, color: "#b8e27f" }, wpWizard ? promptLabel : "\u276F "),
        busy ? h(
          Text,
          { color: "gray" },
          `${["\u280B", "\u2819", "\u2839", "\u2838", "\u283C", "\u2834", "\u2826", "\u2827", "\u2807", "\u280F"][spinFrame]} working (${busyElapsedSec}s \xB7 Esc to cancel)`
        ) : displayInput ? h(
          Text,
          { color: "white" },
          displayInput.slice(0, cursor),
          h(Text, { backgroundColor: "#b8e27f", color: "#050507" }, displayInput[cursor] ?? " "),
          displayInput.slice(cursor + 1)
        ) : h(
          Text,
          { color: "gray" },
          h(Text, { backgroundColor: "#b8e27f", color: "#050507" }, " "),
          'Try "@package.json", "!git status", or type / for commands...'
        )
      ),
      !input.startsWith("/") ? h(
        Box,
        { justifyContent: "space-between", paddingX: 1 },
        h(
          Text,
          { color: mode === "plan" ? "cyan" : "gray" },
          `? shortcuts \xB7 ${mode === "plan" ? "plan mode (read-only)" : mode === "auto" ? "auto-accept" : "ask mode"} (Shift+Tab)`
        ),
        h(
          Text,
          { color: mcpCount > 0 ? "#b8e27f" : "gray" },
          `${(model || provider).split("/").pop()} \xB7 ${effort} effort \xB7 ${skills.length} skills \xB7 ${mcpCount} MCP${hasPlaywright ? "+PW" : ""} \xB7 ${(totalIn + totalOut).toLocaleString()} tok`
        )
      ) : null
    ) : null,
    !onboarding && !picker && !busy && !approval && !wpWizard && input.startsWith("/") && !input.includes(" ") ? (() => {
      const matches = combinedSlashMenu.filter((m) => m.cmd.trim().startsWith(input.toLowerCase()));
      if (matches.length === 0) return null;
      const safeIdx = Math.min(slashIdx, matches.length - 1);
      const win = 7;
      const start = Math.max(0, Math.min(safeIdx - Math.floor(win / 2), Math.max(0, matches.length - win)));
      const visible = matches.slice(start, start + win);
      return h(
        Box,
        { flexDirection: "column", paddingX: 1, marginTop: 0 },
        ...visible.map((m, i) => {
          const active = start + i === safeIdx;
          return h(
            Box,
            { key: `${m.cmd}_${start + i}`, gap: 2 },
            h(
              Text,
              { bold: active, color: active ? "#b8e27f" : "gray" },
              m.cmd.trim().padEnd(22, " ")
            ),
            h(Text, { color: active ? "white" : "gray" }, m.desc.slice(0, 76))
          );
        })
      );
    })() : null
  );
}
var args = process.argv.slice(2);
var workspaceRoot = process.cwd();
var installDir = getInstallDir();
if (args.includes("--version") || args.includes("-v")) {
  console.log(`intensor v${CLI_VERSION}`);
  process.exit(0);
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(`Intensor Code v${CLI_VERSION} \u2014 Command-line intelligence, accelerated.`);
  console.log('Usage: intensor [--version] [--help] [--status] [--resume <threadId>] [-c] [-p "query"] [scan]');
  process.exit(0);
}
if (args[0] === "scan") {
  const result = scanRepositoryMap(workspaceRoot);
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  process.exit(0);
}
if (args.includes("--status")) {
  const s = readLocalWorkspaceStatus(installDir);
  console.log(JSON.stringify({ app: "Intensor", version: CLI_VERSION, ...s }, null, 2));
  process.exit(0);
}
var pIdx = args.indexOf("-p");
if (pIdx >= 0) {
  const query = args.slice(pIdx + 1).join(" ").trim();
  if (!query) {
    console.error('Usage: intensor -p "your query"');
    process.exit(1);
  }
  const cfg = loadCliConfig();
  const creds = resolveCliCredentials(cfg, workspaceRoot, installDir);
  const mcp = new CliMcpManager(installDir);
  const ctrl = new AbortController();
  process.once("SIGINT", () => ctrl.abort());
  try {
    await mcp.connectAll();
    let provider = cfg.defaultProvider ?? getCliConfiguredProviders(creds)[0] ?? "nvidia";
    let model = cfg.defaultModel ?? "";
    if (!model) {
      const synced = await syncCliModels(creds, ctrl.signal);
      if (synced.models.length > 0) {
        provider = synced.models[0].provider;
        model = synced.models[0].id;
      }
    }
    if (!model) {
      throw new Error("No configured provider/model found. Set API key in ~/.intensor/config.json or .env.");
    }
    const rules = loadProjectInstructionFiles(workspaceRoot);
    const expanded = expandAtFileReferences(workspaceRoot, query);
    const res = await runCliChatStream({
      provider,
      model,
      systemPrompt: buildSystemPrompt({
        workspaceRoot,
        mode: "plan",
        instructionPrompt: rules.combinedPrompt,
        skills: discoverMultiPathSkills(workspaceRoot, installDir),
        query,
        hasWpTools: mcp.hasWordPressTools(),
        hasPlaywright: mcp.hasPlaywrightTools()
      }),
      messages: [{ role: "user", content: expanded.prompt }],
      creds,
      effort: cfg.effort ?? "med",
      tools: mcp.getToolDefinitions(),
      executeTool: (name, tArgs, sig) => mcp.callTool(name, tArgs, sig),
      signal: ctrl.signal
    });
    console.log(res.content);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    await mcp.closeAll();
  }
  process.exit();
}
var initialSession = null;
var resumeIdx = args.indexOf("--resume");
var resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : void 0;
if (resumeId) {
  initialSession = loadResumableSession(workspaceRoot, resumeId, installDir);
  if (!initialSession && process.stdout.isTTY === false) {
    console.error(`Thread ${resumeId} not found in Shared Brain or .intensor/sessions/`);
    process.exit(1);
  }
  if (initialSession && process.stdout.isTTY === false) {
    console.log(
      JSON.stringify(
        {
          app: "Intensor",
          version: CLI_VERSION,
          resumed: initialSession.id,
          title: initialSession.title,
          source: initialSession.source,
          messages: initialSession.messages.length
        },
        null,
        2
      )
    );
    process.exit(0);
  }
} else if (args.includes("-c")) {
  const all = listAllResumableSessions(workspaceRoot, installDir);
  initialSession = all[0] ?? null;
}
var instance = render(h(IntensorCodeApp, { workspaceRoot, installDir, initialSession }));
void instance.waitUntilExit().then(() => {
  process.exit(0);
});
