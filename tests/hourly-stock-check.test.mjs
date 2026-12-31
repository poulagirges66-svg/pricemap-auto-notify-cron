import test from "node:test";
import assert from "node:assert/strict";
import { evaluateProductHtmlStock } from "../scripts/hourly-stock-check.mjs";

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
