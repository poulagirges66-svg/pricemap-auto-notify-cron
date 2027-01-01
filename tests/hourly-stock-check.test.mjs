import test from "node:test";
import assert from "node:assert/strict";
import { evaluateProductHtmlStock, checkShopifyGroup, collectUrls, rotateWindow } from "../scripts/hourly-stock-check.mjs";

test("Does NOT mark product OOS when 'غير متاح' or 'sold out' appears only in related/suggested products", () => {
  const html = `
    <html>
      <head><title>iPhone 16 Pro Max</title></head>
      <body>
        <h1>iPhone 16 Pro Max 256GB</h1>
        <button>أضف إلى السلة</button>
        <section class="related-products">
          <div class="card"><span>غطاء حماية - غير متاح حالياً</span></div>
          <div class="card"><span>Old Case - Sold Out</span></div>
        </section>
      </body>
    </html>
  `;
  const res = evaluateProductHtmlStock(html);
  assert.equal(res.oos, false);
  assert.equal(res.reason, "uncertain-keep-instock");
});

test("Marks product OOS when primary JSON-LD Product offers.availability is OutOfStock", () => {
  const html = `
    <html>
      <head>
        <script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Product","name":"Galaxy S25","offers":{"@type":"Offer","availability":"https://schema.org/OutOfStock"}}
        </script>
      </head>
      <body><h1>Galaxy S25</h1></body>
    </html>
  `;
  const res = evaluateProductHtmlStock(html);
  assert.equal(res.oos, true);
  assert.equal(res.reason, "jsonld-oos");
});

test("Keeps product in-stock when primary JSON-LD Product has InStock even if page mentions sold out elsewhere", () => {
  const html = `
    <html>
      <head>
        <script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Product","name":"MacBook Air","offers":{"@type":"Offer","availability":"https://schema.org/InStock"}}
        </script>
      </head>
      <body><div>Other color sold out · غير متاح</div></body>
    </html>
  `;
  const res = evaluateProductHtmlStock(html);
  assert.equal(res.oos, false);
  assert.equal(res.reason, "jsonld-instock");
});

const ld = (offers) => `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", offers })}</script>`;
const offer = (price, extra = {}) => ({ "@type": "Offer", availability: "https://schema.org/InStock", priceCurrency: "EGP", price, ...extra });

test("Reads the live price only when it is unambiguous and in EGP", () => {
  assert.equal(evaluateProductHtmlStock(ld(offer("12,999.00"))).livePrice, 12999);
  assert.equal(evaluateProductHtmlStock(ld([offer(9000), offer(9000)])).livePrice, 9000);
  assert.equal(evaluateProductHtmlStock(ld([offer(9000), offer(9500)])).livePrice, undefined);
  assert.equal(evaluateProductHtmlStock(ld(offer(250, { priceCurrency: "USD" }))).livePrice, undefined);
  assert.equal(evaluateProductHtmlStock(ld(offer("12.999,00"))).livePrice, undefined);
});

test("Shopify prices follow the linked variant and are never guessed", async (t) => {
  const product = { available: true, variants: [
    { id: 1, available: true, price: 1000000 },
    { id: 2, available: true, price: 1200000 }
  ] };
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(product)));
  const base = "https://dream2000.com/products/x";
  const res = await checkShopifyGroup(base, [`${base}?variant=2`, `${base}?variant=99`, base]);
  assert.deepEqual(res.priceMap, { [`${base}?variant=2`]: 12000 });
  assert.deepEqual(res.oosMap, {});
});

test("Collects headphone links and non-Shopify links from every section", async (t) => {
  const files = {
    "prices.json": { prices: {} },
    "laptops.json": { laptops: [{ o: [["S", 5000, 1, "https://shop.example/laptop"]] }] },
    "headphones.json": { headphones: [{ o: [["S", 900, 1, "https://shop.example/buds"]] }] }
  };
  t.mock.method(globalThis, "fetch", async (url) => {
    const body = files[String(url).split("/").pop()];
    return body ? new Response(JSON.stringify(body)) : new Response("", { status: 404 });
  });
  assert.deepEqual(await collectUrls(0), ["https://shop.example/laptop", "https://shop.example/buds"]);
});

test("Rotation reaches every link over successive runs", () => {
  const list = Array.from({ length: 10 }, (_, i) => i);
  const seen = new Set([0, 1, 2].flatMap(run => rotateWindow(list, 4, run)));
  assert.equal(seen.size, 10);
});
