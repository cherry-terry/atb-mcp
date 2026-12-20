// Eval-набір для ATB MCP: запускає сервер як MCP-клієнт (stdio) і перевіряє інструменти на живому сайті.
// Запуск: node evals/run.mjs [копія-папки-профілю]. Без аргументу кошик і магазин лише читаються.
// Якщо Claude Desktop запущений, профіль зайнятий: передайте копію профілю аргументом.
import { pathToFileURL, fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const sdk = (p) => pathToFileURL(`${ROOT}/node_modules/@modelcontextprotocol/sdk/dist/esm/${p}`).href;
const { Client } = await import(sdk("client/index.js"));
const { StdioClientTransport } = await import(sdk("client/stdio.js"));

// Тести кошика й магазину змінюють стан сайту, тому виконуються ЛИШЕ з копією профілю (аргумент),
// де кошик і магазин гостьові. На справжньому профілі вони пропускаються.
const PROFILE_COPY = process.argv[2] || null;
// Тестове місто/вулиця — лише з локального файлу evals/test-config.local.json (не публікується):
// { "city": "...", "street": "...", "street2": "..." }
let TEST = {};
try {
  TEST = JSON.parse(fs.readFileSync(new URL("./test-config.local.json", import.meta.url), "utf8"));
} catch {}

// Збережені списки тестів — у тимчасовій папці, щоб не чіпати списки користувача
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "atb-evals-"));
const LISTS_FILE = path.join(DATA_DIR, "lists.json");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [`${ROOT}/src/index.js`],
  env: { ...process.env, ATB_DATA_DIR: DATA_DIR, ...(PROFILE_COPY ? { ATB_PROFILE_DIR: PROFILE_COPY, ATB_ALLOW_GUEST_CART: "1" } : {}) },
  stderr: "pipe",
});
const client = new Client({ name: "atb-evals", version: "1.0.0" });
await client.connect(transport);

const results = [];
const raw = {};
async function call(name, args) {
  const t0 = Date.now();
  try {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? "";
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { ms: Date.now() - t0, isError: !!r.isError, text, data };
  } catch (e) {
    return { ms: Date.now() - t0, isError: true, text: String(e.message || e), data: null, protocolError: true };
  }
}
function record(id, name, checks, res) {
  const failed = checks.filter(([, ok]) => !ok).map(([d]) => d);
  results.push({ id, name, pass: failed.length === 0, failed, ms: res?.ms });
  raw[id] = res?.data ?? res?.text;
  console.error(`${failed.length ? "FAIL" : "PASS"} ${id} ${name} (${res?.ms} ms)${failed.length ? " -> " + failed.join("; ") : ""}`);
}
const norm = (s) => (s || "").toLowerCase();
const listingChecks = (d, { min = 1, max = 999 } = {}) => {
  const items = d?.items || [];
  const urls = items.map((i) => i.url).filter(Boolean);
  return [
    [`к-сть у межах [${min}..${max}] (є ${items.length})`, items.length >= min && items.length <= max],
    ["у всіх є назва", items.every((i) => i.title && i.title.length > 2)],
    ["у всіх ціна > 0 і < 10000", items.every((i) => typeof i.price_uah === "number" && i.price_uah > 0 && i.price_uah < 10000)],
    ["усі url ведуть на /product/", items.every((i) => /atbmarket\.com\/.*product/.test(i.url || ""))],
    ["немає дублікатів url", new Set(urls).size === urls.length],
    ["стара ціна > поточної (де є)", items.every((i) => i.old_price_uah == null || i.old_price_uah > i.price_uah)],
    ["назва не склеєна з ціною/кнопкою", items.every((i) => !/грн|₴|у кошик/i.test(i.title))],
    ["назва не підмінена попередженням 18+", items.every((i) => !/для повнолітніх/i.test(i.title))],
  ];
};
const relevance = (d, stems) => {
  const items = d?.items || [];
  const hit = items.filter((i) => stems.some((s) => norm(i.title).includes(s))).length;
  return [`релевантність ≥70% (${hit}/${items.length})`, items.length > 0 && hit / items.length >= 0.7];
};

