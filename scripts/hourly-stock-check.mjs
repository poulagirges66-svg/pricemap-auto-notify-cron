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

async function checkUrlStock(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "ar-EG,ar;q=0.9,en-US;q=0.8,en;q=0.7"
      }
    });
    if (r.status === 404 || r.status === 410) return { oos: true, reason: `HTTP ${r.status}` };
    if (!r.ok) return { oos: false, reason: `skip-${r.status}` };
    const html = (await r.text()).slice(0, 220000);
    // Schema.org availability is the most authoritative signal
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

async function main() {
  if (!KEY) throw new Error("AUTO_NOTIFY_KEY missing");
  const pricesRes = await fetch(`${SITE}/data/prices.json`);
  if (!pricesRes.ok) throw new Error(`prices.json HTTP ${pricesRes.status}`);
  const root = await pricesRes.json();
  const map = root.prices || root.data || {};

  // Collect unique top in-stock offer URLs (prioritizing popular / multi-offer phones)
  const urls = [];
  const seen = new Set();
  const entries = Object.values(map).sort((a, b) => (b?.offers?.length || 0) - (a?.offers?.length || 0));
  for (const entry of entries) {
    const offers = Array.isArray(entry?.offers) ? entry.offers : [];
    for (const o of offers) {
      const u = String(o?.u || o?.url || "").trim();
      if (!u.startsWith("https://") || o?.oos === 1 || seen.has(u)) continue;
      seen.add(u);
      urls.push(u);
      if (urls.length >= 60) break;
    }
    if (urls.length >= 60) break;
  }

  const oosUrls = {};
  const batchSize = 8;
  for (let i = 0; i < urls.length; i += batchSize) {
    const batch = urls.slice(i, i + batchSize);
    const results = await Promise.all(batch.map(async u => [u, await checkUrlStock(u)]));
    for (const [u, res] of results) {
      if (res.oos) oosUrls[u] = res.reason;
    }
  }

  const syncRes = await fetch(`${ADMIN}/api/cron/stock-sync?key=${encodeURIComponent(KEY)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ checkedCount: urls.length, oosUrls })
  });
  const syncJson = await syncRes.json().catch(() => ({}));
  console.log("Hourly stock sync:", JSON.stringify({ checked: urls.length, oosFound: Object.keys(oosUrls).length, syncJson }));
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
