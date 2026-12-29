const SITE = "https://pricemap.surge.sh";
const ADMIN = "https://pricemap-admin-422585210203.us-east1.run.app";
const KEY = process.env.AUTO_NOTIFY_KEY || "";

// Detects out-of-stock wording in Arabic & English across Egyptian electronics stores
const OOS_PATTERNS = [
  /نفذت\s*الكمية/i,
  /نفدت\s*الكمية/i,
  /غير\s*متوفر(?:\s*حاليا|\s*حاليًا)?/i,
  /غير\s*متاح(?:\s*حاليا|\s*حاليًا)?/i,
  /انتهت\s*الكمية/i,
  /out\s*of\s*stock/i,
  /sold\s*out/i,
  /currently\s*unavailable/i,
  /temporarily\s*out\s*of\s*stock/i,
  /schema\.org\/OutOfStock/i,
  /"availability"\s*:\s*"[^"]*OutOfStock"/i
];

const IN_STOCK_PATTERNS = [
  /schema\.org\/InStock/i,
  /"availability"\s*:\s*"[^"]*InStock"/i
];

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
    // Schema.org availability is the most authoritative signal on non-Shopify pages
    if (IN_STOCK_PATTERNS.some(re => re.test(html))) return { oos: false, reason: "schema-instock" };
    const hit = OOS_PATTERNS.find(re => re.test(html));
    if (hit) return { oos: true, reason: hit.source.slice(0, 32) };
    return { oos: false, reason: "ok" };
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
    const anyVariantAvailable = prod.available && prod.variants.some(v => v && v.available === true);
    for (const u of urls) {
      const vid = extractVariantId(u);
      if (vid && byVariantId.has(vid)) {
        const v = byVariantId.get(vid);
        if (v.available === false) {
          out[u] = "shopify-variant-oos";
        }
      } else if (!anyVariantAvailable) {
        out[u] = "shopify-product-oos";
      }
    }
    return { handled: true, oosMap: out };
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

  // 2. Laptops & Tablets Dream 2000 / Shopify offers
  for (const [path, key] of [["data/laptops.json", "laptops"], ["data/tablets.json", "tablets"]]) {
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

  // Phase 1: Fast exact Shopify JSON variant-level checks (grouped by product handle)
  const groupEntries = [...shopifyGroups.entries()];
  const groupBatch = 10;
  for (let i = 0; i < groupEntries.length; i += groupBatch) {
    const slice = groupEntries.slice(i, i + groupBatch);
    const results = await Promise.all(slice.map(async ([base, list]) => [list, await checkShopifyGroup(base, list)]));
    for (const [list, res] of results) {
      if (res.handled) {
        Object.assign(oosUrls, res.oosMap);
      } else {
        // Fallback to HTML check for non-Shopify /products/ sites
        for (const u of list.slice(0, 2)) htmlUrls.push(u);
      }
    }
  }

  // Phase 2: HTML OOS checks for non-Shopify stores
  const htmlBatch = 8;
  for (let i = 0; i < htmlUrls.length; i += htmlBatch) {
    const batch = htmlUrls.slice(i, i + htmlBatch);
    const results = await Promise.all(batch.map(async u => [u, await checkHtmlStock(u)]));
    for (const [u, res] of results) {
      if (res.oos) oosUrls[u] = res.reason;
    }
  }

  const syncRes = await fetch(`${ADMIN}/api/cron/stock-sync`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-PriceMap-Cron-Key": KEY
    },
    body: JSON.stringify({ checkedCount: urls.length, oosUrls })
  });
  const syncJson = await syncRes.json().catch(() => ({}));
  console.log("Hourly stock sync:", JSON.stringify({
    checked: urls.length,
    shopifyProducts: shopifyGroups.size,
    htmlChecked: htmlUrls.length,
    oosFound: Object.keys(oosUrls).length,
    syncJson
  }));
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