// ---------- Пошук ----------
const searchCases = [
  ["S1", "молоко", ["молок"]],
  ["S2", "гречка", ["греч"]],
  ["S3", "молоко 2.5%", ["молок"]],
  ["S4", "кава мелена", ["кав"]],
  ["S5", "банани", ["банан"]],
  ["S6", "сир твердий", ["сир"]],
];
let firstProduct = null;
let discounted = null;
for (const [id, q, stems] of searchCases) {
  const r = await call("atb_search_products", { query: q, limit: 20 });
  if (!firstProduct && r.data?.items?.[0]) firstProduct = r.data.items[0];
  if (!discounted) discounted = r.data?.items?.find((i) => i.old_price_uah);
  record(id, `пошук «${q}»`, [["без помилки", !r.isError], ...listingChecks(r.data, { min: 3, max: 20 }), relevance(r.data, stems)], r);
}
{
  const r = await call("atb_search_products", { query: "хліб", limit: 3 });
  record("S7", "limit=3 дотримується", [["без помилки", !r.isError], ...listingChecks(r.data, { min: 1, max: 3 })], r);
}
{
  const r = await call("atb_search_products", { query: "qzxwvjk", limit: 10 });
  record("S8", "безглуздий запит → 0 результатів без помилки", [["без помилки", !r.isError], ["count = 0", r.data?.count === 0]], r);
}
{
  const r = await call("atb_search_products", { query: "a" });
  record("S9", "запит з 1 символу відхиляється валідацією", [["помилка валідації", r.isError]], r);
}
{
  const r = await call("atb_search_products", { query: "moloko", limit: 10 });
  record("S10", "латиниця «moloko» (інформативно)", [["без помилки", !r.isError]], r);
}

// ---------- Товар ----------
if (firstProduct) {
  const r = await call("atb_get_product", { url: firstProduct.url });
  const d = r.data || {};
  record("P1", "деталі першого товару з пошуку «молоко»", [
    ["без помилки", !r.isError],
    ["назва є", !!d.title],
    ["назва збігається з пошуком", norm(d.title).slice(0, 20) === norm(firstProduct.title).slice(0, 20)],
    [`ціна збігається з пошуком (${d.price_uah} vs ${firstProduct.price_uah})`, Math.abs((d.price_uah ?? -1) - firstProduct.price_uah) < 0.01],
    ["стара ціна узгоджена", (d.old_price_uah ?? null) === (firstProduct.old_price_uah ?? null)],
    ["in_stock — boolean", typeof d.in_stock === "boolean"],
    ["назва без SEO-сміття", !/➤|купити|АТБ Маркет/.test(d.title || "")],
  ], r);
} else record("P1", "деталі товару", [["є товар із пошуку", false]], null);
{
  const r = await call("atb_get_product", { url: "https://evil.example.com/product/1" });
  record("P2", "чужий домен відхиляється", [["помилка", r.isError], ["пояснення про atbmarket.com", /atbmarket/.test(r.text)]], r);
}
{
  const r = await call("atb_get_product", { url: "https://www.atbmarket.com/product/neisnuyuchyi-tovar-000000" });
  const d = r.data || {};
  record("P3", "неіснуючий товар → помилка «не знайдено»", [["помилка", r.isError], ["згадано 404/не знайдено", /404|не знайдено/i.test(r.text)]], r);
}
if (discounted) {
  const r = await call("atb_get_product", { url: discounted.url });
  const d = r.data || {};
  record("P5", "товар зі знижкою: стара ціна як у пошуку", [
    ["без помилки", !r.isError],
    [`ціна ${d.price_uah} vs ${discounted.price_uah}`, Math.abs((d.price_uah ?? -1) - discounted.price_uah) < 0.01],
    [`стара ціна ${d.old_price_uah} vs ${discounted.old_price_uah}`, Math.abs((d.old_price_uah ?? -1) - discounted.old_price_uah) < 0.01],
  ], r);
} else record("P5", "товар зі знижкою", [["є товар зі знижкою в пошуку", false]], null);
{
  const r = await call("atb_get_product", { url: "https://atbmarket.com.evil.io/product/1" });
  record("P4", "піддомен-підробка atbmarket.com.evil.io відхиляється", [["помилка", r.isError]], r);
}

