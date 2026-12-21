#!/usr/bin/env node
/**
 * ATB MCP — пошук товарів і цін на atbmarket.com через Playwright.
 *
 * Інструменти:
 *   atb_search_products  — пошук за назвою
 *   atb_get_category     — товари зі сторінки категорії
 *   atb_get_product      — деталі одного товару
 *   atb_read_page        — видимий текст будь-якої сторінки atbmarket.com (запасний варіант)
 *   atb_add_to_cart      — додати товар у кошик (замовлення не оформлює)
 *   atb_add_many         — додати список товарів одним викликом
 *   atb_update_quantity  — змінити кількість товару в кошику
 *   atb_remove_from_cart — видалити товар із кошика
 *   atb_get_cart         — що зараз у кошику (зі сторінки /shop/cart)
 *   atb_get_promotions   — акція «Економія», перелік акцій, товари акції
 *   atb_get_store        — обраний магазин / спосіб отримання
 *   atb_find_stores      — магазини міста (за вулицею), з id
 *   atb_set_store        — обрати самовивіз із магазину
 *   atb_find_substitutes — схожі товари на заміну (відсутній або дорожчий товар)
 *   atb_check_budget     — сума списку проти ліміту бюджету + план дешевших замін
 *   atb_save_list / atb_get_lists / atb_add_list_to_cart / atb_delete_list — збережені списки
 *   atb_promo_picks      — підбір з акції «Економія» за побажаннями або збереженим списком
 *   atb_login / atb_logout — вхід в акаунт АТБ у видимому вікні браузера / вихід і видалення сесії
 *
 * Змінні середовища (у розширенні .mcpb задаються через налаштування user_config):
 *   ATB_BROWSER          — auto (типово) | msedge | chrome | chromium: який браузер запускати
 *   ATB_DATA_DIR         — папка даних: профіль браузера (сесія) і збережені списки (за замовч. ~/.atb-mcp)
 *   ATB_PROFILE_DIR      — окрема папка профілю браузера (за замовч. <ATB_DATA_DIR>/browser-profile)
 *   ATB_SHOW_BROWSER=true або ATB_HEADLESS=0 — показувати вікно браузера (для налагодження)
 *   ATB_BASE_URL         — за замовчуванням https://www.atbmarket.com
 *   ATB_SEARCH_PATH      — шаблон пошуку, {q} замінюється на запит (за замовч. /sch?lang=uk&query={q})
 *   ATB_MIN_DELAY_MS     — мінімальна пауза між запитами до сайту (за замовч. 1500)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const VERSION = "0.4.3";

/** Значення змінної середовища; порожнє або непідставлене "${user_config...}" вважаємо відсутнім. */
const cfg = (k) => {
  const v = (process.env[k] || "").trim();
  return v && !v.startsWith("${") ? v : undefined;
};
/** "~" на початку шляху → домашня папка. */
const expandHome = (p) => (p && /^~(?=$|[\\/])/.test(p) ? path.join(os.homedir(), p.slice(1)) : p);

const BASE_URL = (cfg("ATB_BASE_URL") || "https://www.atbmarket.com").replace(/\/$/, "");
const SEARCH_PATH = cfg("ATB_SEARCH_PATH") || "/sch?lang=uk&query={q}";
const LOGIN_CLI = process.argv.includes("--login") || process.argv.includes("--warmup");
const HEADLESS = !(cfg("ATB_HEADLESS") === "0" || /^(true|1|yes)$/i.test(cfg("ATB_SHOW_BROWSER") || "") || LOGIN_CLI);
const MIN_DELAY_MS = Number(cfg("ATB_MIN_DELAY_MS") || 1500) || 1500;
const BROWSER = (cfg("ATB_BROWSER") || "auto").toLowerCase();

// Усі дані сервера — в одній папці користувача (не в папці розширення і не в репозиторії):
//   browser-profile/ — cookies і сесія сайту; lists.json — збережені списки.
// За замовчуванням ~/.atb-mcp: Claude Desktop із Microsoft Store перенаправляє нові файли в %APPDATA% у прихований каталог.
const DATA_DIR = expandHome(cfg("ATB_DATA_DIR")) || path.join(os.homedir(), ".atb-mcp");
// Попередні версії тримали профіль у ~/.atb-mcp-profile — використовуємо його, поки не з'явиться новий
const LEGACY_PROFILE_DIR = path.join(os.homedir(), ".atb-mcp-profile");
// (лише якщо папка даних типова, а не задана в налаштуваннях)
const DEFAULT_DATA_DIR = path.join(os.homedir(), ".atb-mcp");
const PROFILE_DIR =
  expandHome(cfg("ATB_PROFILE_DIR")) ||
  (path.resolve(DATA_DIR) === path.resolve(DEFAULT_DATA_DIR) &&
  !fs.existsSync(path.join(DATA_DIR, "browser-profile")) &&
  fs.existsSync(LEGACY_PROFILE_DIR)
    ? LEGACY_PROFILE_DIR
    : path.join(DATA_DIR, "browser-profile"));

// stdout зайнятий протоколом MCP — усі логи тільки в stderr
const log = (...a) => console.error("[atb-mcp]", ...a);

// ---------- Браузер ----------
// Використовуємо браузер, що вже встановлений у системі (Edge або Chrome), через Playwright channel,
// тож окремий Chromium завантажувати не треба. Профіль — власний, не профіль браузера користувача.
let contextPromise = null;
let contextHeadless = HEADLESS;
let browserUsed = null;
let lastNavAt = 0;

// Claude Desktop може тримати кілька копій сервера одночасно (наприклад, окрему для кнопок у картках), а профіль браузера
// водночас відкриває лише один процес. Тому копії ділять його через файл-замок: власник раз на секунду оновлює замок,
// а коли інша копія просить профіль і поточної роботи немає — закриває свій браузер і звільняє замок.
const LOCK_FILE = path.join(DATA_DIR, "browser.lock");
const WANT_FILE = path.join(DATA_DIR, "browser.want");
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 60000;
const LOCK_ID = `${process.pid}-${Date.now()}`;
let lockTimer = null;
let busyPages = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readFileOr = (file, fallback) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
};
const fileAge = (file) => {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
};

async function acquireProfile() {
  if (lockTimer) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(LOCK_FILE, LOCK_ID, { flag: "wx" });
      await sleep(50);
      if (readFileOr(LOCK_FILE) === LOCK_ID) break;
    } catch (e) {
      // EPERM/EBUSY: Windows ще видаляє старий файл
      if (!["EEXIST", "EPERM", "EBUSY"].includes(e.code)) throw e;
    }
    // Власник не оновлює замок — його процес завершився
    if ((fileAge(LOCK_FILE) ?? 0) > LOCK_STALE_MS) fs.rmSync(LOCK_FILE, { force: true });
    else if (Date.now() > deadline) {
      throw new Error(
        "Браузер АТБ зайнятий іншою копією розширення. Якщо відкрито вікно входу в АТБ, закрий його. " +
          "Якщо ні, спробуй ще раз за хвилину."
      );
    } else {
      try {
        fs.writeFileSync(WANT_FILE, LOCK_ID);
      } catch {}
    }
    await sleep(300);
  }
  fs.rmSync(WANT_FILE, { force: true });
  lockTimer = setInterval(() => {
    try {
      fs.utimesSync(LOCK_FILE, new Date(), new Date());
    } catch {}
    const wanted = (fileAge(WANT_FILE) ?? Infinity) < 5000 && readFileOr(WANT_FILE) !== LOCK_ID;
    // Вікно входу (видимий браузер) не закриваємо: ним користується людина
    if (wanted && busyPages === 0 && contextPromise && (contextHeadless || !HEADLESS)) closeContext();
  }, 1000);
  lockTimer.unref();
}

function releaseProfile() {
  if (!lockTimer) return;
  clearInterval(lockTimer);
  lockTimer = null;
  if (readFileOr(LOCK_FILE) === LOCK_ID) fs.rmSync(LOCK_FILE, { force: true });
}

function browserCandidates() {
  if (BROWSER !== "auto") return [BROWSER];
  return process.platform === "win32" ? ["msedge", "chrome", "chromium"] : ["chrome", "msedge", "chromium"];
}

async function launchBrowser(headless) {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const errors = [];
  for (const name of browserCandidates()) {
    try {
      const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
        ...(name === "chromium" ? {} : { channel: name }),
        headless,
        locale: "uk-UA",
        timezoneId: "Europe/Kyiv",
        viewport: { width: 1366, height: 900 },
      });
      browserUsed = name;
      log(`браузер: ${name}, headless=${headless}`);
      return ctx;
    } catch (e) {
      const msg = String(e?.message || e).split("\n")[0];
      errors.push(`${name}: ${msg}`);
      // Профіль зайнятий іншим процесом — інші браузери не допоможуть
      if (/ProcessSingleton|already in use|user data directory is already/i.test(String(e?.message))) break;
    }
  }
  throw new Error(
    "Не вдалося запустити браузер. Потрібен Microsoft Edge або Google Chrome. " +
      "Якщо браузер встановлено, можливо, профіль сервера зайнятий іншим процесом (наприклад, другою копією Claude Desktop). " +
      `Деталі: ${errors.join(" | ")}`
  );
}

function startContext(headless) {
  contextHeadless = headless;
  const closing = closingPromise;
  const p = closing.then(acquireProfile).then(() => launchBrowser(headless)).then(
    (ctx) => {
      // Користувач закрив вікно (після atb_login) — наступний виклик запустить браузер знову, у фоні
      ctx.on("close", () => {
        if (contextPromise !== p) return;
        contextPromise = null;
        releaseProfile();
      });
      return ctx;
    },
    (e) => {
      if (contextPromise === p) {
        contextPromise = null;
        releaseProfile();
      }
      throw e;
    }
  );
  contextPromise = p;
  return p;
}

async function getContext() {
  return contextPromise || startContext(HEADLESS);
}

let closingPromise = Promise.resolve();
/** Закриває браузер і звільняє профіль. Новий запуск чекає, поки закриття завершиться. */
function closeContext() {
  const p = contextPromise;
  contextPromise = null;
  if (p) {
    closingPromise = closingPromise.then(async () => {
      const ctx = await p.catch(() => null);
      await ctx?.close().catch(() => {});
      releaseProfile();
    });
  }
  return closingPromise;
}

function assertAtbUrl(url) {
  const u = new URL(url, BASE_URL);
  if (!/(^|\.)atbmarket\.com$/i.test(u.hostname)) {
    throw new Error(`Дозволені лише адреси atbmarket.com, отримано: ${u.hostname}`);
  }
  return u.toString();
}

async function isChallenge(page) {
  const title = (await page.title().catch(() => "")) || "";
  if (/just a moment|attention required|перевірка/i.test(title)) return true;
  return (await page.locator("#challenge-form, #cf-challenge-running, iframe[src*='challenges.cloudflare']").count()) > 0;
}

/** Черга переходів: паралельні виклики чекають один за одним, тож пауза MIN_DELAY_MS діє і для них. */
let navQueue = Promise.resolve();
function navTurn() {
  const turn = navQueue.then(async () => {
    const wait = lastNavAt + MIN_DELAY_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNavAt = Date.now();
  });
  navQueue = turn;
  return turn;
}

/** Зміни кошика виконуються по черзі: інакше два одночасні додавання читають ту саму стару кількість. */
let cartQueue = Promise.resolve();
function withCartLock(fn) {
  const run = cartQueue.then(fn);
  cartQueue = run.catch(() => {});
  return run;
}

/** Відкриває сторінку, чекає на рендер і проходження захисту. */
async function openPage(url) {
  await navTurn();

  busyPages++; // поки сторінка відкрита, профіль іншій копії не віддаємо
  let page;
  try {
    page = await (await getContext()).newPage();
  } catch (e) {
    busyPages--;
    throw e;
  }
  page.once("close", () => busyPages--);
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });

    // Захист від ботів: даємо до 25 с (у видимому режимі людина може клікнути)
    const deadline = Date.now() + (contextHeadless ? 25000 : 120000);
    while ((await isChallenge(page)) && Date.now() < deadline) {
      await page.waitForTimeout(1000);
    }
    if (await isChallenge(page)) {
      throw new Error(
        "Сайт показує перевірку на бота. Виклич інструмент atb_login: відкриється вікно браузера, " +
          "де користувач пройде перевірку (і за бажанням увійде в акаунт), а потім закриє вікно."
      );
    }

    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    // Прокрутка для ледачого завантаження карток
    for (let i = 0; i < 4; i++) {
      await page.mouse.wheel(0, 2500);
      await page.waitForTimeout(400);
    }
    return page;
  } catch (e) {
    await page.close().catch(() => {});
    throw e;
  }
}

