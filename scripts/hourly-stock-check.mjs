const SITE = "https://pricemap.surge.sh";
const ADMIN = "https://pricemap-admin-422585210203.us-east1.run.app";
const KEY = process.env.AUTO_NOTIFY_KEY || "";

// Structured product-only availability checker (never scans whole HTML for generic words like
// "غير متاح" or "sold out" that can appear in related/suggested product carousels).
function findProductNodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) findProductNodes(item, out);
    return out;
  }
  const t = node["@type"];
  const isProduct = t === "Product" || (Array.isArray(t) && t.includes("Product"));
  if (isProduct) out.push(node);
  if (Array.isArray(node["@graph"])) findProductNodes(node["@graph"], out);
  return out;
}

// "12,999.00" / "12999" / 12999 -> 12999. Anything ambiguous -> 0.
function parsePrice(raw) {
  const s = String(raw ?? "").trim();
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(s)) return 0;
  const p = Math.round(Number(s.replace(/,/g, "")));
  return p >= 100 && p <= 500000 ? p : 0;
}

// A price is returned only when every sellable offer agrees on one EGP value.
function priceFromOffers(offers) {
  const found = new Set();
  for (const o of offers) {
    if (/OutOfStock|SoldOut|Discontinued/i.test(String(o?.availability || ""))) continue;
    const spec = Array.isArray(o?.priceSpecification) ? o.priceSpecification[0] : o?.priceSpecification;
    const currency = String(o?.priceCurrency ?? spec?.priceCurrency ?? "").trim().toUpperCase();
    let raw = o?.price ?? spec?.price;
    if (raw == null && o?.lowPrice != null && parsePrice(o.lowPrice) === parsePrice(o.highPrice)) raw = o.lowPrice;
    const p = parsePrice(raw);
    if (currency !== "EGP" || !p) return 0;
    found.add(p);
  }
  return found.size === 1 ? [...found][0] : 0;
}

