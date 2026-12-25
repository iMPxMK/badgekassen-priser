/**
 * Steams markedssøk slik det er etter ombyggingen i november 2026 (den gamle adressen market/search/render svarer 404).
 * Brukes av nattjobbens fetch-icons.js, fetch-boosters.js, fetch-card-market.js og market-prices.js. Python-motoren har sin egen
 * utgave (fetch_search_page i fetch_prices.py). Uten innlogging, og bare laveste utsalgspris: `cBuyOrders` er alltid 0 her, så
 * kjøpsordrene må fortsatt hentes én og én fra ordreboka.
 *
 *   GET market/actions?q=Search&qp=[{ appid: 753, filters: { Game: ["app_908050", …], item_class: ["item_class_2"], … },
 *                                     sort: 1, direction: 1, start: 0, count: 100 }]
 *
 * Målt 22. des 2026: høyst 100 treff per kall uansett `count`, minst 100 spill i samme filter, ca. 0,5 s per svar, priser i USD også
 * fra Norge (`eCurrency` 1). Sortert på navn (sort 1, direction 1) ligger sidene stille mens vi blar; standarden er «populært» og kan
 * bytte om på rekkefølgen mellom to sider.
 *
 * Tempoet (målt 22. des 2026): Steam tåler et lite forråd av søk og fyller det sakte på. 1,2 s mellom søkene ga 429 etter
 * ca. 60, og 3 s etter ca. 100. Sperren varte i minst fem minutter. Derfor `SEARCH_GAP_MS` i alle skriptene.
 *
 * Et filter Steam ikke kjenner, gir et vanlig svar med 0 treff, ikke en feil. Endrer Steam navnene igjen, ville alt sett ut som «finnes
 * ikke». Derfor spør skriptene først om noe som alltid er til salgs (`canary`), og stopper når det er borte.
 */
"use strict";

/** Steams egne klasser på markedet (samme tall som før ombyggingen, nå uten «tag_» foran) */
const ITEM_CLASS = { card: 2, background: 3, emoticon: 4, booster: 5 };
/** minste tid fra forrige svar til neste søk; skriptenes miljøvariabler kan bare gjøre den lengre */
const SEARCH_GAP_MS = 7000;
const searchGap = (env) => Math.max(SEARCH_GAP_MS, Number(env) || 0);
/** flest treff Steam gir i ett svar */
const PAGE_MAX = 100;
/** flest spill i ett filter som er prøvd */
const GAMES_MAX = 100;

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const count0 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
};

/**
 * @param {{ appids: (string | number)[], itemClass?: number | number[], foil?: boolean, start?: number }} o
 *   `foil` gjelder bare samlekort: true = foil, false = vanlige, utelatt = begge
 */
function searchUrl(o) {
  const filters = { Game: o.appids.map((a) => `app_${a}`) };
  if (o.itemClass) filters.item_class = [o.itemClass].flat().map((c) => `item_class_${c}`);
  if (o.foil !== undefined) filters.cardborder = [`cardborder_${o.foil ? 1 : 0}`];
  const q = { appid: 753, filters, sort: 1, direction: 1, start: o.start || 0, count: PAGE_MAX };
  return `https://steamcommunity.com/market/actions?q=Search&qp=${encodeURIComponent(JSON.stringify([q]))}`;
}

/** «$1,234.56» → 1234.56; alt annet (kr, €, tomt) → null */
function dollars(text) {
  const m = /^\$\s?(\d[\d,]*(?:\.\d+)?)/.exec(typeof text === "string" ? text.trim() : "");
  const v = m ? Number(m[1].replace(/,/g, "")) : NaN;
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
}

/**
 * Ett svar → radene.
 * @returns {{ status: "ok", total: number, seen: number, rows: { h: string, type: string, icon: string | null, ask: number | null, n: number }[] }
 *   | { status: "ugyldig" } | { status: "valuta" }}
 *   h = hashname, ask = laveste utsalgspris i USD (null = ingen til salgs), n = antall til salgs. «ugyldig» = kan ikke brukes, prøv igjen
 *   senere (også en tom side når Steam sier at det finnes flere); «valuta» = prisene er ikke i dollar.
 */