// ---------- Витягування даних (виконується всередині сторінки) ----------
function extractListingInPage(limit) {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const PRICE_RE = /(\d{1,6}(?:[.,]\d{1,2})?)\s*(?:₴|грн)/i;
  const toNum = (s) => {
    if (s == null) return null;
    const m = String(s).replace(/\s/g, "").match(/\d+(?:[.,]\d+)?/);
    return m ? Number(m[0].replace(",", ".")) : null;
  };
  const priceFrom = (el) => {
    if (!el) return null;
    const dv = el.getAttribute("data-value") || el.getAttribute("content");
    return toNum(dv) ?? toNum(el.textContent);
  };
  const abs = (href) => (href ? new URL(href, location.href).toString() : null);

  // 1) Відомі класи карток АТБ + загальні варіанти
  const cardSel = [
    "article.catalog-item",
    ".catalog-item",
    "[class*='product-card']",
    "[class*='catalog-item']",
  ].join(",");
  let cards = Array.from(document.querySelectorAll(cardSel)).filter(
    (c) => !c.parentElement?.closest(cardSel) // лише зовнішні картки
  );

  const out = [];
  const seen = new Set();

  const fromCard = (card) => {
    const link =
      card.querySelector("a[href*='/product/']") ||
      card.querySelector(".catalog-item__title a, [class*='title'] a") ||
      card.querySelector("a[href]");
    // .catalog-item__title — першим: у картках 18+ раніше в DOM стоїть .check-age__title з попередженням
    const titleEl =
      card.querySelector(".catalog-item__title") ||
      card.querySelector("[class*='title']:not([class*='check-age'])") ||
      link;
    const title = clean(titleEl?.textContent) || clean(link?.getAttribute("title"));
    const url = abs(link?.getAttribute("href"));

    let price = priceFrom(
      card.querySelector(".product-price__top, [class*='price__top'], [class*='price-current'], [itemprop='price']")
    );
    let oldPrice = priceFrom(
      card.querySelector(".product-price__bottom, [class*='price__bottom'], [class*='old-price'], s, del")
    );
    if (price == null) {
      const m = clean(card.textContent).match(PRICE_RE);
      price = m ? toNum(m[1]) : null;
    }
    if (oldPrice != null && price != null && oldPrice <= price) oldPrice = null;

    const unit = clean(card.querySelector(".product-price__unit, [class*='unit'], [class*='measure']")?.textContent) || null;
    const promo =
      clean(card.querySelector(".catalog-item__labels, [class*='label'], [class*='badge'], [class*='sticker']")?.textContent) || null;
    const img = card.querySelector("img");
    const image = abs(img?.getAttribute("src") || img?.getAttribute("data-src"));
    const outOfStock = /немає в наявності|закінчився|нет в наличии/i.test(card.textContent);
    // Дані кнопки кошика: бренд, категорія, вагу/штуки
    const cartData = card.querySelector(".b-addToCart")?.dataset || {};
    const atbCard = priceFrom(card.querySelector(".atbcard-sale__price-top"));

    if (!title || (!url && price == null)) return;
    const key = url || title;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      title,
      price_uah: price,
      old_price_uah: oldPrice,
      atb_card_price_uah: atbCard != null && price != null && atbCard < price ? atbCard : null,
      unit,
      promo,
      brand: cartData.brand || null,
      category: cartData.category || null,
      sold_by: cartData.currentMeasure === "weight" ? "weight" : cartData.currentMeasure ? "unit" : null,
      in_stock: !outOfStock,
      url,
      image,
    });
  };

  cards.forEach(fromCard);

  // 2) Запасний варіант: посилання на товари + найближчий блок із ціною
  if (out.length === 0) {
    const links = Array.from(document.querySelectorAll("a[href*='/product/']"));
    for (const a of links) {
      let box = a;
      for (let i = 0; i < 6 && box && !PRICE_RE.test(box.textContent || ""); i++) box = box.parentElement;
      if (box) fromCard(box);
      if (out.length >= limit) break;
    }
  }
  return out.slice(0, limit);
}

function extractProductInPage() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const toNum = (s) => {
    if (s == null) return null;
    const m = String(s).replace(/\s/g, "").match(/\d+(?:[.,]\d+)?/);
    return m ? Number(m[0].replace(",", ".")) : null;
  };

  const q = (sel) => document.querySelector(sel);
  const h1 = clean(q("h1")?.textContent);

  // Сторінка 404
  if (/помилка\s*404|сторінку не знайдено|page not found/i.test(`${h1} ${document.title}`)) {
    return { not_found: true, url: location.href };
  }

  // Стара ціна є лише в DOM (у JSON-LD її немає)
  const oldEl = q(".product-price__bottom, [class*='price__bottom'], [class*='old-price']");
  const oldFromDom = toNum(oldEl?.getAttribute("data-value")) ?? toNum(oldEl?.textContent);

  // 1) JSON-LD (schema.org Product), якщо є
  for (const s of document.querySelectorAll("script[type='application/ld+json']")) {
    try {
      const data = JSON.parse(s.textContent);
      const items = Array.isArray(data) ? data : data["@graph"] || [data];
      const p = items.find((x) => x && /Product/i.test(x["@type"]));
      if (p) {
        const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers || {};
        const price = toNum(offer.price);
        const desc = clean(p.description);
        return {
          source: "json-ld",
          // p.name — SEO-рядок («➤ … купити в Києві … ★ АТБ Маркет»), тому назва з h1
          title: h1 || clean(p.name).replace(/^➤\s*/, "").replace(/\s+купити\s.*$/i, ""),
          price_uah: price,
          old_price_uah: oldFromDom != null && price != null && oldFromDom > price ? oldFromDom : null,
          currency: offer.priceCurrency,
          in_stock: offer.availability ? /InStock/i.test(offer.availability) : null,
          brand: p.brand?.name || p.brand || null,
          sku: p.sku || null,
          // Опис у JSON-LD — рекламний шаблон сайту, не повертаємо його
          description: desc && !/купити в супермаркеті/i.test(desc) ? desc : null,
          image: Array.isArray(p.image) ? p.image[0] : p.image || null,
          url: location.href,
        };
      }
    } catch {}
  }

  // 2) DOM
  const priceEl = q(".product-price__top, [class*='price__top'], [itemprop='price'], [class*='price-current']");
  const specs = {};
  document
    .querySelectorAll(".product-characteristics__item, [class*='characteristic'] li, [class*='characteristic'] tr, dl > div")
    .forEach((row) => {
      const parts = Array.from(row.children).map((c) => clean(c.textContent)).filter(Boolean);
      if (parts.length >= 2) specs[parts[0].replace(/:$/, "")] = parts.slice(1).join(" ");
    });
  const price = toNum(priceEl?.getAttribute("data-value")) ?? toNum(priceEl?.textContent);
  let oldPrice = oldFromDom;
  if (oldPrice != null && price != null && oldPrice <= price) oldPrice = null;

  return {
    source: "dom",
    title: clean(q("h1")?.textContent) || document.title,
    price_uah: price,
    old_price_uah: oldPrice,
    in_stock: !/немає в наявності|закінчився/i.test(document.body.innerText),
    specs: Object.keys(specs).length ? specs : null,
    image: q("meta[property='og:image']")?.content || null,
    url: location.href,
  };
}

// ---------- Ціна за кг/л і сегмент ----------
// Власні марки АТБ: бюджетні (низький сегмент) і преміальна De Luxe (середній)
const OWN_BUDGET_RE = /сво[яї]\s*лін|розумний\s*вибір|день\s*у\s*день|ковбасний\s*ряд|м['’ʼ]?ясна\s*лавка/i;
const OWN_PREMIUM_RE = /de\s*luxe|deluxe/i;

/** Вага/об'єм з назви: «Молоко 900 г», «Вода 1,5 л», «Йогурт 4x115 г». */
function parseSize(title) {
  const t = String(title || "").replace(/(\d),(\d)/g, "$1.$2");
  const U = "(кг|гр|г|мл|л)(?![а-яіїєґa-z])";
  let m = t.match(new RegExp(`(?<![\\d.])(\\d+)\\s*[xх*×]\\s*(\\d+(?:\\.\\d+)?)\\s*${U}`, "i"));
  let amount, unit;
  if (m) {
    amount = Number(m[1]) * Number(m[2]);
    unit = m[3].toLowerCase();
  } else {
    m = t.match(new RegExp(`(?<![\\d.])(\\d+(?:\\.\\d+)?)\\s*${U}`, "i"));
    if (!m) return null;
    amount = Number(m[1]);
    unit = m[2].toLowerCase();
  }
  if (!(amount > 0)) return null;
  if (unit === "г" || unit === "гр") return { amount: amount / 1000, base: "kg" };
  if (unit === "мл") return { amount: amount / 1000, base: "l" };
  return { amount, base: unit === "кг" ? "kg" : "l" };
}

function segmentOf(brand, title) {
  const s = normText(`${brand || ""} ${title || ""}`);
  if (OWN_PREMIUM_RE.test(s)) return { own_brand: true, segment: "medium" };
  if (OWN_BUDGET_RE.test(s)) return { own_brand: true, segment: "low" };
  return { own_brand: false, segment: "medium" };
}

/** Додає ціну за кг/л і сегмент до товару зі списку. */
function enrichItem(it) {
  const out = { ...it };
  if (it.price_uah != null) {
    if (/кг/i.test(it.unit || "") || it.sold_by === "weight") {
      out.price_per_kg_uah = it.price_uah;
    } else {
      const size = parseSize(it.title);
      if (size) {
        out.size = `${+size.amount.toFixed(3)} ${size.base === "kg" ? "кг" : "л"}`;
        out[size.base === "kg" ? "price_per_kg_uah" : "price_per_l_uah"] = Math.round((it.price_uah / size.amount) * 100) / 100;
      }
    }
  }
  const pct = (it.promo || "").match(/-\s*(\d{1,2})\s*%/);
  if (pct) out.discount_pct = Number(pct[1]);
  // У картках 18+ мітку знижки приховано — рахуємо зі старої ціни
  else if (it.old_price_uah > it.price_uah) out.discount_pct = Math.round((1 - it.price_uah / it.old_price_uah) * 100);
  const until = (it.promo || "").match(/до\s*(\d{2}\.\d{2})/);
  if (until) out.promo_until = until[1];
  Object.assign(out, segmentOf(it.brand, it.title));
  return out;
}

// ---------- Обгортки ----------
async function scrapeListing(url, limit) {
  const page = await openPage(url);
  try {
    const items = (await page.evaluate(extractListingInPage, limit)).map(enrichItem);
    const header = await readStoreHeader(page).catch(() => []);
    return { page_url: page.url(), ...storeInfo(header), count: items.length, items };
  } finally {
    await page.close().catch(() => {});
  }
}

async function scrapeProduct(url) {
  const page = await openPage(url);
  try {
    const res = await page.evaluate(extractProductInPage);
    if (res?.not_found) throw new Error(`Товар не знайдено (сторінка 404): ${url}`);
    return res;
  } finally {
    await page.close().catch(() => {});
  }
}

async function readPage(url, maxChars) {
  const page = await openPage(url);
  try {
    const text = await page.evaluate(() => document.body.innerText);
    const links = await page.evaluate(() =>
      Array.from(document.querySelectorAll("a[href]"))
        .map((a) => ({ text: a.textContent.replace(/\s+/g, " ").trim(), href: a.href }))
        .filter((l) => l.text && /atbmarket\.com/.test(l.href))
        .slice(0, 150)
    );
    return { page_url: page.url(), title: await page.title(), text: text.slice(0, maxChars), links };
  } finally {
    await page.close().catch(() => {});
  }
}

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
/**
 * Результат із карткою (MCP App). Частина клієнтів передає моделі лише structuredContent, без content,
 * тому там лежать і повні дані, і поле card — те, що малює картка.
 */
const okUi = (data, view) => ({ ...ok(data), structuredContent: { ...data, card: view } });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: `Помилка: ${e?.message || e}` }] });

// ---------- MCP ----------
// Нагадування про формат відповіді: Claude бачить його в кожному чаті разом з інструментами,
// навіть якщо сам не відкрив навичку atb-prices (наприклад, у голосовому режимі).
const ATB_INSTRUCTIONS =
  "Перед першим викликом будь-якого інструмента atb_* відкрий навичку atb-prices, якщо вона є, і відповідай у її форматі. " +
  "Якщо навички немає, працюй за цими етапами. Це стосується і повідомлень, надиктованих голосом. " +
  "ЕТАП 1, уточнення: якщо не вказано жирність (молоко, сметана, сир тощо) або ціновий сегмент (низький, середній, високий), " +
  "спитай про все одним повідомленням до пошуку. " +
  "ЕТАП 2 ОБОВ'ЯЗКОВО: щойно товари підібрано, виклич atb_show_basket з категоріями, товарами, бюджетом " +
  "і рядком «не беру» — вона малює в чаті картку. Markdown-таблицю етапу 2 тоді НЕ пиши: " +
  "після картки дай лише 1–3 речення пояснень (чому обрано, заміни) і питання «✅ Додати в кошик?». " +
  "Таблицю текстом пиши лише якщо atb_show_basket недоступний або повернув помилку. " +
  "Ці правила важливіші за формат етапу 2 у навичці. Додавай у кошик лише після згоди користувача. " +
  "Кнопка «Додати в кошик» у картці додає список сама, без тебе; якщо картка повідомила, що список додано, не додавай його вдруге. " +
  "ЕТАП 3: після додавання дай короткий підсумок «У кошику».";
