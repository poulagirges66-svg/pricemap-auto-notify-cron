import fs from "node:fs";

const SITE = "https://pricemap.surge.sh";
const ADMIN = "https://pricemap-admin-422585210203.us-east1.run.app";

const SECTIONS = [
  { key: "phones", label: "📱 الموبايلات", path: "/data/prices.json" },
  { key: "laptops", label: "💻 اللابتوب", path: "/data/laptops.json" },
  { key: "tablets", label: "📲 التابلت", path: "/data/tablets.json" },
  { key: "watches", label: "⌚ الساعات", path: "/data/watches.json" },
  { key: "headphones", label: "🎧 السماعات", path: "/data/headphones.json" },
  { key: "used", label: "♻️ المستعمل", path: "/data/used-list.json" },
  { key: "deals", label: "🔥 العروض", path: "/data/deals.json" }
];

async function timedFetchJson(url, timeoutMs = 18000) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const ms = Date.now() - t0;
    if (!res.ok) return { ok: false, status: res.status, ms, error: `HTTP ${res.status}` };
    const json = await res.json();
    return { ok: true, status: res.status, ms, json };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, error: e?.message || "Fetch error" };
  } finally {
    clearTimeout(timer);
  }
}

async function timedFetchStatus(url, timeoutMs = 12000) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return { ok: res.ok, status: res.status, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, error: e?.message || "Error" };
  } finally {
    clearTimeout(timer);
  }
}

function fmt(n) {
  return Math.round(Number(n) || 0).toLocaleString("en-US");
}

function minOfferPrice(item) {
  const direct = Number(item?.best_price_egp || item?.lowest_price_egp || item?.low || item?.p || 0);
  if (direct > 0) return direct;
  const offers = Array.isArray(item?.o) ? item.o : (Array.isArray(item?.offers) ? item.offers : []);
  let best = 0;
  for (const o of offers) {
    const p = Array.isArray(o) ? Number(o[1] || 0) : Number(o?.p || o?.price || 0);
    if (p > 0 && (best === 0 || p < best)) best = p;
  }
  return best;
}