export function evaluateProductHtmlStock(html) {
  const src = String(html || "");
  if (!src) return { oos: false, reason: "empty-uncertain" };

  // 1. Authoritative JSON-LD @type=Product offers.availability
  const ldRe = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let livePrice = 0;
  let sawProduct = false;
  const withPrice = (res) => (!res.oos && livePrice ? { ...res, livePrice } : res);
  while ((m = ldRe.exec(src)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const products = findProductNodes(parsed);
      if (products.length > 0) {
        const primary = products[0];
        const offers = Array.isArray(primary.offers)
          ? primary.offers
          : primary.offers
            ? [primary.offers]
            : [];
        if (!sawProduct) {
          sawProduct = true;
          livePrice = priceFromOffers(offers);
        }
        const avails = offers
          .map(o => String(o?.availability || "").trim())
          .filter(Boolean);
        if (avails.length > 0) {
          if (avails.some(a => /InStock|PreOrder|LimitedAvailability/i.test(a))) {
            return withPrice({ oos: false, reason: "jsonld-instock" });
          }
          if (avails.every(a => /OutOfStock|SoldOut|Discontinued/i.test(a))) {
            return { oos: true, reason: "jsonld-oos" };
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  // 2. Meta tag product:availability / og:availability (scoped to main product head)
  const metaMatch = /<meta\b[^>]+(?:property|name)\s*=\s*["'](?:product:availability|og:availability)["'][^>]+content\s*=\s*["']([^"']+)["'][^>]*>/i.exec(src)
    || /<meta\b[^>]+content\s*=\s*["']([^"']+)["'][^>]+(?:property|name)\s*=\s*["'](?:product:availability|og:availability)["'][^>]*>/i.exec(src);
  if (metaMatch) {
    const val = metaMatch[1].trim();
    if (/in\s*stock|instock|available/i.test(val)) return withPrice({ oos: false, reason: "meta-instock" });
    if (/out\s*of\s*stock|outofstock|sold\s*out|oos/i.test(val)) return { oos: true, reason: "meta-oos" };
  }

  // 3. Uncertain: do NOT mark out-of-stock based on generic page text (e.g. related products)
  return withPrice({ oos: false, reason: "uncertain-keep-instock" });
}

const SHOPIFY_PATH_RE = /^(https:\/\/[^/]+\/products\/[^/?#]+)(?:[/?#].*)?$/i;
const PRIORITY_SHOPIFY_HOSTS = ["dream2000.com", "tradelinestores.com", "switchplus.com.eg", "dubai-phone.com"];

const UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

function extractVariantId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return (u.searchParams.get("variant") || "").trim();
  } catch {
    return "";
  }
}

function shopifyBaseUrl(rawUrl) {
  const m = SHOPIFY_PATH_RE.exec(rawUrl);
  if (!m) return null;
  return m[1].replace(/\/+$/, "");
}

export function isSoft404Redirect(originalUrl, finalUrl) {
  if (!originalUrl || !finalUrl || originalUrl === finalUrl) return false;
  try {
    const o = new URL(originalUrl);
    const f = new URL(finalUrl);
    const oPath = o.pathname.replace(/\/+$/, "").toLowerCase();
    const fPath = f.pathname.replace(/\/+$/, "").toLowerCase();
    if (oPath.length > 8 && (fPath === "" || /^\/(en|ar|eg|egypt-en|egypt-ar|home|index\.html|search|404|not-found)$/.test(fPath))) {
      return true;
    }
    if (/\/(404|not-found|error)\b/.test(fPath) && !/\/(404|not-found|error)\b/.test(oPath)) {
      return true;
    }
  } catch {}
  return false;
}

async function checkHtmlStock(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: {
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "ar-EG,ar;q=0.9,en-US;q=0.8,en;q=0.7"
      }
    });
    if (r.status === 404 || r.status === 410) return { oos: true, reason: `HTTP ${r.status}` };
    if (isSoft404Redirect(url, r.url)) return { oos: true, reason: "redirect-soft-404" };
    if (!r.ok) return { oos: false, reason: `skip-${r.status}` };
    const html = (await r.text()).slice(0, 600000);
    return evaluateProductHtmlStock(html);
  } catch {
    return { oos: false, reason: "timeout" };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkShopifyGroup(baseUrl, urls, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const out = {};
  try {
    const r = await fetch(`${baseUrl}.js`, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: {
        "User-Agent": UA,
        "Accept": "application/json,*/*;q=0.8"
      }
    });
    if (r.status === 404 || r.status === 410) {
      for (const u of urls) out[u] = `shopify-HTTP-${r.status}`;
      return { handled: true, oosMap: out };
    }
    if (!r.ok) {
      return { handled: false, oosMap: out };
    }
    const text = await r.text();
    if (!text.trim().startsWith("{")) {
      return { handled: false, oosMap: out };
    }
    const prod = JSON.parse(text);
    if (typeof prod.available !== "boolean" || !Array.isArray(prod.variants)) {
      return { handled: false, oosMap: out };
    }
    const byVariantId = new Map();
    for (const v of prod.variants) {
      if (v && v.id != null) byVariantId.set(String(v.id), v);
    }
    const priceMap = {};
    const available = prod.variants.filter(v => v && v.available === true);
    const anyVariantAvailable = prod.available && available.length > 0;
    const egpOf = (v) => {
      const egp = Math.round(Number(v?.price || 0) / 100);
      return egp >= 100 && egp <= 500000 ? egp : 0;
    };
    // Without a variant in the link, the price is only known if all available variants share it.
    const sharedPrices = new Set(available.map(egpOf));
    const sharedPrice = sharedPrices.size === 1 ? [...sharedPrices][0] : 0;
    for (const u of urls) {
      const vid = extractVariantId(u);
      const v = vid ? byVariantId.get(vid) : null;
      if (v) {
        if (v.available === false) out[u] = "shopify-variant-oos";
        else if (egpOf(v)) priceMap[u] = egpOf(v);
      } else if (!anyVariantAvailable) {
        out[u] = "shopify-product-oos";
      } else if (!vid && sharedPrice) {
        priceMap[u] = sharedPrice;
      }
    }
    return { handled: true, oosMap: out, priceMap };
  } catch {
    return { handled: false, oosMap: out };
  } finally {
    clearTimeout(timer);
  }
}

// Per-run limits. Anything above the limit is covered by the following runs.
const SHOPIFY_PER_RUN = 600;
const OTHER_PER_RUN = 300;

export function rotateWindow(list, size, runIndex) {
  if (list.length <= size) return list.slice();
  const start = (runIndex * size) % list.length;
  return list.slice(start, start + size).concat(list.slice(0, Math.max(0, start + size - list.length)));
}

export async function collectUrls(runIndex = Math.floor(Date.now() / 3_600_000)) {
  const priorityUrls = [];
  const otherUrls = [];
  const seen = new Set();

  const addUrl = (raw) => {
    const u = String(raw || "").trim();
    if (!u.startsWith("https://") || seen.has(u)) return;
    seen.add(u);
    const lower = u.toLowerCase();
    if (PRIORITY_SHOPIFY_HOSTS.some(h => lower.includes(h))) {
      priorityUrls.push(u);
    } else {
      otherUrls.push(u);
    }
  };

  // 1. Phones prices.json (multi-offer popular phones first)
  const pricesRes = await fetch(`${SITE}/data/prices.json`);
  if (!pricesRes.ok) throw new Error(`prices.json HTTP ${pricesRes.status}`);
  const root = await pricesRes.json();
  const map = root.prices || root.data || {};
  const entries = Object.values(map).sort((a, b) => (b?.offers?.length || 0) - (a?.offers?.length || 0));
  for (const entry of entries) {
    const offers = Array.isArray(entry?.offers) ? entry.offers : [];
    for (const o of offers) {
      if (o?.oos === 1) continue;
      addUrl(o?.u || o?.url);
    }
  }

  // 2. Laptops, tablets, watches & headphones (same files the app reads)
  for (const [path, key] of [
    ["data/laptops.json", "laptops"],
    ["data/tablets.json", "tablets"],
    ["data/watches.json", "watches"],
    ["data/headphones.json", "headphones"]
  ]) {
    try {
      const r = await fetch(`${SITE}/${path}`);
      if (!r.ok) {
        console.warn(`${path}: HTTP ${r.status}`);
        continue;
      }
      const d = await r.json();
      const arr = Array.isArray(d?.[key]) ? d[key] : [];
      for (const item of arr) {
        const offers = Array.isArray(item?.o) ? item.o : (Array.isArray(item?.offers) ? item.offers : []);
        for (const o of offers) {
          if (!Array.isArray(o) || o[2] === 0) continue;
          addUrl(o[3]);
        }
      }
    } catch (e) {
      console.warn(`${path}: ${e.message}`);
    }
  }

  console.log(`Store links found: ${priorityUrls.length} Shopify, ${otherUrls.length} other`);
  return [
    ...rotateWindow(priorityUrls, SHOPIFY_PER_RUN, runIndex),
    ...rotateWindow(otherUrls, OTHER_PER_RUN, runIndex)
  ];
}

async function main() {
  if (!KEY) throw new Error("AUTO_NOTIFY_KEY missing");
  const urls = await collectUrls();

  const shopifyGroups = new Map();
  const htmlUrls = [];
  for (const u of urls) {
    const base = shopifyBaseUrl(u);
    if (base) {
      if (!shopifyGroups.has(base)) shopifyGroups.set(base, []);
      shopifyGroups.get(base).push(u);
    } else {
      htmlUrls.push(u);
    }
  }

  const oosUrls = {};
  const livePrices = {};
  // URLs that got a definite answer this run; the server keeps older results for the rest.
  const okUrls = new Set();

  // Phase 1: Fast exact Shopify JSON variant-level checks (grouped by product handle)
  const groupEntries = [...shopifyGroups.entries()];
  const groupBatch = 10;
  for (let i = 0; i < groupEntries.length; i += groupBatch) {
    const slice = groupEntries.slice(i, i + groupBatch);
    const results = await Promise.all(slice.map(async ([base, list]) => [list, await checkShopifyGroup(base, list)]));
    for (const [list, res] of results) {
      if (res.handled) {
        for (const u of list) okUrls.add(u);
        Object.assign(oosUrls, res.oosMap);
        if (res.priceMap) Object.assign(livePrices, res.priceMap);
      } else {
        // Fallback to HTML check for non-Shopify /products/ sites
        htmlUrls.push(...list);
      }
    }
  }

  // Phase 2: HTML OOS + JSON-LD live price checks for non-Shopify stores
  const htmlBatch = 8;
  for (let i = 0; i < htmlUrls.length; i += htmlBatch) {
    const batch = htmlUrls.slice(i, i + htmlBatch);
    const results = await Promise.all(batch.map(async u => [u, await checkHtmlStock(u)]));
    for (const [u, res] of results) {
      if (res.oos || /^(jsonld|meta)-/.test(res.reason)) okUrls.add(u);
      if (res.oos) oosUrls[u] = res.reason;
      else if (res.livePrice >= 100 && res.livePrice <= 500000) livePrices[u] = res.livePrice;
    }
  }

  const syncRes = await fetch(`${ADMIN}/api/cron/stock-sync`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-PriceMap-Cron-Key": KEY
    },
    body: JSON.stringify({ checkedCount: urls.length, oosUrls, livePrices, okUrls: [...okUrls] })
  });
  const syncJson = await syncRes.json().catch(() => ({}));
  console.log("Hourly stock & price sync:", JSON.stringify({
    checked: urls.length,
    verified: okUrls.size,
    shopifyProducts: shopifyGroups.size,
    htmlChecked: htmlUrls.length,
    oosFound: Object.keys(oosUrls).length,
    livePricesFound: Object.keys(livePrices).length,
    syncJson
  }));
  // A rejected upload must show as a failed run, not a green one.
  if (!syncRes.ok) throw new Error(`stock-sync HTTP ${syncRes.status}`);
}

import { pathToFileURL } from "node:url";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