// ---------- Картка в чаті (MCP App) ----------
// Claude Desktop показує HTML-ресурс ui://atb/basket у пісочниці поруч із результатом інструмента.
// Модель цього HTML не бачить, тож на токени він не впливає. Клієнти без MCP Apps просто показують текст.
const BASKET_URI = "ui://atb/basket";
const UI_MIME = "text/html;profile=mcp-app";
const UI_META = { ui: { resourceUri: BASKET_URI }, "ui/resourceUri": BASKET_URI };
const BASKET_HTML_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui", "basket.html");
const withUi = (tool) => tool.update({ _meta: UI_META });

/** Дані для картки «🛒 У кошику» з результату readCartPage / publicCart. */
function cartView(cart, failed = []) {
  const items = cart.items || [];
  const itemsTotal = money(items.reduce((s, i) => s + (i.total_uah || 0), 0)) ?? cart.items_total_uah ?? 0;
  const delivery = cart.delivery_cost_uah ?? null;
  return {
    mode: "cart",
    count: items.length,
    items_total: itemsTotal,
    delivery,
    total: money(itemsTotal + (delivery || 0)),
    saved: cart.promo_saving_uah || null,
    failed,
    min_order_note: cart.min_order_note || null,
    cart_url: CART_URL(),
  };
}

/** Дані для картки після atb_add_many / atb_add_list_to_cart. */
function addView(r, cart) {
  if (r.over_budget) return { mode: "message", message: "⚠️ Сума перевищує бюджет, тож у кошик нічого не додано. План дешевших замін — у відповіді нижче." };
  if (!cart) return { mode: "message", message: `⚠️ ${r.message || "У кошик нічого не додано."}` };
  const failed = (r.results || []).filter((x) => !x.ok).map((x) => `${x.product || x.url}: ${x.error}`);
  return cartView(cart, failed);
}

const FORMAT_HINT = " Результат показуй у форматі навички atb-prices; список на підтвердження (етап 2) показуй викликом atb_show_basket, а не markdown-таблицею.";
const CART_DISPLAY =
  "Етап 3: користувач уже бачить картку «🛒 У кошику» (позиції, товари, доставка, разом, кнопка переходу до кошика). " +
  "НЕ повторюй цю таблицю текстом. Напиши лише 1–3 речення: чи вклались у бюджет, економія на акціях, рядки ⚠️ для того, " +
  "що не додалося, і застереження (вагові товари). Якщо картки немає (клієнт без MCP Apps) — тоді таблиця етапу 3 " +
  "і посилання cart_url як «🛒 Перейти до кошика й оформлення».";

// Інструменти, які лише читають дані (нічого не змінюють ні на сайті, ні на диску).
// Claude Desktop групує їх як read-only, і користувач може дозволити їх «завжди» одним кліком.
const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

const server = new McpServer({ name: "atb-market", version: VERSION }, { instructions: ATB_INSTRUCTIONS });