function parseSearch(json, start = 0) {
  const d = isObj(json) ? json.data : null;
  if (!isObj(d) || Number(d.eResult) !== 1 || !Array.isArray(d.results)) return { status: "ugyldig" };
  const total = count0(d.total_count);
  if (d.results.length === 0 && total > start) return { status: "ugyldig" };
  const rows = [];
  for (const r of d.results) {
    if (!isObj(r)) continue;
    const asset = isObj(r.asset_description) ? r.asset_description : {};
    const h = String(r.strHash || asset.market_hash_name || "").trim();
    if (!h) continue;
    const text = typeof r.strMinSellSubtotal === "string" ? r.strMinSellSubtotal.trim() : "";
    if (text && (!text.startsWith("$") || (r.eCurrency !== undefined && Number(r.eCurrency) !== 1))) return { status: "valuta" };
    rows.push({ h, type: String(asset.type || ""), icon: String(asset.icon_url || "").trim() || null, ask: dollars(text), n: count0(r.cSellOrders) });
  }
  return { status: "ok", total, seen: d.results.length, rows };
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
/** Ett kall mot Steam. Kaster ved nettfeil; pausene mellom kallene er det skriptet som kaller, som holder. */
async function steamGet(url) {
  const headers = {
    "User-Agent": UA,
    Accept: "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: "https://steamcommunity.com/market/search?appid=753",
    "X-Requested-With": "XMLHttpRequest",
  };
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  return { status: res.status, text: await res.text(), retryAfter: res.headers.get("retry-after") };
}

/**
 * Virker søket slik vi tror? Boosterpakken til Team Fortress 2 har alltid mange til salgs.
 * @param {(url: string) => Promise<{ status: number, text: string }>} get
 * @returns {Promise<string | null>} null = ja, ellers hva som er galt (til loggen)
 */
async function canary(get) {
  let r;
  try {
    r = await get(searchUrl({ appids: [440], itemClass: ITEM_CLASS.booster }));
  } catch (e) {
    return `fikk ikke kontakt (${e && e.message ? e.message : e})`;
  }
  if (r.status !== 200) return `Steam svarte HTTP ${r.status}`;
  let json = null;
  try {
    json = JSON.parse(r.text);
  } catch {
    return "svaret er ikke JSON";
  }
  const p = parseSearch(json);
  if (p.status !== "ok") return `svaret har en form vi ikke kjenner (${p.status})`;
  return p.rows.some((x) => x.h.startsWith("440-") && x.ask !== null) ? null : "søket finner ikke en boosterpakke som alltid er til salgs (filtrene kan ha fått nye navn)";
}

/** Pausene etter struping når Steam ikke sier hvor lenge: 90 s, 5 min, 15 min. Den fjerde strupingen stopper skriptet (`MAX_THROTTLE`). */
const THROTTLE_WAITS_MS = [90000, 300000, 900000];
const MAX_THROTTLE = THROTTLE_WAITS_MS.length + 1;
const throttleWaitMs = (n) => THROTTLE_WAITS_MS[Math.min(Math.max(n, 1), THROTTLE_WAITS_MS.length) - 1];
/** Retry-After (sekunder eller HTTP-dato) → sekunder, null = ikke oppgitt */
function retryAfterS(value, now = Date.now()) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  const s = Number.isFinite(n) ? n : Math.ceil((Date.parse(value) - now) / 1000);
  return Number.isFinite(s) && s > 0 ? s : null;
}

module.exports = { MAX_THROTTLE, retryAfterS, throttleWaitMs, GAMES_MAX, ITEM_CLASS, PAGE_MAX, SEARCH_GAP_MS, canary, dollars, parseSearch, searchGap, searchUrl, steamGet };