// ---------- Сторінка / категорія ----------
let catUrl = null;
{
  const r = await call("atb_read_page", {});
  const d = r.data || {};
  catUrl = (d.links || []).map((l) => l.href).find((h) => /\/catalog\/[^/?#]+/.test(h) && !/\/catalog\/?$/.test(h));
  record("R1", "головна сторінка читається", [
    ["без помилки", !r.isError],
    ["текст > 500 символів", (d.text || "").length > 500],
    ["посилань ≥ 10", (d.links || []).length >= 10],
    ["знайдено посилання на категорію", !!catUrl],
  ], r);
}
{
  const r = await call("atb_read_page", { url: "https://www.atbmarket.com/", max_chars: 500 });
  record("R2", "max_chars=500 дотримується", [["без помилки", !r.isError], ["text ≤ 500", (r.data?.text || "x".repeat(999)).length <= 500]], r);
}
{
  const r = await call("atb_read_page", { url: "https://google.com" });
  record("R3", "read_page не відкриває чужі сайти", [["помилка", r.isError]], r);
}
if (catUrl) {
  const r = await call("atb_get_category", { url: catUrl, limit: 40 });
  record("C1", `категорія ${catUrl.replace(/^https?:\/\/[^/]+/, "")}`, [["без помилки", !r.isError], ...listingChecks(r.data, { min: 5, max: 40 })], r);
} else record("C1", "категорія", [["є url категорії", false]], null);
{
  const r = await call("atb_get_category", { url: "/catalog/molocni-produkti-ta-ajca", limit: 5 });
  record("C2", "відносний url категорії (інформативно)", [["без помилки", !r.isError]], r);
}

// ---------- Кошик (лише читання) ----------
{
  const r = await call("atb_get_cart", {});
  const d = r.data || {};
  record("K1", "кошик читається зі сторінки /shop/cart", [
    ["без помилки", !r.isError],
    [`page_url містить /shop/cart (є ${d.page_url})`, /\/shop\/cart/.test(d.page_url || "")],
    ["items — масив", Array.isArray(d.items)],
    ["є logged_in", typeof d.logged_in === "boolean"],
    ["у кожної позиції назва й кількість", (d.items || []).every((i) => i.title && i.quantity > 0)],
  ], r);
}

// ---------- Ціна за кг/л і сегмент ----------
{
  const r = await call("atb_search_products", { query: "молоко", limit: 20 });
  const items = r.data?.items || [];
  const withUnit = items.filter((i) => i.price_per_kg_uah > 0 || i.price_per_l_uah > 0);
  const sane = withUnit.every((i) => {
    const v = i.price_per_kg_uah ?? i.price_per_l_uah;
    return v > 5 && v < 3000;
  });
  record("U1", "ціна за кг/л і сегмент у пошуку «молоко»", [
    ["без помилки", !r.isError],
    [`ціна за кг/л у ≥80% (${withUnit.length}/${items.length})`, items.length > 0 && withUnit.length / items.length >= 0.8],
    ["ціна за кг/л у розумних межах", sane],
    ["у всіх є segment low|medium", items.every((i) => ["low", "medium"].includes(i.segment))],
    [`бренд є у ≥80%`, items.filter((i) => i.brand).length / Math.max(1, items.length) >= 0.8],
  ], r);
}
{
  const r = await call("atb_search_products", { query: "своя лінія", limit: 20 });
  const items = r.data?.items || [];
  const low = items.filter((i) => i.segment === "low" && i.own_brand).length;
  record("U2", "«Своя Лінія» → segment low", [["без помилки", !r.isError], [`low у ≥70% (${low}/${items.length})`, items.length > 0 && low / items.length >= 0.7]], r);
}
{
  const r = await call("atb_search_products", { query: "банани", limit: 5 });
  const b = (r.data?.items || []).find((i) => /^банан/i.test(i.title));
  record("U3", "ваговий товар: ціна за кг = ціна", [
    ["без помилки", !r.isError],
    ["знайдено банан", !!b],
    ["sold_by = weight", b?.sold_by === "weight"],
    ["price_per_kg = price", b && b.price_per_kg_uah === b.price_uah],
  ], r);
}

// ---------- Акції ----------
{
  const r = await call("atb_get_promotions", { source: "economy", limit: 30 });
  const items = r.data?.items || [];
  record("PR1", "акція «Економія»", [
    ["без помилки", !r.isError],
    ...listingChecks(r.data, { min: 10, max: 30 }),
    ["у всіх є discount_pct", items.every((i) => i.discount_pct > 0)],
    ["відсортовано за знижкою", items.every((i, k) => k === 0 || items[k - 1].discount_pct >= i.discount_pct)],
  ], r);
}
{
  const r = await call("atb_get_promotions", { source: "campaigns" });
  const c = r.data?.campaigns || [];
  record("PR2", "перелік акцій", [["без помилки", !r.isError], [`акцій ≥ 3 (${c.length})`, c.length >= 3], ["усі url на /promo/", c.every((x) => /\/promo\//.test(x.url))]], r);
}
{
  const r = await call("atb_get_promotions", { url: "https://google.com/promo/x" });
  record("PR3", "акція з чужим url відхиляється", [["помилка", r.isError]], r);
}

// ---------- Зручність: заміни, бюджет, списки, підбір від акцій (кошик не змінюється) ----------
const milk = (await call("atb_search_products", { query: "молоко 2.5%", limit: 20 })).data?.items?.find(
  (i) => i.in_stock && /молоко/i.test(i.title) && /2[.,]5\s*%/.test(i.title)
);
const grech = (await call("atb_search_products", { query: "гречка", limit: 10 })).data?.items?.find((i) => i.in_stock && i.sold_by === "unit");
const banana = (await call("atb_search_products", { query: "банани", limit: 5 })).data?.items?.find((i) => i.sold_by === "weight");
if (milk) {
  const r = await call("atb_find_substitutes", { url: milk.url, limit: 5 });
  const subs = r.data?.substitutes || [];
  record("SUB1", "заміни для молока 2.5% за url", [
    ["без помилки", !r.isError],
    [`є заміни (${subs.length})`, subs.length >= 1],
    ["серед замін немає самого товару", subs.every((s) => new URL(s.url).pathname !== new URL(milk.url).pathname)],
    ["усі заміни — молоко", subs.every((s) => /молок/i.test(s.title))],
    ["перша заміна теж 2.5%", /2[.,]5\s*%/.test(subs[0]?.title || "")],
    ["є similarity і price_diff_uah", subs.every((s) => typeof s.similarity === "number" && typeof s.price_diff_uah === "number")],
  ], r);
  const c = await call("atb_find_substitutes", { url: milk.url, prefer: "cheapest", limit: 5 });
  const cs = c.data?.substitutes || [];
  const up = (s) => s.price_per_kg_uah ?? s.price_per_l_uah ?? s.price_uah;
  record("SUB2", "prefer=cheapest сортує за ціною за кг/л", [["без помилки", !c.isError], ["відсортовано", cs.every((s, k) => k === 0 || up(cs[k - 1]) <= up(s))]], c);
} else record("SUB1", "заміни для молока", [["знайдено молоко 2.5% у наявності", false]], null);
{
  const r = await call("atb_find_substitutes", { query: "гречка", max_price_uah: 80 });
  const subs = r.data?.substitutes || [];
  record("SUB3", "заміни за query «гречка» з max_price", [
    ["без помилки", !r.isError],
    [`є заміни (${subs.length})`, subs.length >= 1],
    ["усі — гречка", subs.every((s) => /греч/i.test(s.title))],
    ["усі ≤ 80 грн", subs.every((s) => s.price_uah <= 80)],
  ], r);
}
{
  const r = await call("atb_find_substitutes", {});
  record("SUB4", "заміни без url і query → помилка", [["помилка", r.isError]], r);
}

if (grech && banana) {
  // Списки
  {
    const r = await call("atb_save_list", { name: "Тест evals", items: [{ url: grech.url, quantity: 2 }, { url: banana.url, quantity: 1.2 }] });
    const its = r.data?.items || [];
    const file = fs.existsSync(LISTS_FILE) ? JSON.parse(fs.readFileSync(LISTS_FILE, "utf8")) : null;
    record("L1", "atb_save_list: збереження з url", [
      ["без помилки", !r.isError],
      ["2 позиції", r.data?.items_count === 2],
      ["назви підтягнуто з сайту", its.every((i) => i.title && i.title.length > 3)],
      ["категорії підтягнуто", its.every((i) => i.category)],
      ["файл у ATB_DATA_DIR, не в репозиторії", !!file?.lists?.["тест evals"] && !fs.existsSync(`${ROOT}/lists.json`)],
    ], r);
  }
  {
    const r = await call("atb_save_list", { name: "тест EVALS", mode: "merge", items: [{ url: grech.url, quantity: 3 }, { url: milk?.url || grech.url, quantity: 1 }] });
    const its = r.data?.items || [];
    const g = its.find((i) => new URL(i.url).pathname === new URL(grech.url).pathname);
    record("L2", "merge: кількість оновлюється, нові додаються, назва без урахування регістру", [
      ["без помилки", !r.isError],
      [`позицій ${milk ? 3 : 2} (є ${its.length})`, its.length === (milk ? 3 : 2)],
      ["гречка: 3", g?.quantity === 3],
    ], r);
  }
  {
    const all = await call("atb_get_lists", {});
    const one = await call("atb_get_lists", { name: "Тест evals", check_prices: true });
    const d = one.data || {};
    const sum = (d.items || []).reduce((s, i) => s + (i.line_total_uah || 0), 0);
    record("L3", "atb_get_lists: перелік і вміст із цінами", [
      ["без помилок", !all.isError && !one.isError],
      ["список є в переліку", (all.data?.lists || []).some((l) => l.name === "Тест evals")],
      ["у всіх позицій ціна", (d.items || []).every((i) => i.price_uah > 0)],
      [`сума = сумі позицій (${d.estimated_total_uah})`, d.estimated_total_uah > 0 && Math.abs(sum - d.estimated_total_uah) < 0.05],
    ], one);
  }
  {
    const r = await call("atb_get_lists", { name: "неіснуючий список" });
    record("L4", "неіснуючий список → помилка з назвами наявних", [["помилка", r.isError], ["названо наявний список", /Тест evals/.test(r.text)]], r);
  }
  {
    const r = await call("atb_save_list", { name: "Битий", items: [{ url: "https://www.atbmarket.com/product/neisnuyuchyi-tovar-000000", quantity: 1 }] });
    const r2 = await call("atb_save_list", { name: "Чужий", items: [{ url: "https://evil.example.com/product/1", quantity: 1 }] });
    record("L5", "список з неіснуючим/чужим товаром", [["неіснуючий відхилено (rejected)", r.data?.rejected?.length === 1 && r.data?.items_count === 0], ["чужий домен → помилка", r2.isError]], r);
    await call("atb_delete_list", { name: "Битий" });
  }

  // Бюджет
  let total = null;
  {
    const r = await call("atb_check_budget", { list_name: "Тест evals", budget_uah: 100000 });
    total = r.data?.estimated_total_uah;
    record("B1", "бюджет із запасом → within_budget", [["без помилки", !r.isError], ["within_budget", r.data?.within_budget === true], ["left_uah > 0", r.data?.left_uah > 0], ["немає suggestions", !r.data?.suggestions]], r);
  }
  {
    const budget = Math.max(1, Math.floor((total || 100) * 0.8));
    const r = await call("atb_check_budget", { list_name: "Тест evals", budget_uah: budget });
    const d = r.data || {};
    const sg = d.suggestions || [];
    record("B2", `замалий бюджет (${budget} грн) → план замін`, [
      ["без помилки", !r.isError],
      ["within_budget = false", d.within_budget === false],
      ["over_by_uah > 0", d.over_by_uah > 0],
      ["suggestions — масив", Array.isArray(d.suggestions)],
      ["кожна заміна дешевша й економить", sg.every((s) => s.with.price_uah < s.replace.price_uah && s.saving_uah > 0)],
      ["гречку замінено гречкою, а не іншою крупою", sg.every((s) => !/греч/i.test(s.replace.title) || /греч/i.test(s.with.title))],
      ["банан не замінено іншим фруктом", sg.every((s) => !/банан/i.test(s.replace.title) || /банан/i.test(s.with.title))],
      ["сума після замін узгоджена", Math.abs(d.estimated_total_uah - sg.reduce((s, x) => s + x.saving_uah, 0) - d.total_after_suggestions_uah) < 0.05],
      ["є hint, якщо не вкладаємось", d.within_budget_after_suggestions || /ліміт/.test(d.hint || "")],
    ], r);
  }
  {
    const r = await call("atb_check_budget", { budget_uah: 100 });
    record("B3", "бюджет без items і list_name → помилка", [["помилка", r.isError]], r);
  }
} else record("L1", "тестові товари для списків", [["знайдено гречку й банани", false]], null);

// Підбір від акцій
{
  const r = await call("atb_promo_picks", { pages: 2, limit: 15 });
  const it = r.data?.items || [];
  record("PP1", "найвигідніші з «Економії»", [
    ["без помилки", !r.isError],
    [`товарів 1..15 (${it.length})`, it.length >= 1 && it.length <= 15],
    ["переглянуто ≥1 сторінки", r.data?.pages_scanned >= 1],
    ["у всіх знижка > 0", it.every((i) => i.discount_pct > 0)],
    ["відсортовано за знижкою", it.every((i, k) => k === 0 || it[k - 1].discount_pct >= i.discount_pct)],
  ], r);
}
{
  const r = await call("atb_promo_picks", { wishes: ["сир", "кава"], pages: 3, sort: "saving" });
  const g = r.data?.groups || [];
  record("PP2", "побажання «сир», «кава», сортування за економією", [
    ["без помилки", !r.isError],
    ["2 групи", g.length === 2],
    ["збіги релевантні", g.every((x) => x.matches.every((m) => `${m.title} ${m.category}`.toLowerCase().includes(x.wish === "сир" ? "сир" : "кав")))],
    ["відсортовано за saving_uah", g.every((x) => x.matches.every((m, k) => k === 0 || (x.matches[k - 1].saving_uah || 0) >= (m.saving_uah || 0)))],
  ], r);
}
{
  const r = await call("atb_promo_picks", { pages: 2, min_discount: 30, limit: 50 });
  record("PP3", "min_discount=30", [["без помилки", !r.isError], ["усі ≥ 30%", (r.data?.items || []).every((i) => i.discount_pct >= 30)]], r);
}
if (grech && banana) {
  const r = await call("atb_promo_picks", { list_name: "Тест evals", pages: 2 });
  const g = r.data?.groups || [];
  record("PP4", "що зі збереженого списку по акції", [
    ["без помилки", !r.isError],
    [`груп стільки, скільки позицій (${g.length})`, g.length >= 2],
    ["аналоги тієї ж категорії", g.every((x) => Array.isArray(x.similar_on_promo))],
  ], r);
}

// ---------- Кошик: зміни (лише на копії профілю, кошик повертається у вихідний стан) ----------
const qtyOf = (cart, url) => cart?.items?.find((i) => i.url && new URL(i.url).pathname === new URL(url).pathname)?.quantity ?? 0;
if (PROFILE_COPY) {
  const start = await call("atb_get_cart", {});
  const snapshot = (start.data?.items || []).map((i) => `${i.url}|${i.quantity}`).sort();
  const buck = (await call("atb_search_products", { query: "гречка", limit: 10 })).data?.items?.find((i) => i.sold_by === "unit" && i.in_stock && !qtyOf(start.data, i.url));
  const ban = (await call("atb_search_products", { query: "банани", limit: 5 })).data?.items?.find((i) => i.sold_by === "weight" && !qtyOf(start.data, i.url));
  if (buck && ban) {
    {
      const r = await call("atb_add_many", { items: [{ url: buck.url, quantity: 2 }, { url: ban.url, quantity: 1.5 }] });
      const res = r.data?.results || [];
      record("K2", "atb_add_many: штучний 2 шт + ваговий 1.5 кг", [
        ["без помилки", !r.isError],
        ["додано 2", r.data?.added === 2],
        ["штучний: 2 у кошику", res[0]?.quantity_in_cart === 2],
        ["ваговий: 1.5 у кошику", res[1]?.quantity_in_cart === 1.5],
      ], r);
    }
    {
      const r = await call("atb_add_to_cart", { url: buck.url, quantity: 1 });
      record("K3", "atb_add_to_cart додає до наявної кількості (2+1)", [["без помилки", !r.isError], ["у кошику 3", r.data?.quantity_in_cart === 3]], r);
    }
    {
      const r = await call("atb_update_quantity", { url: buck.url, quantity: 5 });
      const c = await call("atb_get_cart", {});
      record("K4", "atb_update_quantity за url → 5", [["без помилки", !r.isError], ["ok", r.data?.ok === true], ["кошик: 5", qtyOf(c.data, buck.url) === 5]], r);
    }
    {
      const r = await call("atb_update_quantity", { name: ban.title, quantity: 0.7 });
      const c = await call("atb_get_cart", {});
      record("K5", "atb_update_quantity за назвою ваговий → 0.7 кг", [["без помилки", !r.isError], ["кошик: 0.7", qtyOf(c.data, ban.url) === 0.7]], r);
    }
    {
      const r = await call("atb_update_quantity", { name: "qzxwvjk неіснуючий", quantity: 1 });
      record("K6", "зміна товару, якого немає в кошику → помилка", [["помилка", r.isError], ["пояснення", /немає/i.test(r.text)]], r);
    }
    {
      const r1 = await call("atb_remove_from_cart", { url: buck.url });
      const r2 = await call("atb_remove_from_cart", { name: ban.title });
      const c = await call("atb_get_cart", {});
      record("K7", "atb_remove_from_cart за url і за назвою", [
        ["без помилок", !r1.isError && !r2.isError],
        ["обидва removed", r1.data?.removed === true && r2.data?.removed === true],
        ["у кошику їх немає", !qtyOf(c.data, buck.url) && !qtyOf(c.data, ban.url)],
      ], r1);
    }
    {
      const r = await call("atb_add_many", { items: [{ url: "https://evil.example.com/product/1", quantity: 1 }] });
      record("K8", "add_many з чужим url: помилка по позиції, кошик не чіпається", [["без падіння", !r.isError], ["failed = 1", r.data?.failed === 1]], r);
    }
  } else record("K2", "тестові товари для кошика", [["знайдено штучний і ваговий", false]], null);

  // Бюджет і збережені списки в кошику
  if (grech && banana) {
    {
      const r = await call("atb_add_many", { items: [{ url: grech.url, quantity: 2 }], budget_uah: 1 });
      const c = await call("atb_get_cart", {});
      record("KB1", "add_many понад бюджет → нічого не додано, є план", [
        ["без помилки", !r.isError],
        ["over_budget", r.data?.over_budget === true],
        ["added = 0", r.data?.added === 0],
        ["є budget.over_by_uah", r.data?.budget?.over_by_uah > 0],
        ["кошик не змінився", JSON.stringify((c.data?.items || []).map((i) => `${i.url}|${i.quantity}`).sort()) === JSON.stringify(snapshot)],
      ], r);
    }
    {
      const r = await call("atb_add_list_to_cart", { name: "Тест evals", budget_uah: 100000 });
      const c = await call("atb_get_cart", {});
      record("KB2", "atb_add_list_to_cart у межах бюджету", [
        ["без помилки", !r.isError],
        [`додано всі (${r.data?.added}/${r.data?.results?.length})`, r.data?.added === r.data?.results?.length && r.data?.added >= 2],
        ["гречка в кошику", qtyOf(c.data, grech.url) >= 3],
        ["банани в кошику", qtyOf(c.data, banana.url) >= 1.2],
      ], r);
      // Повертаємо кошик: прибираємо позиції списку, яких не було до тестів
      for (const it of r.data?.results || []) {
        const was = (start.data?.items || []).find((i) => i.url && new URL(i.url).pathname === new URL(it.url).pathname);
        if (was) await call("atb_update_quantity", { url: it.url, quantity: was.quantity });
        else if (it.ok) await call("atb_remove_from_cart", { url: it.url });
      }
    }
    {
      const r = await call("atb_add_list_to_cart", { name: "неіснуючий список" });
      record("KB3", "add_list_to_cart з неіснуючим списком → помилка", [["помилка", r.isError]], r);
    }
  }
  // Товар не в наявності → заміни (інформативно: залежить від асортименту)
  {
    const oos = (await call("atb_search_products", { query: "молоко", limit: 60 })).data?.items?.find((i) => i.in_stock === false);
    if (oos) {
      const r = await call("atb_add_many", { items: [{ url: oos.url, quantity: 1 }] });
      const one = r.data?.results?.[0];
      record("KB4", "відсутній товар → substitutes у результаті", [["без падіння", !r.isError], ["failed = 1", r.data?.failed === 1], ["є substitutes", Array.isArray(one?.substitutes)]], r);
      if (one?.ok) await call("atb_remove_from_cart", { url: oos.url });
    } else console.error("SKIP KB4: у пошуку «молоко» немає товару без наявності");
  }
  const end = await call("atb_get_cart", {});
  const endSnap = (end.data?.items || []).map((i) => `${i.url}|${i.quantity}`).sort();
  record("K9", "кошик повернувся у вихідний стан", [["склад і кількості як до тестів", JSON.stringify(endSnap) === JSON.stringify(snapshot)]], end);
} else console.error("SKIP K2–K9: тести змін кошика лише з копією профілю");

// ---------- Магазин ----------
{
  const r = await call("atb_get_store", {});
  record("ST1", "atb_get_store", [["без помилки", !r.isError], ["є поле chosen", typeof r.data?.chosen === "boolean"]], r);
}
{
  const r = await call("atb_find_stores", { city: "Львів" });
  record("ST2", "магазини Львова без вулиці", [["без помилки", !r.isError], [`магазинів ≥ 10 (${r.data?.count})`, r.data?.count >= 10], ["у всіх є id і адреса", (r.data?.stores || []).every((s) => s.id && s.address)]], r);
}
{
  const r = await call("atb_find_stores", { city: "Неіснуючеместо" });
  record("ST3", "невідоме місто → помилка", [["помилка", r.isError]], r);
}
if (TEST.city && TEST.street) {
  const f = await call("atb_find_stores", { city: TEST.city, street: TEST.street });
  record("ST4", "пошук магазину за вулицею без номера будинку", [["без помилки", !f.isError], [`рівно 1 кандидат (${f.data?.count})`, f.data?.count === 1]], f);
  if (PROFILE_COPY && f.data?.count === 1) {
    const original = (await call("atb_get_store", {})).data;
    const s = await call("atb_set_store", { city: TEST.city, store_id: f.data.stores[0].id });
    const now = (await call("atb_get_store", {})).data;
    record("ST5", "atb_set_store за store_id", [
      ["без помилки", !s.isError],
      ["changed", s.data?.changed === true],
      ["get_store показує новий магазин", now?.delivery_type === "pickup" && /\d/.test(now?.store || "")],
    ], s);
    if (TEST.street2) {
      const s2 = await call("atb_set_store", { city: TEST.city, store: TEST.street2 });
      record("ST6", "atb_set_store за частиною адреси", [["без помилки", !s2.isError], ["changed", s2.data?.changed === true]], s2);
    }
    // Повернення початкового магазину
    let restored = "немає що повертати: спочатку магазин не був обраний";
    if (original?.chosen && original.delivery_type === "pickup") {
      const back = await call("atb_set_store", { city: original.city, store: (original.store || "").replace(/№\s*\d+\s*/, "") });
      restored = back.data?.changed ? "повернуто" : `НЕ повернуто: ${back.text.slice(0, 200)}`;
    } else if (original?.chosen) restored = `НЕ повернуто: початково був спосіб ${original.delivery_type}`;
    console.error(`Магазин після тестів: ${restored}`);
    record("ST7", "початковий магазин відновлено", [[restored, !/^НЕ/.test(restored)]], { ms: 0 });
  }
} else console.error("SKIP ST4–ST7: немає evals/test-config.local.json");

// ---------- Протокол ----------
{
  const t = await client.listTools();
  const names = t.tools.map((x) => x.name).sort();
  const expected = [
    "atb_add_list_to_cart", "atb_add_many", "atb_add_to_cart", "atb_check_budget", "atb_delete_list", "atb_find_stores",
    "atb_find_substitutes", "atb_get_cart", "atb_get_category", "atb_get_lists", "atb_get_product",
    "atb_get_promotions", "atb_get_store", "atb_login", "atb_logout", "atb_promo_picks", "atb_read_page", "atb_remove_from_cart", "atb_save_list",
    "atb_search_products", "atb_set_store", "atb_update_quantity",
  ];
  record("M1", "список інструментів", [[`рівно ${expected.length} очікуваних (є ${names.join(",")})`, JSON.stringify(names) === JSON.stringify(expected)], ["у всіх є опис", t.tools.every((x) => x.description?.length > 20)]], { ms: 0 });
}

await client.close();
const pass = results.filter((r) => r.pass).length;
console.error(`\nРАЗОМ: ${pass}/${results.length} пройдено`);
fs.writeFileSync(new URL("./eval-results.local.json", import.meta.url), JSON.stringify({ results, raw }, null, 2));
process.exit(0);