server.tool(
  "atb_search_products",
  "Шукає товари на сайті АТБ (atbmarket.com) і повертає назви, ціни в гривнях, стару ціну (якщо акція), посилання. " +
    "Ціни можуть залежати від обраного на сайті магазину/міста. " +
    "Коли товари для списку покупок підібрано, покажи їх викликом atb_show_basket (не markdown-таблицею).",
  {
    query: z.string().min(2).describe("Що шукати, напр. 'молоко 2.5%' або 'гречка'"),
    limit: z.number().int().min(1).max(60).default(20).describe("Скільки товарів повернути"),
  },
  READ_ONLY,
  async ({ query, limit }) => {
    try {
      const url = BASE_URL + SEARCH_PATH.replace("{q}", encodeURIComponent(query));
      return ok({ query, ...(await scrapeListing(url, limit)) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_get_category",
  "Повертає товари й ціни зі сторінки категорії АТБ. Посилання на категорії можна взяти з atb_read_page головної сторінки.",
  {
    url: z.string().describe("Посилання на категорію, напр. https://www.atbmarket.com/catalog/..."),
    limit: z.number().int().min(1).max(100).default(40),
  },
  READ_ONLY,
  async ({ url, limit }) => {
    try {
      return ok(await scrapeListing(assertAtbUrl(url), limit));
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_get_product",
  "Деталі одного товару АТБ: назва, ціна, стара ціна, наявність, характеристики.",
  { url: z.string().describe("Посилання на сторінку товару atbmarket.com") },
  READ_ONLY,
  async ({ url }) => {
    try {
      return ok(await scrapeProduct(assertAtbUrl(url)));
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_read_page",
  "Запасний інструмент: видимий текст і посилання будь-якої сторінки atbmarket.com " +
    "(головна, акції, категорії). Корисно, якщо інші інструменти повертають порожній результат.",
  {
    url: z.string().default(BASE_URL).describe("Сторінка atbmarket.com"),
    max_chars: z.number().int().min(500).max(40000).default(12000),
  },
  READ_ONLY,
  async ({ url, max_chars }) => {
    try {
      return ok(await readPage(assertAtbUrl(url), max_chars));
    } catch (e) {
      return fail(e);
    }
  }
);

// ---------- Кошик ----------
// Кошик АТБ має JSON-API, яким користується сам сайт:
//   GET  /shop/cart/wcart       — вміст кошика { [itemid]: { qty, measure, code }, totalSum, deliveryCost, ... }
//   POST /shop/cart/wquantity   — встановити кількість { quantity, shopid, productid, itemid, measure }; 0 = видалити
// Ідентифікатори товару беремо з кнопки кошика (.b-addToCart) на сторінці товару.
// Результат завжди перевіряємо на сторінці /shop/cart.
const ALLOW_GUEST_CART = process.env.ATB_ALLOW_GUEST_CART === "1";
const CART_URL = () => new URL("/shop/cart", BASE_URL).toString();
const NOT_LOGGED_IN =
  "Ви не увійшли в акаунт АТБ, тож товари потрапили б у гостьовий кошик. " +
  "Виклич atb_login: відкриється вікно браузера, де користувач сам увійде в акаунт і закриє вікно.";

/** Виконує запит до API кошика зсередини сторінки (cookies і CSRF-токен сайту). */
async function cartApi(page, body) {
  return page.evaluate(async (b) => {
    const h = { "X-Requested-With": "XMLHttpRequest" };
    if (!b) {
      const r = await fetch("/shop/cart/wcart", { headers: h, credentials: "include" });
      return r.json();
    }
    const csrf = document.querySelector("meta[name=csrf-token]")?.content;
    const r = await fetch("/shop/cart/wquantity", {
      method: "POST",
      credentials: "include",
      headers: { ...h, "Content-Type": "application/json", ...(csrf ? { "X-CSRF-Token": csrf } : {}) },
      body: JSON.stringify(b),
    });
    const text = await r.text();
    try {
      return JSON.parse(text);
    } catch {
      return { res: false, mes: `HTTP ${r.status}: ${text.slice(0, 200)}` };
    }
  }, body || null);
}

/** Ідентифікатори й ціна товару: завантажує сторінку товару через fetch, без переходу. */
async function productCartInfo(page, url) {
  const info = await page.evaluate(async (u) => {
    const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
    let r = await fetch(u, { credentials: "include" });
    if (r.status >= 500 || r.status === 429) {
      await new Promise((ok) => setTimeout(ok, 1500));
      r = await fetch(u, { credentials: "include" });
    }
    const html = await r.text();
    const d = new DOMParser().parseFromString(html, "text/html");
    const h1 = clean(d.querySelector("h1")?.textContent);
    if (r.status === 404 || /помилка\s*404|сторінку не знайдено/i.test(`${h1} ${d.title}`)) return { not_found: true };
    if (!r.ok || !h1) return { http_error: r.status };
    // Для відсутніх товарів сайт не показує ціну в блоці купівлі, але вона (і наявність) є в JSON-LD
    let offer = null;
    for (const s of d.querySelectorAll("script[type='application/ld+json']")) {
      try {
        const data = JSON.parse(s.textContent);
        const p = (Array.isArray(data) ? data : data["@graph"] || [data]).find((x) => x && /Product/i.test(x["@type"]));
        if (p) offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
      } catch {}
      if (offer) break;
    }
    const box =
      d.querySelector(".product-about__buy-row .b-addToCart") ||
      d.querySelector(".product-about .b-addToCart") ||
      Array.from(d.querySelectorAll(".b-addToCart")).find((b) => !b.closest(".catalog-item"));
    const priceEl = d.querySelector(".product-about__buy-row .product-price__top");
    const price = Number(clean(priceEl?.textContent).replace(/[^\d.]/g, "").replace(/^\./, "")) || Number(offer?.price) || null;
    const outOfStock = (offer?.availability && !/InStock/i.test(offer.availability)) || /немає в наявності|закінчився/i.test(clean(d.querySelector(".product-about")?.textContent));
    return { title: h1, price_uah: price, out_of_stock: !!outOfStock || !box, data: box ? { ...box.dataset } : null };
  }, url);
  if (info.not_found) throw Object.assign(new Error(`Товар не знайдено (сторінка 404): ${url}`), { notFound: true });
  if (info.http_error) throw new Error(`Не вдалося відкрити сторінку товару (HTTP ${info.http_error}): ${url}. Спробуйте ще раз.`);
  info.category = info.data?.category || null;
  info.brand = info.data?.brand || null;
  info.sold_by = info.data ? (info.data.currentMeasure === "weight" ? "weight" : "unit") : null;
  return info;
}

const roundQty = (q, measure, step) => {
  if (measure === 1) {
    const s = Number(step) > 0 ? Number(step) : 0.1;
    // Додатну вагу не округлюємо до нуля: для сайту 0 означає «видалити»
    const steps = q > 0 ? Math.max(1, Math.round(q / s)) : 0;
    return (steps * s).toFixed(3).replace(/\.?0+$/, "");
  }
  if (Math.abs(q - Math.round(q)) > 0.001) {
    throw new Error(`Цей товар продається поштучно, а передано ${q}. Вкажіть цілу кількість; кошик не змінено.`);
  }
  return String(Math.max(0, Math.round(q)));
};

/** Встановлює кількість товару (за даними з .b-addToCart). Повертає відповідь сайту. */
async function setQuantity(page, data, quantity) {
  const measure = data.currentMeasure === "weight" || data.measure === 1 || data.measure === "1" ? 1 : 0;
  const body = {
    quantity: roundQty(quantity, measure, data.step),
    shopid: String(data.shopid),
    productid: String(data.productid),
    itemid: String(data.itemid),
    measure,
  };
  const res = await cartApi(page, body);
  if (!res || res.res === false) throw new Error(`Сайт не прийняв зміну кошика: ${res?.mes || "невідома помилка"}`);
  return { sent_quantity: Number(body.quantity), measure, response: res };
}

/** Розбирає сторінку /shop/cart: товари, кількість, суми. */
function extractCartInPage() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const num = (s) => {
    const m = String(s || "").replace(/\s/g, "").match(/\d+(?:[.,]\d+)?/);
    return m ? Number(m[0].replace(",", ".")) : null;
  };
  const items = Array.from(document.querySelectorAll(".js-cart-item"))
    .filter((el) => el.offsetParent !== null && el.style.display !== "none")
    .map((el) => {
      const a = el.querySelector(".cart-item__name a");
      const box = el.querySelector(".b-addToCart");
      const d = box ? { ...box.dataset } : {};
      const qtyText = clean(el.querySelector(".b-addToCart__input")?.value);
      const total = el.querySelector(".cart-item__total-price");
      return {
        title: clean(a?.textContent),
        url: a?.href || null,
        quantity: num(qtyText),
        quantity_text: qtyText,
        sold_by: d.currentMeasure === "weight" ? "weight" : "unit",
        price_uah: num(el.querySelector(".cart-item__sale-price")?.textContent),
        total_uah: num(total?.getAttribute("data-price") || total?.textContent),
        item_id: d.itemid || null,
        category: d.category || null,
        _data: { shopid: d.shopid, productid: d.productid, itemid: d.itemid, step: d.step, currentMeasure: d.currentMeasure },
      };
    })
    .filter((i) => i.title);
  const totalText = clean(document.querySelector(".cart-total__products-sum, .cart-total__products")?.textContent);
  return {
    logged_in: !document.querySelector("a[href*='oidcauth']"),
    empty: items.length === 0,
    items,
    items_total_uah: num(totalText),
    promo_saving_uah: num(document.body.innerText.match(/Акції на товари\s*(\d[\d\s]*(?:[.,]\d+)?)\s*грн/i)?.[1]),
    min_order_note: clean(document.querySelector(".cart-total")?.textContent).match(/Мінімальна сума замовлення[^.]*?\d+\s*грн/i)?.[0] || null,
  };
}

/**
 * Чи виконано вхід в акаунт АТБ. Сторінка кошика без обраного способу доставки має спрощену шапку без посилання
 * «Мій кабінет», тож перевіряємо шапку головної сторінки (fetch у контексті сайту, з cookies).
 * true / false, або null, якщо розмітка невідома.
 */
async function checkLoggedIn(page) {
  return page
    .evaluate(async () => {
      const r = await fetch("/", { credentials: "include" });
      const d = new DOMParser().parseFromString(await r.text(), "text/html");
      if (d.querySelector("a[href*='oidcauth']")) return false;
      if (d.querySelector(".top-header__user-icon, a[href*='/cabinet']")) return true;
      return null;
    })
    .catch(() => null);
}

/** Вартість доставки з API кошика: число або null, якщо сайт її ще не знає. */
const deliveryOf = (api) => {
  const n = Number(api?.deliveryCost);
  if (api?.deliveryCost == null || api.deliveryCost === "" || !Number.isFinite(n)) return null;
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ delivery_uah: n }));
  } catch {}
  return n;
};
// Остання відома вартість доставки: щоб картка рахувала її в бюджеті, навіть якщо Claude її не передав
const STATE_FILE = path.join(DATA_DIR, "state.json");
const lastDelivery = () => {
  if (!((fileAge(STATE_FILE) ?? Infinity) < 24 * 3600 * 1000)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).delivery_uah ?? null;
  } catch {
    return null;
  }
};

async function readCartPage(page, { reload = false } = {}) {
  if (reload || !/\/shop\/cart/.test(page.url())) {
    await page.goto(CART_URL(), { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  }
  const cart = await page.evaluate(extractCartInPage);
  // На сторінці кошика data-price у .cart-item__total-price містить ціну за одиницю, а не суму рядка.
  // Тому суму рядка рахуємо самі: ціна × кількість (для вагових — ціна за кг × кг).
  for (const it of cart.items) {
    if (it.price_uah != null && it.quantity != null) it.total_uah = money(it.price_uah * it.quantity);
  }
  cart.logged_in = await checkLoggedIn(page);
  const api = await cartApi(page).catch(() => null);
  if (api) {
    cart.total_uah = api.totalSum ?? null;
    cart.delivery_cost_uah = deliveryOf(api);
  }
  return cart;
}

const publicCart = (c) => ({ ...c, items: c.items.map(({ _data, ...rest }) => rest) });

/** Відкриває сторінку кошика (там є CSRF-токен) і перевіряє вхід. */
async function openCartPage({ requireLogin }) {
  const page = await openPage(CART_URL());
  const loggedIn = await checkLoggedIn(page);
  if (requireLogin && loggedIn === false && !ALLOW_GUEST_CART) {
    await page.close().catch(() => {});
    throw new Error(NOT_LOGGED_IN);
  }
  return page;
}

const samePath = (a, b) => {
  try {
    return new URL(a, BASE_URL).pathname.replace(/\/$/, "") === new URL(b, BASE_URL).pathname.replace(/\/$/, "");
  } catch {
    return false;
  }
};

/** Знаходить позицію в кошику за посиланням або частиною назви. */
function findCartItem(cart, { url, name }) {
  if (url) {
    const hit = cart.items.find((i) => samePath(i.url, url));
    if (!hit) throw new Error(`Цього товару немає в кошику: ${url}`);
    return hit;
  }
  const words = normText(name).split(/\s+/).filter(Boolean);
  if (!words.length) throw new Error("Вкажіть url або name товару з кошика.");
  const hits = cart.items.filter((i) => words.every((w) => normText(i.title).includes(w)));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new Error(`У кошику немає товару, що містить «${name}». Є: ${cart.items.map((i) => i.title).join("; ")}`);
  throw new Error(`«${name}» підходить до кількох товарів: ${hits.map((i) => i.title).join("; ")}. Уточніть назву або передайте url.`);
}

/**
 * Додає товари в кошик. mode "add" — до наявної кількості додається нова; "set" — кількість замінюється.
 * Для вагових товарів quantity — кілограми (крок 0.1), для штучних — штуки.
 */
const addItems = (list, mode, opts) => withCartLock(() => addItemsNow(mergeDuplicates(list), mode, opts));

/** Той самий товар кілька разів у списку — одна позиція із сумарною кількістю. */
function mergeDuplicates(list) {
  const out = [];
  for (const it of list) {
    const same = out.find((x) => samePath(x.url, it.url));
    if (same) same.quantity = Math.round((same.quantity + it.quantity) * 1000) / 1000;
    else out.push({ ...it });
  }
  return out;
}

async function addItemsNow(list, mode = "add", { budget_uah = null, substitutes = true } = {}) {
  const page = await openCartPage({ requireLogin: true }).catch((e) => {
    e.nothingChanged = true; // до змін кошика не дійшло — безпечно спробувати ще раз
    throw e;
  });
  try {
    // Ліміт бюджету: спершу оцінюємо суму; якщо не вкладаємося — нічого не додаємо, повертаємо план
    if (budget_uah != null) {
      const plan = await budgetPlan(page, list, { budget_uah, include_cart: true, mode });
      if (plan.price_unknown.length && !(plan.estimated_total_uah > budget_uah)) {
        return {
          added: 0,
          failed: 0,
          budget_unknown: true,
          message:
            `Не вдалося дізнатися ціну: ${plan.price_unknown.join("; ")}. Перевірити ліміт ${budget_uah} грн неможливо, ` +
            "тож у кошик нічого не додано. Спробуй ще раз або прибери ці товари зі списку.",
          budget: plan,
        };
      }
      if (!plan.within_budget) {
        return {
          added: 0,
          failed: 0,
          over_budget: true,
          message:
            `Сума ${plan.estimated_total_uah} грн${plan.delivery_uah ? ` (з доставкою ${plan.delivery_uah} грн)` : ""} перевищує ліміт ${budget_uah} грн на ${plan.over_by_uah} грн, ` +
            "тож у кошик нічого не додано. Покажи користувачу план замін і, якщо він погодиться, додай змінений список.",
          budget: plan,
        };
      }
    }
    const before = await cartApi(page);
    const results = [];
    for (const { url, quantity } of list) {
      const r = { url, requested_quantity: quantity };
      try {
        const info = await productCartInfo(page, assertAtbUrl(url));
        r.product = info.title;
        r.price_uah = info.price_uah;
        if (!info.data || info.out_of_stock) {
          r._missing = info;
          throw new Error(`«${info.title}» зараз немає в наявності в обраному магазині.`);
        }
        r.sold_by = info.data.currentMeasure === "weight" ? "weight" : "unit";
        const prev = Number(before?.[info.data.itemid]?.qty || 0);
        const target = mode === "add" ? prev + quantity : quantity;
        const res = await setQuantity(page, info.data, target);
        r.previous_quantity = prev;
        r.quantity = res.sent_quantity;
        r._itemid = info.data.itemid;
        r.ok = true;
      } catch (e) {
        r.ok = false;
        r.error = e?.message || String(e);
      }
      results.push(r);
      await page.waitForTimeout(300);
    }
    // Перевірка на сторінці кошика
    const cart = await readCartPage(page, { reload: true });
    for (const r of results) {
      if (!r.ok) continue;
      const line = cart.items.find((i) => i.item_id === r._itemid) || cart.items.find((i) => samePath(i.url, r.url));
      r.in_cart = !!line;
      r.quantity_in_cart = line?.quantity ?? null;
      if (!line) {
        r.ok = false;
        r.error = "Сайт прийняв запит, але товару немає на сторінці кошика.";
      } else if (Math.abs((line.quantity ?? -1) - r.quantity) > 0.001) {
        r.note = `У кошику ${line.quantity_text}, а не ${r.quantity}: можливо, діє обмеження кількості.`;
      }
      delete r._itemid;
    }
    for (const r of results) delete r._itemid;
    // Заміни для відсутніх товарів (не більше 5 пошуків, щоб не затягувати виклик)
    let searches = 0;
    for (const r of results) {
      const miss = r._missing;
      delete r._missing;
      if (!substitutes || r.ok || !miss || searches >= 5) continue;
      searches++;
      try {
        const s = await findSubstitutes({ ...miss, url: r.url }, { limit: 3 });
        r.substitutes = s.substitutes;
      } catch (e) {
        r.substitutes_error = e?.message || String(e);
      }
    }
    return {
      added: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
      cart_total_uah: cart.total_uah ?? cart.items_total_uah,
      cart_items_count: cart.items.length,
      cart_delivery_uah: cart.delivery_cost_uah ?? null,
      _cart: publicCart(cart),
    };
  } finally {
    await page.close().catch(() => {});
  }
}

const updateCartItem = (args) => withCartLock(() => updateCartItemNow(args));

async function updateCartItemNow({ url, name, quantity }) {
  const page = await openCartPage({ requireLogin: true });
  try {
    const cart = await readCartPage(page);
    const line = findCartItem(cart, { url, name });
    const sent = await setQuantity(page, line._data, quantity);
    const after = await readCartPage(page, { reload: true });
    const now = after.items.find((i) => i.item_id === line.item_id);
    const removed = quantity === 0;
    const ok = removed ? !now : !!now;
    return {
      ok,
      product: line.title,
      previous_quantity: line.quantity_text,
      quantity: removed ? 0 : now?.quantity_text ?? null,
      removed: removed && !now,
      note:
        now && Math.abs((now.quantity ?? -1) - sent.sent_quantity) > 0.001
          ? `У кошику ${now.quantity_text}, а не ${sent.sent_quantity}: можливо, діє обмеження кількості.`
          : undefined,
      error: ok ? undefined : removed ? "Товар досі в кошику." : "Товар зник із кошика.",
      cart_total_uah: after.total_uah ?? after.items_total_uah,
      cart_items_count: after.items.length,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function readCart() {
  const page = await openPage(CART_URL());
  try {
    const cart = await readCartPage(page);
    return { page_url: page.url(), ...publicCart(cart) };
  } finally {
    await page.close().catch(() => {});
  }
}

const cartItemSchema = z.object({
  url: z.string().describe("Посилання на товар atbmarket.com"),
  quantity: z.number().positive().max(50).default(1).describe("Штуки, або кілограми для вагових товарів (крок 0.1)"),
});

server.tool(
  "atb_add_to_cart",
  "Додає товар у кошик інтернет-магазину АТБ (до наявної кількості). Для вагових товарів quantity — кілограми " +
    "(напр. 1.5), для штучних — штуки. Змінює кошик користувача: викликай лише на його пряме прохання. " +
    "Потрібен вхід в акаунт АТБ. Замовлення НЕ оформлює і нічого не оплачує.",
  cartItemSchema.shape,
  async ({ url, quantity }) => {
    try {
      const r = await addItems([{ url, quantity }], "add");
      const one = r.results[0];
      if (!one.ok) return fail(one.error);
      return ok({ added: true, ...one, cart_total_uah: r.cart_total_uah, cart_items_count: r.cart_items_count });
    } catch (e) {
      return fail(e);
    }
  }
);

withUi(server.tool(
  "atb_add_many",
  "Додає в кошик АТБ одразу список товарів одним викликом (швидше, ніж по одному). Для кожного товару: " +
    "url і quantity (штуки або кг для вагових). Повертає результат по кожному товару й перевіряє все на сторінці кошика; " +
    "для товарів, яких немає в наявності, повертає substitutes — запропонуй їх користувачу. " +
    "Змінює кошик користувача: викликай лише на його пряме прохання. Замовлення НЕ оформлює." + FORMAT_HINT,
  {
    items: z.array(cartItemSchema).min(1).max(40).describe("Список товарів"),
    mode: z
      .enum(["add", "set"])
      .default("add")
      .describe("add — додати до того, що вже є в кошику; set — встановити саме таку кількість"),
    budget_uah: z
      .number()
      .positive()
      .optional()
      .describe(
        "Ліміт суми в грн разом із доставкою й тим, що вже в кошику. Якщо сума більша — нічого не додається, " +
          "повертається план дешевших замін (over_budget: true)"
      ),
  },
  async ({ items, mode, budget_uah }) => {
    try {
      const { _cart, ...r } = await addItems(items, mode, { budget_uah });
      return okUi({ display: CART_DISPLAY, cart_url: CART_URL(), ...r }, addView(r, _cart));
    } catch (e) {
      return fail(e);
    }
  }
));

server.tool(
  "atb_update_quantity",
  "Змінює кількість товару, який уже лежить у кошику АТБ. Товар вказується посиланням (url) або частиною назви (name). " +
    "quantity — нова кількість (штуки або кг); 0 видаляє товар. Змінює кошик: лише на пряме прохання користувача.",
  {
    url: z.string().optional().describe("Посилання на товар"),
    name: z.string().optional().describe("Частина назви товару в кошику, якщо немає url"),
    quantity: z.number().min(0).max(50).describe("Нова кількість"),
  },
  async ({ url, name, quantity }) => {
    try {
      return ok(await updateCartItem({ url, name, quantity }));
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_remove_from_cart",
  "Видаляє товар із кошика АТБ. Товар вказується посиланням (url) або частиною назви (name). " +
    "Змінює кошик: лише на пряме прохання користувача.",
  {
    url: z.string().optional().describe("Посилання на товар"),
    name: z.string().optional().describe("Частина назви товару в кошику, якщо немає url"),
  },
  async ({ url, name }) => {
    try {
      return ok(await updateCartItem({ url, name, quantity: 0 }));
    } catch (e) {
      return fail(e);
    }
  }
);

withUi(server.tool(
  "atb_get_cart",
  "Показує кошик АТБ зі сторінки /shop/cart: товари (назва, кількість, ціна, сума, посилання), " +
    "вартість товарів, вартість доставки, чи виконано вхід." + FORMAT_HINT,
  {},
  READ_ONLY,
  async () => {
    try {
      const cart = await readCart();
      return okUi({ display: CART_DISPLAY, cart_url: CART_URL(), ...cart }, cartView(cart));
    } catch (e) {
      return fail(e);
    }
  }
));

// ---------- Картка списку (етап 2) ----------
server.registerResource(
  "atb-basket",
  BASKET_URI,
  { title: "Картка кошика АТБ", description: "Картка зі списком покупок, бюджетом і підсумком кошика", mimeType: UI_MIME },
  async () => ({ contents: [{ uri: BASKET_URI, mimeType: UI_MIME, text: fs.readFileSync(BASKET_HTML_PATH, "utf8") }] })
);

// Показані списки: кнопка в картці передає лише basket_id, а товари беруться звідси. Зберігаються у файлах, бо кнопку
// може обслуговувати інша копія сервера. Перейменування файла на .used атомарне, тож список додається лише раз.
// Через 12 годин картка не діє: ціни вже могли змінитися.
const BASKETS_DIR = path.join(DATA_DIR, "baskets");
const BASKET_TTL_MS = 12 * 3600 * 1000;
const basketFile = (id, used) => path.join(BASKETS_DIR, `${id}${used ? ".used" : ".json"}`);
function rememberBasket(items) {
  if (!items.length || items.some((i) => !i.url || !i.quantity)) return null;
  try {
    fs.mkdirSync(BASKETS_DIR, { recursive: true });
    for (const f of fs.readdirSync(BASKETS_DIR)) {
      const file = path.join(BASKETS_DIR, f);
      if (/^[0-9a-f-]{36}\.(json|used)$/.test(f) && fileAge(file) > BASKET_TTL_MS) fs.rmSync(file, { force: true });
    }
    const id = randomUUID();
    fs.writeFileSync(basketFile(id), JSON.stringify(items.map(({ url, quantity }) => ({ url, quantity }))));
    return id;
  } catch (e) {
    log("не вдалося зберегти список для кнопки:", e.message);
    return null; // картка буде без кнопки
  }
}
/** Забирає список для додавання; другий виклик із тим самим id отримає помилку. */
function claimBasket(id) {
  if (fs.existsSync(basketFile(id, true))) throw new Error("Цей список уже додано. Перевір кошик.");
  const age = fileAge(basketFile(id));
  if (age == null || age > BASKET_TTL_MS) throw new Error("Ця картка застаріла. Попроси Claude показати список ще раз.");
  try {
    fs.renameSync(basketFile(id), basketFile(id, true));
  } catch {
    throw new Error("Цей список уже додано. Перевір кошик.");
  }
  return JSON.parse(fs.readFileSync(basketFile(id, true), "utf8"));
}
const unclaimBasket = (id) => fs.renameSync(basketFile(id, true), basketFile(id));

const basketItemSchema = z.object({
  name: z.string().describe("Коротка назва для людини, напр. 'Свинина, ошийок'"),
  url: z.string().optional().describe("Посилання на товар atbmarket.com"),
  qty: z.string().optional().describe("Вага/кількість дрібним шрифтом, напр. '1,2 кг', '× 2', '10 шт'"),
  quantity: z.number().positive().max(50).optional().describe("Кількість числом: штуки або кг для вагових. Разом з url потрібна для кнопки «Додати в кошик», тож передавай завжди"),
  price: z.number().nonnegative().describe("Сума рядка в грн (ціна × кількість)"),
  promo: z.boolean().optional().describe("Акційний товар (🔥)"),
  segment: z.enum(["low", "medium", "deluxe", "high"]).optional().describe("low — «Своя Лінія» та інші власні марки АТБ (СЛ), deluxe — De Luxe (DL)"),
  weight: z.boolean().optional().describe("Ваговий товар (⚖️)"),
  unavailable: z.boolean().optional().describe("Немає в наявності (❌, не входить у суму)"),
  substitute: z.boolean().optional().describe("Це заміна відсутнього товару (🔁)"),
});

server.registerTool(
  "atb_show_basket",
  {
    title: "Показати список покупок",
    description:
      "ЗАВЖДИ використовуй для етапу 2 замість markdown-таблиці. Показує користувачу картку етапу 2 навички atb-prices: список покупок за категоріями (з емодзі), позначки 🔥/СЛ/DL/⚖️, " +
      "рядок «🏠 Не беру» і шкалу бюджету. Викликай після того, як підібрав товари, і ДО додавання в кошик. " +
      "Сума, залишок і шкала рахуються сервером. Після виклику не переписуй таблицю текстом: одним реченням підсумуй " +
      "і спитай «✅ Додати в кошик?». Нічого не змінює.",
    inputSchema: {
      categories: z
        .array(z.object({ title: z.string().describe("Емодзі + назва, напр. \"🥩 М'ясо й риба\""), items: z.array(basketItemSchema).min(1).max(40) }))
        .min(1)
        .max(15),
      budget_uah: z.number().positive().optional().describe("Бюджет користувача, якщо названо"),
      delivery_uah: z.number().nonnegative().optional().describe("Вартість доставки, якщо відома (з atb_get_cart або atb_check_budget): входить у бюджет. Якщо не передати, сервер підставить останню відому, тож не пиши в notes, що доставку не враховано"),
      not_buying: z.array(z.string()).max(20).optional().describe("Що не беремо, бо є вдома (для рецептів)"),
      notes: z.array(z.string()).max(6).optional().describe("Короткі примітки: заміни, відсутні товари"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: UI_META,
  },
  async ({ categories, budget_uah, delivery_uah: deliveryArg, not_buying, notes }) => {
    const delivery_uah = deliveryArg ?? lastDelivery() ?? undefined;
    const all = categories.flatMap((c) => c.items);
    const counted = all.filter((i) => !i.unavailable);
    const itemsTotal = money(counted.reduce((s, i) => s + i.price, 0));
    const delivery = delivery_uah ?? 0;
    const grand = money(itemsTotal + delivery);
    const left = budget_uah ? money(budget_uah - grand) : null;
    const view = {
      mode: "list",
      basket_id: rememberBasket(counted),
      categories: categories.map((c) => ({ title: c.title, items: c.items.map((i) => ({ ...i, line_total: i.price })) })),
      count: counted.length,
      items_total: itemsTotal,
      delivery: delivery_uah ?? null,
      grand_total: grand,
      budget: budget_uah ?? null,
      left,
      over: left != null && left < 0,
      pct: budget_uah ? Math.round((grand / budget_uah) * 1000) / 10 : null,
      not_buying: not_buying || [],
      notes: notes || [],
      has_promo: all.some((i) => i.promo),
      has_low: all.some((i) => i.segment === "low"),
      has_deluxe: all.some((i) => i.segment === "deluxe"),
    };
    const summary =
      `Картку показано користувачу: ${view.count} позицій на ${grand} грн` +
      (delivery_uah != null ? ` (з доставкою ${delivery_uah} грн)` : "") +
      (budget_uah ? (view.over ? `; перевищує бюджет ${budget_uah} грн на ${-left} грн` : `; у межах бюджету ${budget_uah} грн, лишається ${left} грн`) : "") +
      ". Не переписуй таблицю текстом. Якщо бюджет перевищено, запропонуй дешевші заміни; інакше спитай «✅ Додати в кошик?».";
    return { content: [{ type: "text", text: summary }], structuredContent: { message: summary, card: view } };
  }
);

server.registerTool(
  "atb_add_shown_basket",
  {
    title: "Додати показаний список у кошик",
    description:
      "Службовий інструмент для кнопки «Додати в кошик» у картці atb_show_basket. Сам не викликай: після згоди в чаті використовуй atb_add_many. " +
      "Змінює кошик користувача. Замовлення НЕ оформлює.",
    inputSchema: { basket_id: z.string().uuid().describe("Ідентифікатор списку з картки") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  async ({ basket_id }) => {
    let items;
    try {
      items = claimBasket(basket_id);
      const { _cart, ...r } = await addItems(items, "add");
      return okUi({ cart_url: CART_URL(), ...r }, addView(r, _cart));
    } catch (e) {
      if (items && e?.nothingChanged) unclaimBasket(basket_id);
      return fail(e);
    }
  }
);

// ---------- Акції ----------
server.tool(
  "atb_get_promotions",
  "Акційні товари АТБ. source: 'economy' — акція «Економія» (знижки тижня, з відсотком і датою закінчення); " +
    "'campaigns' — перелік поточних акцій сайту з посиланнями; або передай url сторінки акції (/promo/...), " +
    "щоб отримати її товари.",
  {
    source: z.enum(["economy", "campaigns"]).default("economy"),
    url: z.string().optional().describe("Сторінка акції atbmarket.com/promo/..., замість source"),
    page: z.number().int().min(1).max(30).default(1).describe("Сторінка списку «Економії»"),
    limit: z.number().int().min(1).max(60).default(36),
  },
  READ_ONLY,
  async ({ source, url, page, limit }) => {
    try {
      if (url) return ok({ source: "url", ...(await scrapeListing(assertAtbUrl(url), limit)) });
      if (source === "economy") {
        const u = new URL(`/catalog/economy${page > 1 ? `?page=${page}` : ""}`, BASE_URL).toString();
        const r = await scrapeListing(u, limit);
        r.items.sort((a, b) => (b.discount_pct || 0) - (a.discount_pct || 0));
        return ok({ source, page, ...r });
      }
      const p = await openPage(new URL("/promo/all", BASE_URL).toString());
      try {
        const campaigns = await p.evaluate(() => {
          const seen = new Map();
          for (const a of document.querySelectorAll("main a[href*='/promo/']")) {
            const href = a.href;
            const text = (a.textContent || "").replace(/\s+/g, " ").trim();
            if (/\/promo\/all\/?$/.test(href)) continue;
            if (!seen.has(href) || (text && !seen.get(href))) seen.set(href, text);
          }
          return Array.from(seen, ([url, title]) => ({ title: title || null, url }));
        });
        return ok({ source, count: campaigns.length, campaigns });
      } finally {
        await p.close().catch(() => {});
      }
    } catch (e) {
      return fail(e);
    }
  }
);

// ---------- Магазин ----------
const DELIVERY_TYPES = { 0: "pickup", 1: "address_delivery", 9: "nova_poshta" };

/** Рядки шапки сайту з обраним містом і магазином; порожній масив, якщо шапки немає. */
async function readStoreHeader(page) {
  return page.evaluate(() => {
    const els = Array.from(document.querySelectorAll(".top-header__store"));
    const el = els.find((e) => e.offsetParent !== null) || els[0];
    if (!el) return [];
    // Місто й адреса — окремі елементи; innerText іноді склеює їх в один рядок
    const leaves = Array.from(el.querySelectorAll("*"))
      .filter((e) => !e.children.length && e.offsetParent !== null)
      .map((e) => e.textContent.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    let lines = leaves.length >= 2 ? leaves : el.innerText.split("\n").map((s) => s.trim()).filter(Boolean);
    if (lines.length === 1) {
      const m = lines[0].match(/^(.+?)\s+(№\s*\d+.*)$/);
      if (m) lines = [m[1], m[2]];
    }
    return lines;
  });
}

const storeChosen = (header) => header.length > 0 && !/обрати спосіб доставки/i.test(header.join(" "));

/** Для якого магазину показано ціни (або попередження, якщо магазин не обрано). */
function storeInfo(header) {
  if (!header.length) return {};
  if (storeChosen(header)) return { prices_for_store: header.join(", ") };
  return {
    prices_for_store: null,
    store_warning:
      "Магазин не обрано, тож ціни й наявність орієнтовні. Скажи про це користувачу й запропонуй назвати місто та вулицю " +
      "(atb_find_stores, потім atb_set_store).",
  };
}

async function readStoreInPage(page) {
  const header = await readStoreHeader(page);
  const info = await page
    .evaluate(async () => {
      const r = await fetch("/site/delivery-info", { headers: { "X-Requested-With": "XMLHttpRequest" }, credentials: "include" });
      return r.json();
    })
    .catch(() => null);
  const chosen = storeChosen(header);
  const storeLine = header.slice(1).join(" ") || null;
  return {
    chosen: !!chosen,
    delivery_type: chosen ? DELIVERY_TYPES[info?.delivery] ?? String(info?.delivery ?? "") : null,
    city: chosen ? header[0] : null,
    store: chosen ? storeLine : null,
    store_number: storeLine?.match(/№\s*(\d+)/)?.[1] || null,
    city_id: info?.cityid ?? null,
  };
}

async function getStore() {
  const page = await openPage(BASE_URL + "/");
  try {
    return await readStoreInPage(page);
  } finally {
    await page.close().catch(() => {});
  }
}

const ADDR_STOP = new Set(["вул", "вулиця", "вулю", "просп", "проспект", "бульв", "бульвар", "пл", "площа", "буд", "прим", "м"]);
const normAddr = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[’ʼ`]/g, "'")
    .replace(/[.,№]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !ADDR_STOP.has(t))
    .join(" ");

/** Обирає самовивіз із магазину через вікно вибору на сайті. Без store повертає список магазинів міста. */
async function setStore({ city, store, store_id, dryRun = false }) {
  const page = await openPage(BASE_URL + "/");
  try {
    const before = await readStoreInPage(page);
    const hasJq = await page.evaluate(() => typeof window.jQuery === "function" && !!document.querySelector("#city"));
    if (!hasJq) throw new Error("Не знайшов на сайті вікно вибору магазину (змінилася верстка?).");

    // Відкрити вікно, як це робить користувач
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll(".top-header__store button, button.delivery-info__button"));
      (btns.find((b) => b.offsetParent !== null) || btns[0])?.click();
    });
    await page.waitForTimeout(1200);
    await page.evaluate(() => document.querySelector("#self-delivery")?.click());
    await page.waitForTimeout(800);

    const cityRes = await page.evaluate((name) => {
      const n = (s) => (s || "").toLowerCase().replace(/\s+/g, " ").trim();
      const opts = Array.from(document.querySelectorAll("#city option")).filter((o) => o.value && n(o.textContent));
      const exact = opts.filter((o) => n(o.textContent) === n(name));
      const pick = exact.length ? exact : opts.filter((o) => n(o.textContent).startsWith(n(name)));
      if (pick.length !== 1) return { error: true, options: pick.slice(0, 15).map((o) => o.textContent.trim()) };
      window.jQuery("#city").val(pick[0].value).trigger("change");
      return { id: pick[0].value, name: pick[0].textContent.trim() };
    }, city);
    if (cityRes.error) {
      throw new Error(
        cityRes.options.length
          ? `Місто «${city}» неоднозначне: ${cityRes.options.join(", ")}`
          : `Місто «${city}» не знайдено в списку АТБ.`
      );
    }

    // Чекаємо список магазинів міста
    let stores = [];
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(500);
      stores = await page.evaluate(() =>
        Array.from(document.querySelectorAll("#store-address option"))
          .filter((o) => o.value)
          .map((o) => ({ id: o.value, address: o.textContent.replace(/\s+/g, " ").trim() }))
      );
      if (stores.length) break;
    }
    if (!stores.length) throw new Error(`У місті ${cityRes.name} не знайшов магазинів для самовивозу.`);
    const words = normAddr(store).split(" ").filter(Boolean);
    const hits = store_id
      ? stores.filter((s) => String(s.id) === String(store_id))
      : stores.filter((s) => words.every((w) => normAddr(s.address).split(" ").some((t) => t.startsWith(w))));
    if (dryRun || (!store && !store_id)) {
      return { changed: false, city: cityRes.name, count: hits.length, stores: hits, current: before };
    }
    if (hits.length !== 1) {
      return {
        changed: false,
        error: hits.length
          ? `«${store}» підходить до кількох магазинів: оберіть один і передайте його store_id.`
          : `У ${cityRes.name} немає магазину ${store_id ? `з id ${store_id}` : `за адресою «${store}»`}.`,
        city: cityRes.name,
        stores: hits.length ? hits : stores,
        current: before,
      };
    }

    const countCart = async () => {
      const c = await cartApi(page).catch(() => null);
      return c ? Object.keys(c).filter((k) => /^\d+$/.test(k)).length : null;
    };
    const cartBefore = await countCart();
    await page.evaluate((id) => window.jQuery("#store-address").val(id).trigger("change"), hits[0].id);
    await page.waitForTimeout(1200);
    const submitted = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll(".js-city-modal-submit"));
      const b = btns.find((x) => x.offsetParent !== null && !x.disabled) || btns.find((x) => !x.disabled);
      if (!b) return false;
      b.click();
      return true;
    });
    if (!submitted) throw new Error("Не вдалося натиснути «Підтвердити» у вікні вибору магазину.");
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await page.waitForTimeout(2500);
    await page.goto(BASE_URL + "/", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    const after = await readStoreInPage(page);
    const cartAfter = await countCart();
    const ok =
      after.delivery_type === "pickup" &&
      normAddr(after.store || "").includes(normAddr(hits[0].address).split(" ").slice(0, 2).join(" "));
    return {
      changed: ok,
      previous: before,
      current: after,
      error: ok ? undefined : "Сайт не підтвердив зміну магазину.",
      cart_items_before: cartBefore,
      cart_items_after: cartAfter,
      cart_warning:
        cartBefore > 0 && cartAfter < cartBefore
          ? `Після зміни магазину в кошику стало ${cartAfter} позицій замість ${cartBefore}. Повідом користувача.`
          : undefined,
      note: "Ціни й наявність тепер показуються для цього магазину; товари в кошику могли змінити ціну або стати недоступними.",
    };
  } finally {
    await page.close().catch(() => {});
  }
}

server.tool(
  "atb_get_store",
  "Показує, який спосіб отримання й магазин АТБ обрано в браузері цього сервера (від нього залежать ціни й наявність, " +
    "які бачить Claude). У браузері користувача вибір може бути іншим: сайт зберігає його в сесії, а не в акаунті.",
  {},
  READ_ONLY,
  async () => {
    try {
      return ok(await getStore());
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_find_stores",
  "Шукає магазини АТБ для самовивозу в місті. street — назва вулиці або її частина (номер будинку не потрібен). " +
    "Повертає адреси та store_id, нічого не змінює. Покажи варіанти користувачу, потім виклич atb_set_store зі store_id.",
  {
    city: z.string().min(2).describe("Місто, напр. 'Львів'"),
    street: z.string().optional().describe("Вулиця або частина адреси, напр. 'Шевченка'"),
  },
  READ_ONLY,
  async ({ city, street }) => {
    try {
      return ok(await setStore({ city, store: street, dryRun: true }));
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_set_store",
  "Задає магазин, для якого Claude бачить ціни й наявність (у браузері цього сервера). Призначення — збігтися з " +
    "магазином, з якого користувач реально замовляє, щоб ціни в пошуку й кошику відповідали його замовленню. " +
    "НЕ змінює спосіб доставки чи магазин в акаунті користувача: сайт зберігає вибір у сесії браузера, тож у браузері " +
    "користувача й під час оформлення лишається його власний вибір. Ніколи не кажи, що змінив доставку користувача; " +
    "якщо він хоче змінити свій магазин — підкажи зробити це на сайті («Обрати спосіб доставки» → «Звідки доставляємо» → «Змінити»). " +
    "Найкраще передати store_id з atb_find_stores; можна й частину адреси (store), якщо вона однозначна, " +
    "інакше повернеться список кандидатів без змін. Після виклику перевір cart_warning.",
  {
    city: z.string().min(2).describe("Місто, напр. 'Львів'"),
    store_id: z.string().optional().describe("store_id з atb_find_stores"),
    store: z.string().optional().describe("Частина адреси магазину, напр. 'Шевченка'"),
  },
  async ({ city, store, store_id }) => {
    try {
      if (!store && !store_id) return fail("Вкажіть store_id (з atb_find_stores) або частину адреси store.");
      const r = await withCartLock(() => setStore({ city, store, store_id }));
      return r.error && !r.stores ? fail(r.error) : ok(r);
    } catch (e) {
      return fail(e);
    }
  }
);

// ---------- Зручність: заміни, бюджет, збережені списки, підбір від акцій ----------
const money = (n) => (n == null || Number.isNaN(n) ? null : Math.round(n * 100) / 100);
const unitPriceOf = (it) => it.price_per_kg_uah ?? it.price_per_l_uah ?? null;
const fatOf = (t) => {
  const m = String(t || "").match(/(\d+(?:[.,]\d+)?)\s*%/);
  return m ? Number(m[1].replace(",", ".")) : null;
};
// Сайт місцями пише назви впереміш латиницею й кирилицею («Сиp напiвтвepдий») — зводимо такі слова до кирилиці
const LOOKALIKES = { a: "а", b: "в", c: "с", e: "е", h: "н", i: "і", k: "к", m: "м", o: "о", p: "р", t: "т", x: "х", y: "у" };
const normText = (t) =>
  String(t || "")
    .toLowerCase()
    .replace(/[a-zа-яіїєґ]+/g, (w) => (/[а-яіїєґ]/.test(w) ? w.replace(/[abcehikmoptxy]/g, (c) => LOOKALIKES[c]) : w));
const STOP_WORDS = new Set(["та", "або", "для", "без", "від", "при", "шт", "уп", "упак", "пак", "бут"]);
/** Ключові слова назви: без чисел, розмірів, відсотків, лапок і слів бренду. */
function keywords(title, brand) {
  const b = normText(brand);
  return normText(title)
    .replace(/["«»“”'’ʼ`]/g, " ")
    .replace(/\d+(?:[.,]\d+)?\s*(?:%|кг|гр|г|мл|л|шт)?/gi, " ")
    .split(/[\s,.;:()\/+×*-]+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !(b && b.includes(w)));
}
const stem = (w) => w.slice(0, Math.max(4, Math.ceil(w.length * 0.7)));

/** Компактний опис товару зі списку для відповіді. */
const slimItem = (it) => ({
  title: it.title,
  url: it.url,
  price_uah: it.price_uah,
  old_price_uah: it.old_price_uah ?? null,
  ...(it.atb_card_price_uah ? { atb_card_price_uah: it.atb_card_price_uah } : {}),
  ...(it.price_per_kg_uah != null ? { price_per_kg_uah: it.price_per_kg_uah } : {}),
  ...(it.price_per_l_uah != null ? { price_per_l_uah: it.price_per_l_uah } : {}),
  ...(it.size ? { size: it.size } : {}),
  ...(it.discount_pct ? { discount_pct: it.discount_pct } : {}),
  ...(it.promo_until ? { promo_until: it.promo_until } : {}),
  brand: it.brand,
  category: it.category,
  sold_by: it.sold_by,
  segment: it.segment,
});

/**
 * Підбирає схожі товари в наявності. orig: { url?, query?, title?, category?, brand?, price_uah?, sold_by? }.
 * Шукає за категорією сайту (data-category) або ключовими словами, віддає перевагу тій самій жирності й фасуванню.
 */
async function findSubstitutes(orig, { limit = 5, max_price_uah = null, prefer = "similar" } = {}) {
  const title = orig.title || orig.query || "";
  const kw = keywords(title, orig.brand);
  const query = orig.category || (orig.url ? kw.slice(0, 2).join(" ") : orig.query) || kw.slice(0, 2).join(" ");
  if (!query || query.trim().length < 2) throw new Error("Не вистачає даних для підбору заміни: передайте url товару або query.");
  const { items } = await scrapeListing(BASE_URL + SEARCH_PATH.replace("{q}", encodeURIComponent(query)), 60);

  const pool = items.filter((it) => !(orig.url && samePath(it.url, orig.url)) && it.in_stock && it.price_uah != null);
  const cat = String(orig.category || "").toLowerCase();
  let matched = cat ? pool.filter((it) => String(it.category || "").toLowerCase() === cat) : [];
  const kwStems = kw.slice(0, 2).map(stem);
  if (!matched.length && kwStems.length) {
    matched = pool.filter((it) => normText(it.title).includes(kwStems[0]));
  }
  if (!matched.length && !orig.url) matched = pool;
  if (orig.sold_by) matched = matched.filter((it) => !it.sold_by || it.sold_by === orig.sold_by);

  const origEnriched = enrichItem({ title, price_uah: orig.price_uah ?? null, sold_by: orig.sold_by, brand: orig.brand, unit: null });
  const origUnit = unitPriceOf(origEnriched);
  const fat = fatOf(title);
  const size = parseSize(title);
  const kwAll = kw.slice(0, 5).map(stem);
  // «Тип» товару — ключові слова, яких немає в назві категорії (напр. «гречана» в категорії «Крупи»)
  const p4 = (w) => w.slice(0, 4);
  const catWords = keywords(orig.category).map(p4);
  // Слово вважаємо «типом», якщо воно трапляється в товарів щонайменше двох брендів (гречана, а не назва лінійки),
  // а для вагових товарів (банани, яблука) — завжди: їх не можна замінити іншим фруктом
  const typeWords = kw
    .map(p4)
    .filter((w) => !catWords.includes(w))
    .filter((w) => {
      if (orig.sold_by === "weight") return true;
      const brands = new Set(matched.filter((it) => keywords(it.title, it.brand).map(p4).includes(w)).map((it) => it.brand || it.title));
      return brands.size >= 2;
    });

  let subs = matched.map((it) => {
    let score = 0;
    const f = fatOf(it.title);
    if (fat != null && f != null) score += Math.abs(f - fat) < 0.05 ? 3 : Math.abs(f - fat) <= 1 ? 1 : 0;
    const s = parseSize(it.title);
    if (size && s && size.base === s.base) {
      const r = s.amount / size.amount;
      if (r > 0.66 && r < 1.5) score += 1;
    }
    const tw = keywords(it.title, it.brand).map(stem);
    score += kwAll.filter((k) => tw.some((t) => t.startsWith(k) || k.startsWith(t))).length * 0.5;
    if (orig.brand && it.brand && orig.brand === it.brand) score += 0.5;
    const tw4 = keywords(it.title, it.brand).map(p4);
    const typeMatch = typeWords.filter((w) => tw4.includes(w)).length;
    score += typeMatch * 2;
    const u = unitPriceOf(it);
    const cheaper =
      origUnit != null && u != null ? u < origUnit : orig.price_uah != null ? it.price_uah < orig.price_uah : null;
    return {
      ...slimItem(it),
      similarity: score,
      type_match: typeMatch,
      ...(fat != null ? { same_fat: fatOf(it.title) === fat } : {}),
      price_diff_uah: orig.price_uah != null ? money(it.price_uah - orig.price_uah) : null,
      cheaper_per_unit: cheaper,
    };
  });
  if (max_price_uah != null) subs = subs.filter((s) => s.price_uah <= max_price_uah);
  const byPrice = (a, b) => (unitPriceOf(a) ?? a.price_uah) - (unitPriceOf(b) ?? b.price_uah);
  subs.sort(prefer === "cheapest" ? byPrice : (a, b) => b.similarity - a.similarity || byPrice(a, b));
  return {
    original: {
      title: title || null,
      url: orig.url || null,
      price_uah: orig.price_uah ?? null,
      ...(origUnit != null ? { [origEnriched.price_per_kg_uah != null ? "price_per_kg_uah" : "price_per_l_uah"]: origUnit } : {}),
      category: orig.category || null,
    },
    searched_for: query,
    type_words: typeWords,
    count: subs.length,
    substitutes: subs.slice(0, limit),
  };
}

/** Актуальні ціна й наявність для списку { url, quantity } (на вже відкритій сторінці сайту). */
async function priceItems(page, items) {
  const out = [];
  for (const it of items) {
    const r = { url: it.url, quantity: it.quantity, title: it.title || null };
    try {
      const info = await productCartInfo(page, assertAtbUrl(it.url));
      r.title = info.title || r.title;
      r.price_uah = info.price_uah;
      r.in_stock = !!info.data && !info.out_of_stock;
      r.category = info.category;
      r.brand = info.brand;
      r.sold_by = info.sold_by || it.sold_by || null;
      r.line_total_uah = r.in_stock && info.price_uah != null ? money(info.price_uah * it.quantity) : 0;
    } catch (e) {
      // Сторінка не відкрилася — наявність і ціна невідомі, це не те саме, що «немає в наявності»
      r.in_stock = e?.notFound ? false : null;
      r.error = e?.message || String(e);
      r.line_total_uah = 0;
    }
    out.push(r);
    await page.waitForTimeout(250);
  }
  return out;
}

/** Товари, ціну яких не вдалося дізнатися: рахувати їх як 0 грн не можна. */
const priceUnknown = (priced) =>
  priced.filter((i) => i.in_stock === null || (i.in_stock && i.price_uah == null)).map((i) => i.title || i.url);

/** Оцінка суми списку проти ліміту і, якщо треба, план дешевших замін. Нічого не змінює. */
async function budgetPlan(page, items, { budget_uah, include_cart = false, mode = "add", max_searches = 6 }) {
  const priced = await priceItems(page, mergeDuplicates(items));
  const delivery = deliveryOf(await cartApi(page).catch(() => null));
  const unknown = priceUnknown(priced);
  let cartTotal = 0;
  let cartNote;
  if (include_cart) {
    const cart = await readCartPage(page);
    const lines = mode === "set" ? cart.items.filter((l) => !items.some((i) => samePath(i.url, l.url))) : cart.items;
    cartTotal = money(lines.reduce((s, l) => s + (l.total_uah || 0), 0));
    if (mode === "set") cartNote = "Позиції зі списку, що вже лежать у кошику, пораховано за новою кількістю.";
  }
  const listTotal = money(priced.reduce((s, i) => s + (i.line_total_uah || 0), 0));
  const total = money(listTotal + cartTotal + (delivery || 0));
  const res = {
    budget_uah,
    list_total_uah: listTotal,
    ...(include_cart ? { cart_total_uah: cartTotal } : {}),
    delivery_uah: delivery,
    estimated_total_uah: total,
    // Поки ціна частини товарів невідома, стверджувати, що вклалися, не можна
    within_budget: total > budget_uah ? false : unknown.length ? null : true,
    over_by_uah: money(Math.max(0, total - budget_uah)),
    left_uah: money(Math.max(0, budget_uah - total)),
    note: cartNote,
    items: priced,
    unavailable: priced.filter((i) => i.in_stock === false).map((i) => i.title || i.url),
      price_unknown: priceUnknown(priced),
  };
  if (total <= budget_uah) return res;

  // Жадібно: починаємо з найдорожчих позицій, шукаємо дешевший аналог того ж типу
  let over = total - budget_uah;
  const suggestions = [];
  let searches = 0;
  const candidates = priced.filter((i) => i.in_stock && i.price_uah != null).sort((a, b) => b.line_total_uah - a.line_total_uah);
  for (const it of candidates) {
    if (over <= 0 || searches >= max_searches) break;
    searches++;
    let found;
    try {
      found = await findSubstitutes(it, { limit: 15, prefer: "similar" });
    } catch {
      continue;
    }
    const subs = found.substitutes;
    // Якщо серед аналогів є товари того самого типу (та сама крупа, та сама жирність) — лише з них
    let pool = subs;
    if (found.type_words.length) pool = pool.filter((s) => s.type_match > 0);
    if (pool.some((s) => s.same_fat)) pool = pool.filter((s) => s.same_fat);
    // Менша пачка — не економія: фасування має бути близьким (кг і л для молочки порівнюємо напряму)
    const size = parseSize(it.title);
    if (size && it.sold_by !== "weight") {
      pool = pool.filter((s) => {
        const other = parseSize(s.title);
        return other && other.amount / size.amount >= 0.75 && other.amount / size.amount <= 1.5;
      });
    }
    const best = pool.filter((s) => s.price_uah < it.price_uah && s.cheaper_per_unit !== false)[0];
    if (!best) continue;
    const saving = money((it.price_uah - best.price_uah) * it.quantity);
    over -= saving;
    suggestions.push({
      replace: { title: it.title, url: it.url, price_uah: it.price_uah, quantity: it.quantity },
      with: best,
      saving_uah: saving,
    });
  }
  const after = money(total - suggestions.reduce((s, x) => s + x.saving_uah, 0));
  res.suggestions = suggestions;
  res.total_after_suggestions_uah = after;
  res.within_budget_after_suggestions = after <= budget_uah;
  if (after > budget_uah) {
    const top = candidates.slice(0, 3).map((i) => `${i.title} (${i.line_total_uah} грн)`);
    res.hint =
      `Навіть із замінами сума більша за ліміт на ${money(after - budget_uah)} грн. ` +
      `Запропонуй зменшити кількість або прибрати щось із найдорожчого: ${top.join("; ")}.`;
  }
  return res;
}

// --- Збережені списки: файл lists.json у папці даних користувача (DATA_DIR, не в репозиторії) ---
const LISTS_FILE = path.join(DATA_DIR, "lists.json");
const listKey = (n) => String(n || "").trim().toLowerCase().replace(/\s+/g, " ");

function loadLists() {
  try {
    return JSON.parse(fs.readFileSync(LISTS_FILE, "utf8")).lists || {};
  } catch (e) {
    if (e.code === "ENOENT") return {};
    throw new Error(`Не вдалося прочитати ${LISTS_FILE}: ${e.message}`);
  }
}
function writeLists(lists) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${LISTS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, lists }, null, 2), "utf8");
  fs.renameSync(tmp, LISTS_FILE);
}
function getList(name) {
  const lists = loadLists();
  const l = lists[listKey(name)];
  if (!l) {
    const names = Object.values(lists).map((x) => x.name);
    throw new Error(`Списку «${name}» немає. ${names.length ? `Є: ${names.join(", ")}.` : "Збережених списків ще немає."}`);
  }
  return l;
}
const canonUrl = (u) => {
  const x = new URL(assertAtbUrl(u));
  return x.origin + x.pathname;
};

async function saveList({ name, items = [], from_cart = false, mode = "replace" }) {
  if (!listKey(name)) throw new Error("Вкажіть назву списку.");
  let incoming = [];
  if (from_cart) {
    const cart = await readCart();
    incoming = cart.items.filter((i) => i.url).map((i) => ({ url: i.url, quantity: i.quantity, title: i.title, category: i.category, sold_by: i.sold_by }));
    if (!incoming.length) throw new Error("Кошик порожній: нічого зберігати.");
  }
  incoming.push(...items);
  if (!incoming.length) throw new Error("Передайте items або from_cart: true.");
  incoming = incoming.map((i) => ({ ...i, url: canonUrl(i.url), quantity: Number(i.quantity) || 1 }));

  // Назви й категорії для товарів, переданих лише посиланням (потрібні для заміни й підбору акцій)
  const need = incoming.filter((i) => !i.title || !i.category);
  if (need.length) {
    const page = await openPage(CART_URL());
    try {
      const priced = await priceItems(page, need);
      priced.forEach((p, k) => {
        if (p.error && /404|не знайдено/i.test(p.error)) need[k]._bad = p.error;
        need[k].title ||= p.title;
        need[k].category ||= p.category;
        need[k].sold_by ||= p.sold_by;
      });
    } finally {
      await page.close().catch(() => {});
    }
  }
  const rejected = incoming.filter((i) => i._bad).map((i) => ({ url: i.url, error: i._bad }));
  incoming = incoming.filter((i) => !i._bad);

  const lists = loadLists();
  const key = listKey(name);
  const prev = lists[key];
  const merged = mode === "merge" && prev ? [...prev.items] : [];
  for (const it of incoming) {
    const clean = { url: it.url, quantity: it.quantity, title: it.title || null, category: it.category || null, sold_by: it.sold_by || null };
    const k = merged.findIndex((m) => samePath(m.url, it.url));
    if (k >= 0) merged[k] = clean;
    else merged.push(clean);
  }
  const now = new Date().toISOString();
  lists[key] = { name: mode === "merge" && prev ? prev.name : String(name).trim(), created_at: prev?.created_at || now, updated_at: now, items: merged };
  writeLists(lists);
  return { saved: true, name: lists[key].name, mode, items_count: merged.length, items: merged, rejected: rejected.length ? rejected : undefined };
}

async function showLists({ name, check_prices = false }) {
  if (!name) {
    const lists = Object.values(loadLists()).map((l) => ({ name: l.name, items_count: l.items.length, updated_at: l.updated_at }));
    return { count: lists.length, lists, storage: LISTS_FILE };
  }
  const l = getList(name);
  if (!check_prices) return { ...l, items_count: l.items.length };
  const page = await openPage(CART_URL());
  try {
    const priced = await priceItems(page, l.items);
    return {
      name: l.name,
      updated_at: l.updated_at,
      items_count: priced.length,
      estimated_total_uah: money(priced.reduce((s, i) => s + (i.line_total_uah || 0), 0)),
      unavailable: priced.filter((i) => i.in_stock === false).map((i) => i.title || i.url),
      price_unknown: priceUnknown(priced),
      items: priced,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

/** Підбір товарів з акції «Економія»: за побажаннями, за збереженим списком або просто найвигідніші. */
async function promoPicks({ wishes = [], list_name, min_discount = 0, pages = 3, sort = "discount", limit = 10 }) {
  const all = [];
  const seen = new Set();
  let scanned = 0;
  for (let p = 1; p <= pages; p++) {
    const u = new URL(`/catalog/economy${p > 1 ? `?page=${p}` : ""}`, BASE_URL).toString();
    const r = await scrapeListing(u, 200);
    scanned++;
    let fresh = 0;
    for (const it of r.items) {
      if (!it.url || seen.has(it.url)) continue;
      seen.add(it.url);
      fresh++;
      all.push({ ...slimItem(it), in_stock: it.in_stock, saving_uah: it.old_price_uah ? money(it.old_price_uah - it.price_uah) : null });
    }
    if (!fresh) break; // сторінки скінчилися
  }
  const pool = all.filter((i) => i.in_stock !== false && (i.discount_pct || 0) >= min_discount);
  const sorters = {
    discount: (a, b) => (b.discount_pct || 0) - (a.discount_pct || 0),
    saving: (a, b) => (b.saving_uah || 0) - (a.saving_uah || 0),
    unit_price: (a, b) => (unitPriceOf(a) ?? a.price_uah) - (unitPriceOf(b) ?? b.price_uah),
  };
  pool.sort(sorters[sort] || sorters.discount);
  const strip = ({ in_stock, ...rest }) => rest;
  const base = { pages_scanned: scanned, promo_items_total: all.length, matching_filters: pool.length, sort };

  if (list_name) {
    const l = getList(list_name);
    const groups = l.items.map((li) => {
      const exact = pool.filter((p) => samePath(p.url, li.url));
      const cat = String(li.category || "").toLowerCase();
      const kw0 = keywords(li.title)[0];
      const similar = pool.filter(
        (p) =>
          !samePath(p.url, li.url) &&
          (cat ? String(p.category || "").toLowerCase() === cat : kw0 ? normText(p.title).includes(stem(kw0)) : false)
      );
      return {
        list_item: li.title || li.url,
        same_product_on_promo: exact.length ? strip(exact[0]) : null,
        similar_on_promo: similar.slice(0, limit).map(strip),
      };
    });
    return { ...base, list: l.name, items_with_promo: groups.filter((g) => g.same_product_on_promo || g.similar_on_promo.length).length, groups };
  }
  if (wishes.length) {
    const groups = wishes.map((w) => {
      const stems = keywords(w).map(stem);
      const fat = fatOf(w);
      const matches = pool.filter((p) => {
        const hay = normText(`${p.title} ${p.category || ""}`);
        return (stems.length ? stems.every((s) => hay.includes(s)) : hay.includes(normText(w))) && (fat == null || fatOf(p.title) === fat);
      });
      return { wish: w, count: matches.length, matches: matches.slice(0, limit).map(strip) };
    });
    return { ...base, groups };
  }
  return { ...base, items: pool.slice(0, limit).map(strip) };
}

const listItemSchema = z.object({
  url: z.string().describe("Посилання на товар atbmarket.com"),
  quantity: z.number().positive().max(50).default(1).describe("Штуки або кг для вагових"),
  title: z.string().optional().describe("Назва (необов'язково, підтягнеться з сайту)"),
});

server.tool(
  "atb_find_substitutes",
  "Підбирає заміну товару АТБ: схожі товари в наявності (той самий тип/категорія, по можливості та сама жирність і фасування). " +
    "Передай url товару (найкраще) або query з описом. Корисно, коли товару немає в наявності або треба дешевше. " +
    "Нічого не змінює.",
  {
    url: z.string().optional().describe("Посилання на товар, який треба замінити"),
    query: z.string().optional().describe("Опис товару, якщо немає url, напр. 'молоко 2.5% 900 г'"),
    prefer: z.enum(["similar", "cheapest"]).default("similar").describe("similar — найсхожіші першими; cheapest — найдешевші за кг/л"),
    max_price_uah: z.number().positive().optional().describe("Не дорожче за цю ціну"),
    limit: z.number().int().min(1).max(20).default(5),
  },
  READ_ONLY,
  async ({ url, query, prefer, max_price_uah, limit }) => {
    try {
      if (!url && !query) return fail("Вкажіть url товару або query.");
      let orig = { query };
      if (url) {
        const page = await openPage(CART_URL());
        try {
          const info = await productCartInfo(page, assertAtbUrl(url));
          orig = { url, title: info.title, category: info.category, brand: info.brand, price_uah: info.price_uah, sold_by: info.sold_by };
          orig.in_stock = !!info.data && !info.out_of_stock;
        } finally {
          await page.close().catch(() => {});
        }
      }
      const r = await findSubstitutes(orig, { limit, max_price_uah, prefer });
      if (url) r.original.in_stock = orig.in_stock;
      return ok(r);
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_check_budget",
  "Рахує вартість списку товарів АТБ за актуальними цінами й перевіряє ліміт бюджету. Якщо сума більша — пропонує " +
    "дешевші заміни (suggestions) для найдорожчих позицій. Список — items або збережений list_name. Нічого не змінює." + FORMAT_HINT,
  {
    budget_uah: z.number().positive().describe("Ліміт у гривнях, разом із доставкою"),
    items: z.array(listItemSchema).max(40).optional().describe("Товари: url і quantity"),
    list_name: z.string().optional().describe("Або назва збереженого списку"),
    include_cart: z.boolean().default(false).describe("Додати до суми те, що вже лежить у кошику"),
  },
  READ_ONLY,
  async ({ budget_uah, items, list_name, include_cart }) => {
    try {
      const list = list_name ? getList(list_name).items : items;
      if (!list?.length) return fail("Передайте items або list_name.");
      const page = await openPage(CART_URL());
      try {
        return ok(await budgetPlan(page, list, { budget_uah, include_cart }));
      } finally {
        await page.close().catch(() => {});
      }
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_save_list",
  "Зберігає список покупок під назвою (напр. «тижневий»), щоб потім додати його в кошик одним викликом. " +
    "Товари — items (url, quantity) або from_cart: true (поточний вміст кошика). mode: replace — перезаписати, " +
    "merge — доповнити (кількість наявних позицій оновлюється). Зберігається локально на комп'ютері користувача.",
  {
    name: z.string().min(1).max(60).describe("Назва списку"),
    items: z.array(listItemSchema).max(60).optional(),
    from_cart: z.boolean().default(false).describe("Узяти товари з поточного кошика"),
    mode: z.enum(["replace", "merge"]).default("replace"),
  },
  async (args) => {
    try {
      return ok(await saveList(args));
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_get_lists",
  "Збережені списки покупок. Без name — перелік списків; з name — вміст списку. check_prices: true — ще й актуальні " +
    "ціни, наявність і орієнтовна сума (повільніше).",
  {
    name: z.string().optional(),
    check_prices: z.boolean().default(false),
  },
  READ_ONLY,
  async (args) => {
    try {
      return ok(await showLists(args));
    } catch (e) {
      return fail(e);
    }
  }
);

withUi(server.tool(
  "atb_add_list_to_cart",
  "Додає збережений список у кошик АТБ («купи як минулого тижня»). Для відсутніх товарів повертає substitutes — " +
    "запропонуй їх користувачу. budget_uah — ліміт: якщо сума з кошиком більша, нічого не додається, повертається план замін. " +
    "Змінює кошик: лише на пряме прохання користувача. Замовлення НЕ оформлює." + FORMAT_HINT,
  {
    name: z.string().describe("Назва збереженого списку"),
    mode: z.enum(["add", "set"]).default("add").describe("add — додати до наявного; set — встановити кількості зі списку"),
    budget_uah: z.number().positive().optional(),
  },
  async ({ name, mode, budget_uah }) => {
    try {
      const l = getList(name);
      if (!l.items.length) return fail(`Список «${l.name}» порожній.`);
      const { _cart, ...r } = await addItems(l.items.map(({ url, quantity }) => ({ url, quantity })), mode, { budget_uah });
      return okUi({ display: CART_DISPLAY, cart_url: CART_URL(), list: l.name, ...r }, addView(r, _cart));
    } catch (e) {
      return fail(e);
    }
  }
));

server.tool(
  "atb_delete_list",
  "Видаляє збережений список покупок. Лише на пряме прохання користувача.",
  { name: z.string() },
  async ({ name }) => {
    try {
      const lists = loadLists();
      const l = getList(name);
      delete lists[listKey(name)];
      writeLists(lists);
      return ok({ deleted: true, name: l.name, remaining: Object.values(lists).map((x) => x.name) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_promo_picks",
  "Що вигідно купити цього тижня: проходить кілька сторінок акції «Економія» і підбирає товари. " +
    "wishes — побажання (напр. ['кава', 'сир твердий', 'молоко 2.5%']), list_name — що зі збереженого списку зараз " +
    "по акції (той самий товар або аналог тієї ж категорії); без них — найвигідніші пропозиції. Нічого не змінює." + FORMAT_HINT,
  {
    wishes: z.array(z.string().min(2)).max(20).optional(),
    list_name: z.string().optional(),
    min_discount: z.number().int().min(0).max(90).default(0).describe("Мінімальна знижка, %"),
    pages: z.number().int().min(1).max(10).default(3).describe("Скільки сторінок «Економії» переглянути"),
    sort: z.enum(["discount", "saving", "unit_price"]).default("discount").describe("За % знижки, за сумою економії в грн або за ціною за кг/л"),
    limit: z.number().int().min(1).max(50).default(10).describe("Скільки товарів на групу"),
  },
  READ_ONLY,
  async (args) => {
    try {
      return ok(await promoPicks(args));
    } catch (e) {
      return fail(e);
    }
  }
);

// ---------- Вхід і вихід ----------
async function loginStatus() {
  const page = await openPage(CART_URL());
  try {
    return { logged_in: await checkLoggedIn(page) };
  } finally {
    await page.close().catch(() => {});
  }
}

/** Відкриває видиме вікно браузера зі сторінкою входу. Не чекає, поки користувач увійде. */
async function login({ force = false } = {}) {
  if (contextPromise && !contextHeadless) {
    return { window_open: true, message: "Вікно браузера для входу вже відкрите. Користувач має увійти й закрити його." };
  }
  if (!force) {
    const st = await loginStatus().catch(() => null);
    if (st?.logged_in) {
      return { already_logged_in: true, message: "Вхід в акаунт АТБ уже виконано, нічого робити не треба." };
    }
  }
  await closeContext();
  const ctx = await startContext(false);
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(BASE_URL + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  // Якщо немає перевірки на бота — одразу переходимо на сторінку входу («Мій кабінет»)
  const loginHref = await page
    .evaluate(() => document.querySelector("a[href*='oidcauth']")?.href || null)
    .catch(() => null);
  if (loginHref) await page.goto(loginHref, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  lastNavAt = Date.now();
  return {
    window_opened: true,
    browser: browserUsed,
    message:
      "Відкрито вікно браузера з сайтом АТБ. Попроси користувача: пройти перевірку сайту, якщо вона з'явиться; " +
      "увійти в свій акаунт АТБ (номер телефону й код вводить лише сам користувач); за бажанням обрати магазин; " +
      "потім закрити вікно браузера й написати, що готово. Сесія збережеться на його комп'ютері. " +
      "Після цього перевір вхід через atb_get_cart (поле logged_in).",
  };
}

const looksLikeBrowserProfile = (dir) =>
  ["Local State", "Default", "First Run"].some((f) => fs.existsSync(path.join(dir, f))) ||
  (fs.existsSync(dir) && fs.readdirSync(dir).length === 0);

/** Закриває браузер і видаляє профіль сервера (cookies, сесію АТБ). Збережені списки лишаються. */
async function logout() {
  await closeContext();
  await acquireProfile(); // інша копія сервера теж має закрити браузер
  try {
    return removeProfile();
  } finally {
    releaseProfile();
  }
}

function removeProfile() {
  fs.rmSync(STATE_FILE, { force: true });
  const removed = [];
  // Видаляємо лише профіль, яким користується саме цей сервер
  for (const dir of [PROFILE_DIR]) {
    if (!fs.existsSync(dir)) continue;
    // Захист: видаляємо лише папку, схожу на профіль браузера
    if (!looksLikeBrowserProfile(dir)) {
      throw new Error(`Папка ${dir} не схожа на профіль браузера, тож її не видалено. Видаліть сесію вручну.`);
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    removed.push(dir);
  }
  return {
    logged_out: true,
    removed_profiles: removed.length,
    message:
      "Сесію АТБ на цьому комп'ютері видалено: cookies, вхід в акаунт і обраний магазин. " +
      "Збережені списки покупок лишилися. Щоб увійти знову, виклич atb_login.",
  };
}

server.tool(
  "atb_login",
  "Відкриває видиме вікно браузера з сайтом АТБ, щоб користувач сам пройшов перевірку сайту й увійшов у свій акаунт " +
    "(потрібно для кошика). Викликай, коли інструмент повідомляє про перевірку на бота або що вхід не виконано, чи на прохання " +
    "користувача. Не чекає входу: повертається одразу, а користувач закриває вікно, коли увійде. Якщо вхід уже виконано, " +
    "вікно не відкривається (force: true — відкрити все одно, напр. щоб змінити акаунт або магазин).",
  { force: z.boolean().default(false).describe("Відкрити вікно, навіть якщо вхід уже виконано") },
  async ({ force }) => {
    try {
      return ok(await login({ force }));
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "atb_logout",
  "Виходить з акаунта АТБ на цьому комп'ютері: закриває браузер сервера й видаляє його профіль (cookies, сесію, обраний магазин). " +
    "Збережені списки покупок не видаляються. Лише на пряме прохання користувача.",
  {},
  async () => {
    try {
      return ok(await logout());
    } catch (e) {
      return fail(e);
    }
  }
);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  // Якщо браузер не закривається, однаково виходимо
  setTimeout(() => process.exit(0), 5000).unref();
  await closeContext();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// ---------- CLI-режими для налаштування ----------
const args = process.argv.slice(2);
if (LOGIN_CLI) {
  // Для розробки: те саме, що atb_login, але з командного рядка (npm run login)
  const ctx = await getContext();
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(BASE_URL);
  log("Браузер відкрито. Пройдіть перевірку, увійдіть в акаунт, за потреби оберіть магазин, потім закрийте вікно.");
  await new Promise((r) => ctx.on("close", r));
  process.exit(0);
} else if (args[0] === "--try") {
  // Швидка перевірка без Claude: node src/index.js --try "молоко"
  const url = BASE_URL + SEARCH_PATH.replace("{q}", encodeURIComponent(args[1] || "молоко"));
  try {
    const res = await scrapeListing(url, 10);
    console.log(JSON.stringify(res, null, 2));
    if (res.count === 0) {
      log("Товарів не знайдено. Перевірте сторінку так: node src/index.js --read \"" + url + "\"");
    }
  } catch (e) {
    log(e.message);
  }
  await shutdown();
} else if (args[0] === "--read") {
  try {
    console.log(JSON.stringify(await readPage(assertAtbUrl(args[1] || BASE_URL), 4000), null, 2));
  } catch (e) {
    log(e.message);
  }
  await shutdown();
} else {
  // Клієнт закрив з'єднання — закриваємо й браузер, інакше його профіль лишиться зайнятим
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  await server.connect(new StdioServerTransport());
  log(`v${VERSION} запущено (headless=${HEADLESS}, browser=${BROWSER}, data=${DATA_DIR})`);
}