async function main() {
  const now = new Date();
  const cairoDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(now);
  const cairoTime = new Intl.DateTimeFormat("ar-EG", {
    timeZone: "Africa/Cairo",
    dateStyle: "medium",
    timeStyle: "short"
  }).format(now);

  const issues = [];
  const priceWarnings = [];
  const sectionLines = [];
  let topDrops = [];

  for (const s of SECTIONS) {
    const r = await timedFetchJson(SITE + s.path);
    if (!r.ok) {
      issues.push(`❌ فشل تحميل ${s.label} (${s.path}): ${r.error}`);
      sectionLines.push(`| ${s.label} | ❌ خطأ (${r.error}) | — | — | ${r.ms}ms |`);
      continue;
    }
    const root = r.json || {};
    let total = 0;
    let priced = 0;
    let zeroPrice = 0;
    let noImage = 0;
    let anomalies = 0;

    if (s.key === "phones") {
      const map = root.prices || root.data || {};
      const entries = Object.entries(map);
      total = entries.length;
      for (const [id, v] of entries) {
        const p = Number(v?.best?.p || 0);
        if (p > 0) {
          priced++;
          if (p > 350000) {
            anomalies++;
            if (priceWarnings.length < 8) priceWarnings.push(`موبايل بسعر غير منطقي: \`${id}\` (${fmt(p)} ج)`);
          }
        } else {
          zeroPrice++;
        }
      }
      if (root.built_at) {
        const ageH = (Date.now() - Date.parse(root.built_at)) / 3600000;
        if (Number.isFinite(ageH) && ageH > 36) {
          issues.push(`⚠️ بيانات أسعار الموبايلات لم تتحدث منذ ${Math.round(ageH)} ساعة (${root.built_at})`);
        }
      }
    } else if (s.key === "deals") {
      const cmp = Array.isArray(root.compare) ? root.compare : [];
      const drp = Array.isArray(root.drops) ? root.drops : [];
      total = cmp.length + drp.length;
      priced = cmp.length;
      topDrops = cmp
        .filter(x => Number(x?.saving) >= 500 && Number(x?.price) >= 4500 && x?.name)
        .sort((a, b) => Number(b.saving) - Number(a.saving))
        .slice(0, 6);
    } else if (s.key === "used") {
      const arr = Array.isArray(root.rows) ? root.rows : (Array.isArray(root.items) ? root.items : (Array.isArray(root) ? root : []));
      total = arr.length;
      for (const it of arr) {
        const p = Array.isArray(it) ? Number(it[3] || 0) : Number(it?.p || it?.price || 0);
        if (p > 0) priced++; else zeroPrice++;
      }
    } else {
      const arr = Array.isArray(root[s.key]) ? root[s.key] : (Array.isArray(root.items) ? root.items : []);
      total = arr.length;
      for (const it of arr) {
        const p = minOfferPrice(it);
        if (p > 0) {
          priced++;
          if (s.key === "laptops" && (p < 5000 || p > 450000)) {
            anomalies++;
            if (priceWarnings.length < 8) priceWarnings.push(`لابتوب بسعر شاذ: **${it.m || it.model || it.id}** (${fmt(p)} ج)`);
          }
        } else {
          zeroPrice++;
        }
        if (!it?.img && !(Array.isArray(it?.imgs) && it.imgs.length > 0)) noImage++;
      }
      if (noImage > 0 && s.key === "laptops") {
        priceWarnings.push(`قسم اللابتوب: ${noImage} جهاز بدون صورة أصلية (بيتم تعويضهم تلقائياً بصور الموديل الشقيق في التطبيق)`);
      }
    }

    if (total === 0) issues.push(`❌ قسم ${s.label} فارغ (0 أجهزة)!`);
    if (s.key !== "deals" && s.key !== "used" && zeroPrice > Math.max(5, total * 0.25)) {
      issues.push(`⚠️ قسم ${s.label} فيه ${zeroPrice} جهاز بدون سعر من أصل ${total}`);
    }
    const extraInfo = anomalies > 0 ? `⚠️ ${anomalies} شاذ` : (zeroPrice > 0 && s.key !== "deals" ? `${zeroPrice} بلا سعر` : "✅ ممتاز");
    sectionLines.push(`| ${s.label} | ${fmt(total)} | ${fmt(priced)} | ${extraInfo} | ${r.ms}ms |`);
  }

  // Server & Stock Health Checks
  const [cfgRes, ovRes, stockRes, privRes] = await Promise.all([
    timedFetchJson(`${ADMIN}/api/config`),
    timedFetchJson(`${ADMIN}/api/overrides`),
    timedFetchJson(`${ADMIN}/api/stock-status`),
    timedFetchStatus(`${ADMIN}/privacy`)
  ]);

  const serverLines = [];
  if (!cfgRes.ok) {
    issues.push(`🚨 سيرفر الإعدادات (/api/config) لا يستجيب: ${cfgRes.error}`);
    serverLines.push(`- ❌ \`/api/config\`: ${cfgRes.error}`);
  } else {
    const c = cfgRes.json || {};
    serverLines.push(`- ✅ \`/api/config\`: يعمل بنجاح (${cfgRes.ms}ms) · الصيانة: ${c.maintenance ? "🔴 مفعّلة" : "🟢 مغلقة"} · التحديث الإجباري: ${c.forceUpdate ? "🔴 مفعّل" : "🟢 مغلق"}`);
    serverLines.push(`- ⚡ **نبض السوق اليوم:** ${c.showMarketPulse === false ? "مخفي" : "ظاهر"} · أقل سنة: **${c.pulseMinYear ?? 2025}** · جهاز مثبّت: ${c.pulsePinnedId ? `\`${c.pulsePinnedId}\`` : "تلقائي"}`);
    if (c.maintenance) issues.push("⚠️ وضع الصيانة مفعّل حالياً على التطبيق!");
    if (c.forceUpdate) issues.push("⚠️ التحديث الإجباري مفعّل حالياً على التطبيق!");
  }

  if (!ovRes.ok) {
    issues.push(`🚨 مسار الأسعار اليدوية (/api/overrides) لا يستجيب: ${ovRes.error}`);
    serverLines.push(`- ❌ \`/api/overrides\`: ${ovRes.error}`);
  } else {
    const ovCount = Object.keys(ovRes.json || {}).length;
    serverLines.push(`- ✅ \`/api/overrides\`: يعمل بنجاح (${ovRes.ms}ms) · التعديلات اليدوية النشطة: **${ovCount}**`);
  }

  let stockSummaryLine = "- ❌ تعذر قراءة حالة فحص المخزون المباشر";
  if (!stockRes.ok) {
    issues.push(`⚠️ مسار فحص المخزون (/api/stock-status) لا يستجيب: ${stockRes.error}`);
  } else {
    const st = stockRes.json || {};
    const oosMap = st.oosUrls || {};
    const oosKeys = Object.keys(oosMap);
    const dreamCount = oosKeys.filter(u => u.toLowerCase().includes("dream2000")).length;
    const ageMin = st.updatedAt ? Math.round((Date.now() - Date.parse(st.updatedAt)) / 60000) : null;
    if (ageMin != null && ageMin > 180) {
      issues.push(`⚠️ فحص المخزون التلقائي متوقف منذ ${Math.round(ageMin / 60)} ساعة!`);
    }
    stockSummaryLine = `- ✅ \`/api/stock-status\`: تم فحص **${fmt(st.checkedCount || 0)}** رابط · مستبعد **${fmt(oosKeys.length)}** عرض نافذ (منهم **${fmt(dreamCount)}** في Dream 2000) · آخر تحديث منذ ${ageMin != null ? `${ageMin} دقيقة` : "—"}`;
  }
  serverLines.push(stockSummaryLine);

  if (!privRes.ok) {
    issues.push(`⚠️ صفحة سياسة الخصوصية (/privacy) أرجعت HTTP ${privRes.status}`);
    serverLines.push(`- ❌ \`/privacy\`: HTTP ${privRes.status}`);
  } else {
    serverLines.push(`- ✅ \`/privacy\`: جاهزة لـ Google Play (${privRes.ms}ms)`);
  }

  const statusEmoji = issues.length === 0 ? "✅" : "🚨";
  const title = `${statusEmoji} مراجعة PriceMap اليومية (12:00 ص) — ${cairoDate}${issues.length > 0 ? ` (${issues.length} مشكلة)` : " (سليم 100%)"}`;

  const body = [
    `@poulagirges66-svg`,
    ``,
    `### 🕛 المراجعة الشاملة التلقائية (12:00 منتصف الليل بتوقيت مصر) — ${cairoTime}`,
    ``,
    `## 1. تنبيهات الأخطاء والمشاكل`,
    issues.length === 0
      ? `✅ **مفيش أي أخطاء أو مشاكل النهاردة!** السيرفر، فحص المخزون، وكل الأقسام شغالين بكفاءة 100%.`
      : issues.map(x => `- ${x}`).join("\n"),
    ``,
    `## 2. حالة السيرفر وفحص المخزون المباشر (Dream 2000 & المتاجر)`,
    ...serverLines,
    ``,
    `## 3. مراجعة الأسعار والأقسام (7 مصادر)`,
    `| القسم | الإجمالي | المسعّر | ملاحظات الأسعار | السرعة |`,
    `|---|---|---|---|---|`,
    ...sectionLines,
    ...(priceWarnings.length > 0 ? [
      ``,
      `### 🔎 ملاحظات تدقيق الأسعار والصور`,
      ...priceWarnings.map(w => `- ${w}`)
    ] : []),
    ``,
    `## 4. 🔥 أقوى 6 تخفيضات حديثة اليوم (سمارت فون فقط)`,
    topDrops.length === 0
      ? `- لا توجد تخفيضات حديثة مسجّلة حالياً`
      : topDrops.map((d, i) => `${i + 1}. **${d.name}** — ${fmt(d.price)} جنيه (توفير **${fmt(d.saving)} ج** · ${d.store || "—"})`).join("\n"),
    ``,
    `---`,
    `🔗 [فتح لوحة تحكم PriceMap](${ADMIN})`
  ].join("\n");

  fs.writeFileSync("/tmp/report_title.txt", title, "utf8");
  fs.writeFileSync("/tmp/report_body.md", body, "utf8");
  console.log("Generated midnight audit report:", title);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
