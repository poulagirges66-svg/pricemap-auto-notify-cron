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

function extractMetaPrice(src) {
  const m = /<meta\b[^>]+(?:property|name)\s*=\s*["'](?:product:price:amount|og:price:amount)["'][^>]+content\s*=\s*["']([^"']+)["'][^>]*>/i.exec(src)
    || /<meta\b[^>]+content\s*=\s*["']([^"']+)["'][^>]+(?:property|name)\s*=\s*["'](?:product:price:amount|og:price:amount)["'][^>]*>/i.exec(src);
  if (!m) return 0;
  const p = Math.round(Number(String(m[1]).replace(/[^0-9.]/g, "")) || 0);
  return (p >= 100 && p <= 500000) ? p : 0;
}

export function evaluateProductHtmlStock(html) {
  const src = String(html || "");
  if (!src) return { oos: false, reason: "empty-uncertain", livePrice: 0 };

  // 1. Authoritative JSON-LD @type=Product offers.availability + offers.price
  const ldRe = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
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
        const avails = offers
          .map(o => String(o?.availability || "").trim())
          .filter(Boolean);
        const livePrice = offers
          .map(o => Math.round(Number(String(o?.price ?? o?.lowPrice ?? "").replace(/[^0-9.]/g, "")) || 0))
          .find(p => p >= 100 && p <= 500000) || extractMetaPrice(src);
        if (avails.length > 0) {
          if (avails.some(a => /InStock|PreOrder|LimitedAvailability/i.test(a))) {
            return { oos: false, reason: "jsonld-instock", livePrice };
          }
          if (avails.every(a => /OutOfStock|SoldOut|Discontinued/i.test(a))) {
            return { oos: true, reason: "jsonld-oos", livePrice: 0 };
          }
        }
        if (livePrice > 0) {
          return { oos: false, reason: "jsonld-price", livePrice };
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  // 2. Meta tag product:availability / og:availability (scoped to main product head)
  const metaPrice = extractMetaPrice(src);
  const metaMatch = /<meta\b[^>]+(?:property|name)\s*=\s*["'](?:product:availability|og:availability)["'][^>]+content\s*=\s*["']([^"']+)["'][^>]*>/i.exec(src)
    || /<meta\b[^>]+content\s*=\s*["']([^"']+)["'][^>]+(?:property|name)\s*=\s*["'](?:product:availability|og:availability)["'][^>]*>/i.exec(src);
  if (metaMatch) {
    const val = metaMatch[1].trim();
    if (/in\s*stock|instock|available/i.test(val)) return { oos: false, reason: "meta-instock", livePrice: metaPrice };
    if (/out\s*of\s*stock|outofstock|sold\s*out|oos/i.test(val)) return { oos: true, reason: "meta-oos", livePrice: 0 };
  }

  // 3. Uncertain: do NOT mark out-of-stock based on generic page text (e.g. related products)
  return { oos: false, reason: "uncertain-keep-instock", livePrice: metaPrice };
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
    if (!r.ok) return { oos: false, reason: `skip-${r.status}` };
    const html = (await r.text()).slice(0, 220000);
    return evaluateProductHtmlStock(html);
  } catch {
    return { oos: false, reason: "timeout" };
  } finally {
    clearTimeout(timer);
  }
}

async function checkShopifyGroup(baseUrl, urls, timeoutMs = 8000) {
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
    const anyVariantAvailable = prod.available && prod.variants.some(v => v && v.available === true);
    const firstAvailVariant = prod.variants.find(v => v && v.available === true) || prod.variants[0];
    for (const u of urls) {
      const vid = extractVariantId(u);
      if (vid && byVariantId.has(vid)) {
        const v = byVariantId.get(vid);
        if (v.available === false) {
          out[u] = "shopify-variant-oos";
        } else {
          const egp = Math.round(Number(v.price || 0) / 100);
          if (egp >= 100 && egp <= 500000) priceMap[u] = egp;
        }
      } else if (!anyVariantAvailable) {
        out[u] = "shopify-product-oos";
      } else if (firstAvailVariant) {
        const egp = Math.round(Number(firstAvailVariant.price || 0) / 100);
        if (egp >= 100 && egp <= 500000) priceMap[u] = egp;
      }
    }
    return { handled: true, oosMap: out, priceMap };
  } catch {
    return { handled: false, oosMap: out };
  } finally {
    clearTimeout(timer);
  }
}

async function collectUrls() {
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

  // 1. Phones prices.json (prioritize multi-offer popular phones)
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

  // 2. Laptops, Tablets, Watches & Earbuds offers (all 5 catalog sections)
  for (const [path, key] of [
    ["data/laptops.json", "laptops"],
    ["data/tablets.json", "tablets"],
    ["data/watches.json", "watches"],
    ["data/earbuds.json", "earbuds"]
  ]) {
    try {
      const r = await fetch(`${SITE}/${path}`);
      if (!r.ok) continue;
      const d = await r.json();
      const arr = Array.isArray(d?.[key]) ? d[key] : [];
      for (const item of arr) {
        const offers = Array.isArray(item?.o) ? item.o : (Array.isArray(item?.offers) ? item.offers : []);
        for (const o of offers) {
          if (!Array.isArray(o) || o[2] === 0) continue;
          const u = String(o[3] || "").trim();
          if (PRIORITY_SHOPIFY_HOSTS.some(h => u.toLowerCase().includes(h))) {
            addUrl(u);
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // Check ALL priority Shopify store URLs (Dream 2000, Tradeline, etc.) up to 600 + top 80 non-Shopify URLs
  return [...priorityUrls.slice(0, 600), ...otherUrls.slice(0, 80)];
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

  // Phase 1: Fast exact Shopify JSON variant-level checks (grouped by product handle)
  const groupEntries = [...shopifyGroups.entries()];
  const groupBatch = 10;
  for (let i = 0; i < groupEntries.length; i += groupBatch) {
    const slice = groupEntries.slice(i, i + groupBatch);
    const results = await Promise.all(slice.map(async ([base, list]) => [list, await checkShopifyGroup(base, list)]));
    for (const [list, res] of results) {
      if (res.handled) {
        Object.assign(oosUrls, res.oosMap);
        if (res.priceMap) Object.assign(livePrices, res.priceMap);
      } else {
        // Fallback to HTML check for non-Shopify /products/ sites
        for (const u of list.slice(0, 2)) htmlUrls.push(u);
      }
    }
  }

  // Phase 2: HTML OOS + JSON-LD live price checks for non-Shopify stores
  const htmlBatch = 8;
  for (let i = 0; i < htmlUrls.length; i += htmlBatch) {
    const batch = htmlUrls.slice(i, i + htmlBatch);
    const results = await Promise.all(batch.map(async u => [u, await checkHtmlStock(u)]));
    for (const [u, res] of results) {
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
    body: JSON.stringify({ checkedCount: urls.length, oosUrls, livePrices })
  });
  const syncJson = await syncRes.json().catch(() => ({}));
  console.log("Hourly stock & price sync:", JSON.stringify({
    checked: urls.length,
    shopifyProducts: shopifyGroups.size,
    htmlChecked: htmlUrls.length,
    oosFound: Object.keys(oosUrls).length,
    livePricesFound: Object.keys(livePrices).length,
    syncJson
  }));
}

import { pathToFileURL } from "node:url";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
