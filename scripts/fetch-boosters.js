#!/usr/bin/env node
/**
 * 73b Boosterpakker (runde 73 og 83, Design 9.–10. nov 2026): navn, bilde og kjøpsordre for boosterpakken til hvert spill
 * i profil-indeksen → data/boosters.json. /profil bruker det til «Selg uåpnet» (pakkens kjøpsordre / 1,15) og til pakkens
 * forside i 3D (runde 83: spillets ekte boosterpakke-bilde når det finnes).
 *
 * Utvalget er det samme som profileIndex() i lib/data.ts: alle spill med pool i data/badges.json (`games`), beste funn
 * først. Per spill:
 *   1. Navn og bilde (én gang, for godt): Steams markedssøk med item_class 5 (boosterpakker) for spillet. Steam staver
 *      noen spillnavn annerledes enn steam.tools, så søket er kilden til hashname («<appid>-<navn> Booster Pack») og
 *      icon_url. Tempoet står i steam-search.js.
 *      Søket viser bare pakker som er til salgs akkurat nå. Finner det ingenting, prøves ordreboken med navnet fra
 *      badges.json (guessHash; et navn som ikke finnes gir «success: false»): svarer den, lagres pakken uten bilde.
 *      Ellers lagres `miss` (tidspunkt). Begge søkes igjen tidligst etter MISS_RETRY_DAYS (bildet kommer når pakken
 *      vises i søket).
 *   2. Kjøpsordren: samme orderbook-endepunkt som motoren (scripts/fetch_prices.py). Beløpene kommer i valutaen til
 *      landet kallet sendes fra (fra Norge eCurrency 9 = NOK) og regnes om til USD med rates.USDNOK fra badges.json.
 *
 * data/boosters.json:
 *   { updatedAt, games: { "<appid>": { h, ik, b, n, s, at } | { miss } } }
 *   h = hashname, ik = icon_url (null hvis søket ikke ga bilde), b = høyeste kjøpsordre USD (0 = ingen kjøpere),
 *   n = antall kjøpsordre, s = laveste utsalg USD (null = ingen i salg), at = ISO-tid for siste prissjekk,
 *   miss = ISO-tid da søket sist ikke fant pakken (uten h: ingen pakke; med h: pakke uten bilde),
 *   nd = tomme ordrebok-svar på rad (internt, som motorens «misses»).
 *   Én linje per spill, sortert på appid (små git-differ). Skrives atomisk (.tmp + rename), og aldri med færre spill,
 *   færre pakker eller færre priser enn før (aldri dårlige data over gode).
 *
 * Bruk:  node scripts/fetch-boosters.js [--cap 300] [--days 3] [--appids 211820,491620] [--max-minutes 40]
 *   --cap N          maks antall spill per kjøring
 *   --days D         hent kjøpsordren på nytt når den er eldre enn D dager
 *   --appids a,b     bare disse spillene (hentes uansett alder; spill uten navn søkes)
 *   --max-minutes M  stopper pent (lagrer) når tiden er brukt; nattjobben gir steget litt mer
 *   DATA_DIR=<mappe> leser og skriver i en annen datamappe (som motoren), f.eks. en kopi av data/ til prøvekjøring
 * Rekkefølge: spill uten navn/bilde først, så de eldste prisene, så etter beste funn.
 *
 * Steam struper hardt: ett kall om gangen, minst 1,5 s før et ordrebok-kall og `SEARCH_GAP_MS` før et søk, målt fra forrige svar
 * (BOOSTER_SLEEP_MS / BOOSTER_SEARCH_SLEEP_MS kan bare gjøre dem lengre; hvorfor: steam-search.js). Ved 429/403/HTML: vent Retry-After eller 90 s, 5 min, 15 min, doble pausene, og stopp pent ved
 * MAX_THROTTLE strupinger. Fem nettverksfeil/«null»-svar på rad, eller fem ubrukelige svar på rad (søk uten «success»,
 * ukjent valuta), = stopp. Et stopp lagrer det som er hentet og gir exit 0; exit 1 bare når inndata er ødelagt eller
 * lagringen nektes. Navn og «ingen pakke» lagres med en gang, også når ordreboken etter søket feiler.
 *
 * Den rene tolkingen (pickBooster, orderbookToUsd, dueBoosters, …) og selve løkka (run, med henting/søvn/klokke sendt
 * inn) eksporteres for testene: tests/boosters.test.ts (npm run test:ts). Skriptet henter ingenting når det require-es.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const search = require("./steam-search.js");
const { parseSearch } = search;

const DAY_MS = 86400000;
/** spill uten boosterpakke på markedet søkes igjen etter så mange dager */
const MISS_RETRY_DAYS = 30;
/** tomme ordrebok-svar på rad før en kjent pris settes til 0 (samme som MAX_MISSES i fetch_prices.py) */
const MAX_EMPTY = 3;
/** strupinger (429/403/HTML) per kjøring før vi gir opp */
const MAX_THROTTLE = search.MAX_THROTTLE;
/** ventetid etter struping når Steam ikke sier Retry-After: 90 s × forsøk */
/** nettverksfeil eller «null»-svar på rad før vi gir opp, og pausen etter hver */
const MAX_FAIL_ROW = 5;
const FAIL_PAUSE_MS = 10000;
/** pausene dobles etter en struping, men aldri over dette */
const MAX_GAP_MS = 28000;
/** lagres underveis etter så mange spill (kan gjenopptas om jobben drepes) */
const CHECKPOINT = 25;
/** Steams valutakoder (eCurrency) vi kan regne om med kursen i badges.json */
const STEAM_CURRENCIES = { 1: "USD", 9: "NOK" };

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const nowIso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
const isoMs = (v) => (typeof v === "string" ? Date.parse(v) : NaN);
const round4 = (x) => Math.round(x * 10000) / 10000;
/** heltall fra tall eller tekst («1,234» → 1234), ellers 0 (som to_int i fetch_prices.py) */
function toInt(v) {
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : 0;
  const n = parseInt(String(v == null ? "" : v).replace(/[^\d-]/g, ""), 10);
  return Number.isFinite(n) ? n : 0;
}

/* ---------- Ren tolking ---------- */

/**
 * Markedssøket for ett spill (item_class 5) → boosterpakken.
 * @param {unknown} json svaret fra markedssøket (scripts/steam-search.js)
 * @param {string} appid
 * @returns {{ status: "funnet", h: string, ik: string | null } | { status: "mangler" } | { status: "ugyldig" }}
 *   «mangler» = Steam svarte ordentlig, men har ingen pakke for spillet; «ugyldig» = svaret kan ikke brukes (prøv igjen)
 */
function pickBooster(json, appid) {
  // tom side mens Steam sier at det finnes treff = mykt avslag («ugyldig»), ikke «ingen pakke»
  const page = parseSearch(json);
  if (page.status !== "ok") return { status: "ugyldig" };
  // riktig spill (hashname begynner med appid) og faktisk en pakke (navnet eller typen)
  const r = page.rows.find((x) => x.h.startsWith(`${appid}-`) && (/Booster Pack$/.test(x.h) || x.type === "Booster Pack"));
  return r ? { status: "funnet", h: r.h, ik: r.icon } : { status: "mangler" };
}

/**
 * Ordreboken (market/orderbook?q=Load) → USD. Beløpene er i hundredeler i valutaen landet kallet sendes fra.
 * @param {unknown} json hele svaret: { data: { success, data: { amtMaxBuyOrder, cBuyOrders, amtMinSellOrder, eCurrency } } }
 * @param {number} usdNok NOK per USD (rates.USDNOK i badges.json)
 * @returns {{ status: "ok", b: number, n: number, s: number | null } | { status: "tom" } | { status: "ugyldig" } | { status: "valuta", code: number }}
 *   «tom» = Steam svarte, men uten prisdata (som motorens «no_data»); «ugyldig» = «null» o.l. (myk struping, prøv igjen);
 *   «valuta» = en valuta vi ikke kan regne om (bare USD og NOK)
 */
function orderbookToUsd(json, usdNok) {
  if (!isObj(json)) return { status: "ugyldig" };
  const outer = json.data;
  if (!isObj(outer) || !outer.success) return { status: "tom" };
  const inner = outer.data;
  if (!isObj(inner) || Object.keys(inner).length === 0) return { status: "tom" };
  const code = toInt(inner.eCurrency);
  const currency = STEAM_CURRENCIES[code];
  const perUsd = currency === "USD" ? 1 : currency === "NOK" ? Number(usdNok) : NaN;
  if (!currency || !(perUsd > 0)) return { status: "valuta", code };
  const usd = (cents) => round4(cents / 100 / perUsd);
  const buy = toInt(inner.amtMaxBuyOrder);
  const sell = toInt(inner.amtMinSellOrder);
  return { status: "ok", b: buy > 0 ? usd(buy) : 0, n: Math.max(0, toInt(inner.cBuyOrders)), s: sell > 0 ? usd(sell) : null };
}

/**
 * Spillene i profil-indeksen (badges.json `games`, bare tall-appid, som profileIndex()), beste funn først: høyeste
 * margin_usd blant spillets rader i `items`; spill uten rad til slutt, i filens rekkefølge.
 * @param {{ games?: Record<string, unknown>, items?: { appid: string | number, margin_usd?: number }[] }} badges
 * @returns {string[]}
 */
function gameOrder(badges) {
  const games = isObj(badges && badges.games) ? badges.games : {};
  const best = new Map();
  for (const it of Array.isArray(badges && badges.items) ? badges.items : []) {
    if (!isObj(it)) continue;
    const a = String(it.appid);
    const m = Number(it.margin_usd);
    if (!Object.prototype.hasOwnProperty.call(games, a) || !Number.isFinite(m)) continue;
    if (!best.has(a) || m > best.get(a)) best.set(a, m);
  }
  return Object.keys(games)
    .filter((a) => /^\d+$/.test(a))
    .map((a, i) => ({ a, i, m: best.has(a) ? best.get(a) : null }))
    .sort((x, y) => (x.m === null ? 1 : 0) - (y.m === null ? 1 : 0) || (y.m ?? 0) - (x.m ?? 0) || x.i - y.i)
    .map((x) => x.a);
}

/**
 * Hvilke spill som skal hentes nå, i rekkefølge: (1) aldri søkt, (2) uten pakke eller uten bilde, sist søkt for over
 * MISS_RETRY_DAYS siden (eldste først), (3) pris mangler eller er eldre enn `days` (eldste først); likt → beste funn
 * (plassen i `order`). Maks `cap`. En pakke uten bilde får ny pris etter `days` som de andre.
 * @param {string[]} order appid-er, beste funn først (gameOrder)
 * @param {Record<string, any>} games boosters.json `games`
 * @param {number} now ms
 * @param {number} days
 * @param {number} cap
 * @returns {{ a: string, need: "navn" | "pris" }[]}
 */
function dueBoosters(order, games, now, days, cap) {
  const rank = new Map(order.map((a, i) => [a, i]));
  const due = [];
  const age = (iso) => {
    const t = isoMs(iso);
    return Number.isFinite(t) ? t : -Infinity;
  };
  for (const a of order) {
    const e = isObj(games) ? games[a] : undefined;
    if (!isObj(e) || (!e.h && !e.miss)) {
      due.push({ a, need: "navn", g: 0, t: -Infinity });
      continue;
    }
    if (!e.h || !e.ik) {
      const t = age(e.miss);
      if (now - t >= MISS_RETRY_DAYS * DAY_MS) {
        due.push({ a, need: "navn", g: 1, t });
        continue;
      }
      if (!e.h) continue;
    }
    const t = age(e.at);
    if (now - t >= days * DAY_MS) due.push({ a, need: "pris", g: 2, t });
  }
  // -Infinity − -Infinity = NaN (usann i ||), så like «aldri» faller videre til plassen
  due.sort((x, y) => x.g - y.g || x.t - y.t || rank.get(x.a) - rank.get(y.a));
  return due.slice(0, Math.max(0, cap)).map(({ a, need }) => ({ a, need }));
}

/** --appids: bare disse, uansett alder; uten kjent navn søkes de først */
function forcedDue(appids, games) {
  return appids.map((a) => ({ a, need: isObj(games[a]) && games[a].h ? "pris" : "navn" }));
}

/**
 * Søkets svar inn i posten. Navnet endrer seg aldri: en kjent pakke beholdes selv om et senere søk ikke finner den.
 * `miss` på en post MED pakke betyr «bildet mangler, søkt sist da» (søkes igjen etter MISS_RETRY_DAYS).
 * @returns {Record<string, any> | null}
 */
function applySearch(entry, res, at) {
  const e = isObj(entry) ? entry : null;
  if (res.status === "funnet") {
    // samme pakke: behold prisene; nytt navn: prisene gjaldt en annen pakke
    const same = !!e && e.h === res.h;
    let base = { h: res.h };
    if (same) {
      const { miss, ...rest } = e;
      base = rest;
    }
    const ik = res.ik || (same ? e.ik : null) || null;
    return ik ? { ...base, ik } : { ...base, ik: null, miss: at };
  }
  if (res.status === "mangler") {
    if (!e || !e.h) return { miss: at };
    return e.ik ? e : { ...e, miss: at };
  }
  return e;
}

/**
 * Hashname gjettet fra spillnavnet i badges.json. Brukes BARE når søket ikke finner pakken: søket viser bare pakker som
 * er til salgs akkurat nå, men pakken kan ha kjøpsordre uten en eneste i salg (målt 11. nov: 783120 Hello Lady!, 66
 * kjøpsordre, 0 i salg). Ordreboken svarer «success: false» for et navn som ikke finnes, så et ok-svar bekrefter gjetningen.
 */
function guessHash(appid, name) {
  const n = typeof name === "string" ? name.trim() : "";
  return n ? `${appid}-${n} Booster Pack` : null;
}

/** spillnavnene i badges.json (appid → navn), til guessHash */
function gameNames(badges) {
  const out = {};
  const games = isObj(badges && badges.games) ? badges.games : {};
  for (const [a, g] of Object.entries(games)) if (isObj(g) && typeof g.game === "string" && g.game.trim()) out[a] = g.game;
  return out;
}

/**
 * Ordrebokens svar inn i posten. «tom» teller som motorens «misses»: en kjent pris står til tredje tomme svar på rad,
 * så ett rart svar ikke nuller en god pris. «ugyldig»/«valuta» endrer ingenting (prøves igjen neste kjøring).
 */
function applyOrderbook(entry, res, at) {
  const e = isObj(entry) ? entry : {};
  if (res.status === "ok") {
    const { nd, ...rest } = e;
    return { ...rest, b: res.b, n: res.n, s: res.s, at };
  }
  if (res.status === "tom") {
    const nd = toInt(e.nd) + 1;
    if (nd >= MAX_EMPTY || !(Number(e.b) > 0)) return { ...e, b: 0, n: 0, s: null, at, nd };
    return { ...e, at, nd };
  }
  return e;
}

/** tellinger til lagringsvakten */
function countBoosters(file) {
  const games = isObj(file && file.games) ? file.games : {};
  let named = 0;
  let priced = 0;
  for (const e of Object.values(games)) {
    if (!isObj(e) || !e.h) continue;
    named++;
    if (typeof e.at === "string") priced++;
  }
  return { total: Object.keys(games).length, named, priced };
}

/**
 * Lagringsvakten: aldri færre spill, pakker eller priser enn før, og hver post må være gyldig.
 * @returns {string[]} problemene (tom = trygt å skrive)
 */
function writeProblems(before, after) {
  const p = [];
  const b = countBoosters(before);
  const a = countBoosters(after);
  const games = isObj(after && after.games) ? after.games : {};
  const old = isObj(before && before.games) ? before.games : {};
  // en pakke som har fått et annet navn (gjetningen var feil, søket fant den riktige) mister prisen til neste sjekk
  const renamed = Object.keys(games).filter((k) => isObj(old[k]) && old[k].h && isObj(games[k]) && games[k].h && games[k].h !== old[k].h).length;
  if (a.total < b.total) p.push(`færre spill (${a.total} mot ${b.total} før)`);
  if (a.named < b.named) p.push(`færre pakker med navn (${a.named} mot ${b.named} før)`);
  if (a.priced < b.priced - renamed) p.push(`færre pakker med pris (${a.priced} mot ${b.priced} før)`);
  for (const [appid, e] of Object.entries(games)) {
    const bad = (why) => p.push(`${appid}: ${why}`);
    if (!/^\d+$/.test(appid)) bad("appid er ikke et tall");
    else if (!isObj(e)) bad("posten er ikke et objekt");
    else if (e.h) {
      if (typeof e.h !== "string" || !e.h.startsWith(`${appid}-`)) bad(`hashname «${e.h}» hører ikke til spillet`);
      if (e.ik !== null && e.ik !== undefined && typeof e.ik !== "string") bad("icon_url er ikke tekst");
      if (e.at !== undefined) {
        if (!Number.isFinite(isoMs(e.at))) bad("ugyldig tidspunkt");
        if (!(typeof e.b === "number" && e.b >= 0 && Number.isFinite(e.b))) bad("ugyldig kjøpsordre");
        if (!(typeof e.n === "number" && e.n >= 0)) bad("ugyldig antall kjøpere");
        if (!(e.s === null || (typeof e.s === "number" && e.s > 0 && Number.isFinite(e.s)))) bad("ugyldig utsalgspris");
      }
    } else if (!Number.isFinite(isoMs(e.miss))) bad("verken pakke eller gyldig «miss»");
  }
  return p;
}

/** Én linje per spill, sortert på appid (små git-differ når noen få priser endrer seg) */
function serialize(file) {
  const games = isObj(file.games) ? file.games : {};
  const lines = Object.keys(games)
    .sort((x, y) => Number(x) - Number(y))
    .map((a) => `${JSON.stringify(a)}:${JSON.stringify(games[a])}`);
  return `{"updatedAt":${JSON.stringify(file.updatedAt || null)},"games":{\n${lines.join(",\n")}\n}}\n`;
}

const searchUrl = (appid) => search.searchUrl({ appids: [appid], itemClass: search.ITEM_CLASS.booster });
const orderbookUrl = (hashname) => `https://steamcommunity.com/market/orderbook?q=Load&qp=${encodeURIComponent(JSON.stringify([753, hashname]))}`;

/**
 * Ett svar fra Steam → hva det betyr for løkka.
 * @param {{ status: number, text: string, retryAfter?: string | null } | null} r null = nettverksfeil
 * @returns {{ kind: "json", json: any } | { kind: "throttle", retryAfter: number | null } | { kind: "fail", why: string }}
 */
function classify(r) {
  if (!r) return { kind: "fail", why: "nettverksfeil" };
  if (r.status === 429 || r.status === 403) {
    return { kind: "throttle", retryAfter: search.retryAfterS(r.retryAfter) };
  }
  if (r.status >= 500) return { kind: "fail", why: `HTTP ${r.status}` };
  // andre 4xx = svar uten data (som motoren), uansett innhold – en feilside i HTML er ikke struping
  if (r.status >= 400) return { kind: "json", json: {} };
  let json;
  try {
    json = JSON.parse(r.text);
  } catch {
    // Steam sender HTML når den begynner å strupe
    if (/<html/i.test(r.text || "")) return { kind: "throttle", retryAfter: null };
    return { kind: "fail", why: "uforståelig svar" };
  }
  // «null» = myk struping (som i motoren)
  if (!isObj(json)) return { kind: "fail", why: "tomt svar (null)" };
  return { kind: "json", json };
}

class Stop extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Selve løkka. Alt som rører verden sendes inn, så testene kan kjøre den med falsk klokke og falske svar.
 * @param {{
 *   order: string[], file: { updatedAt?: string | null, games: Record<string, any> }, usdNok: number,
 *   names?: Record<string, string>,
 *   days: number, cap: number, appids?: string[] | null, maxMs: number,
 *   get: (url: string, kind: "search" | "book") => Promise<{ status: number, text: string, retryAfter?: string | null }>,
 *   sleep: (ms: number) => Promise<void>, clock: () => number, log?: (msg: string) => void,
 *   save?: (file: { updatedAt: string | null, games: Record<string, any> }) => Promise<void> | void,
 *   searchGapMs?: number, bookGapMs?: number, noSearch?: boolean,
 * }} o
 */
async function run(o) {
  const log = o.log || (() => {});
  const file = { updatedAt: o.file.updatedAt || null, games: { ...o.file.games } };
  // uten søk (Steam har endret det): bare nye kjøpsordre, så «ingen pakke» aldri blir lagret på et søk som ikke virker
  const all = o.appids && o.appids.length ? forcedDue(o.appids, file.games) : dueBoosters(o.order, file.games, o.clock(), o.days, o.noSearch ? Infinity : o.cap);
  const due = o.noSearch ? all.filter((d) => d.need === "pris").slice(0, o.cap) : all;
  const needName = due.filter((d) => d.need === "navn").length;
  log(`På tur: ${due.length} spill (${needName} søkes etter navn og bilde, ${due.length - needName} får ny kjøpsordre).`);
  const stats = { due: due.length, requests: 0, searched: 0, found: 0, guessed: 0, missing: 0, priced: 0, withBuyers: 0, empty: 0, invalid: 0, throttled: 0, failures: 0 };
  const names = o.names || {};
  const gap = { search: o.searchGapMs ?? search.SEARCH_GAP_MS, book: o.bookGapMs ?? 1500 };
  const t0 = o.clock();
  let last = -Infinity;
  let failRow = 0;
  let stopped = null;
  /** spill som er endret i denne kjøringen (navn, «ingen pakke» eller pris) */
  const touched = new Set();

  /** ett kall, med pause før og struping/feil håndtert; undefined = hopp over spillet nå */
  async function call(kind, url) {
    for (;;) {
      const wait = last + gap[kind] - o.clock();
      if (wait > 0) await o.sleep(wait);
      if (o.clock() - t0 > o.maxMs) throw new Stop("tid");
      stats.requests++;
      let r = null;
      try {
        r = await o.get(url, kind);
      } catch {
        r = null;
      }
      last = o.clock();
      const c = classify(r);
      if (c.kind === "throttle") {
        stats.throttled++;
        if (stats.throttled >= MAX_THROTTLE) throw new Stop("strupet");
        const waitMs = c.retryAfter ? c.retryAfter * 1000 : search.throttleWaitMs(stats.throttled);
        if (o.clock() - t0 + waitMs > o.maxMs) throw new Stop("strupet");
        gap.search = Math.min(gap.search * 2, MAX_GAP_MS);
        gap.book = Math.min(gap.book * 2, MAX_GAP_MS);
        log(`  Steam struper (${r ? r.status : "?"}), venter ${Math.round(waitMs / 1000)} s og senker tempoet (${stats.throttled}/${MAX_THROTTLE})`);
        await o.sleep(waitMs);
        last = o.clock();
        continue;
      }
      if (c.kind === "fail") {
        stats.failures++;
        failRow++;
        log(`  ${c.why} (${failRow}/${MAX_FAIL_ROW} på rad)`);
        if (failRow >= MAX_FAIL_ROW) throw new Stop("nett");
        await o.sleep(FAIL_PAUSE_MS);
        last = o.clock();
        return undefined;
      }
      failRow = 0;
      return c.json;
    }
  }

  // Ubrukelige svar på rad (søk uten «success», ukjent valuta …): fem på rad = Steam svarer ikke som vanlig, stopp
  let badRow = 0;
  const unusable = () => {
    stats.invalid++;
    if (++badRow >= MAX_FAIL_ROW) throw new Stop("svar");
  };
  let savedAt = 0;
  try {
    for (const { a, need } of due) {
      // mellomlagring hvert CHECKPOINT-ende endrede spill (før neste kall, så et drept steg mister lite)
      if (o.save && touched.size - savedAt >= CHECKPOINT) {
        savedAt = touched.size;
        file.updatedAt = nowIso(o.clock());
        await o.save(file);
        log(`  ${touched.size}/${due.length} spill, ${stats.requests} forespørsler`);
      }
      let e = isObj(file.games[a]) ? file.games[a] : null;
      if (need === "navn") {
        const json = await call("search", searchUrl(a));
        if (json === undefined) continue;
        const res = pickBooster(json, a);
        if (res.status === "ugyldig") {
          unusable();
          continue;
        }
        badRow = 0;
        stats.searched++;
        const at = nowIso(o.clock());
        if (res.status === "funnet") stats.found++;
        else if (!(e && e.h)) {
          // Ikke i søket: kanskje ingen til salgs akkurat nå. Ordreboken med navnet fra badges.json avgjør (guessHash).
          const guess = guessHash(a, names[a]);
          if (guess) {
            const bj = await call("book", orderbookUrl(guess));
            if (bj === undefined) continue; // prøves igjen neste kjøring (ingen «miss» før vi vet)
            const br = orderbookToUsd(bj, o.usdNok);
            if (br.status === "ugyldig" || br.status === "valuta") {
              unusable();
              continue;
            }
            badRow = 0;
            if (br.status === "ok") {
              stats.guessed++;
              stats.priced++;
              if (br.b > 0) stats.withBuyers++;
              // pakken finnes, men bildet kommer først når søket viser den (miss = søkt uten bilde)
              file.games[a] = { h: guess, ik: null, b: br.b, n: br.n, s: br.s, at: nowIso(o.clock()), miss: at };
              touched.add(a);
              continue;
            }
          }
          stats.missing++;
        } else stats.missing++;
        e = applySearch(e, res, at);
        file.games[a] = e;
        // navnet (eller «ingen pakke») huskes selv om ordreboken under feiler
        touched.add(a);
      }
      if (!e || !e.h) continue;
      const json = await call("book", orderbookUrl(e.h));
      if (json === undefined) continue;
      const res = orderbookToUsd(json, o.usdNok);
      if (res.status === "ugyldig" || res.status === "valuta") {
        unusable();
        continue;
      }
      badRow = 0;
      if (res.status === "ok") {
        stats.priced++;
        if (res.b > 0) stats.withBuyers++;
      } else stats.empty++;
      file.games[a] = applyOrderbook(e, res, nowIso(o.clock()));
      touched.add(a);
    }
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    stopped = err.reason;
  }
  if (touched.size) file.updatedAt = nowIso(o.clock());
  return { file, stats, stopped, touched: [...touched], seconds: Math.round((o.clock() - t0) / 1000) };
}

/* ---------- Kommandolinja ---------- */

function argAfter(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}
function numArg(argv, flag, dflt) {
  const v = argAfter(argv, flag);
  if (v === null) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} må være et tall ≥ 0 (fikk «${v}»)`);
  return n;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
async function steamGet(url, kind) {
  const headers = {
    "User-Agent": UA,
    Accept: "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: kind === "search" ? "https://steamcommunity.com/market/search?appid=753" : "https://steamcommunity.com/market/",
    "X-Requested-With": "XMLHttpRequest",
  };
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  return { status: res.status, text: await res.text(), retryAfter: res.headers.get("retry-after") };
}

const fmtKr = (usd, usdNok) => `${(usd * usdNok).toFixed(2).replace(".", ",")} kr`;

async function main() {
  const argv = process.argv.slice(2);
  const cap = numArg(argv, "--cap", 300);
  const days = numArg(argv, "--days", 3);
  const maxMinutes = numArg(argv, "--max-minutes", 40);
  const appidsArg = argAfter(argv, "--appids");
  const appids = appidsArg ? appidsArg.split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)) : null;
  if (appidsArg && !appids.length) throw new Error(`--appids må være appid-er med komma mellom (fikk «${appidsArg}»)`);

  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(__dirname, "..", "data");
  const badgesPath = path.join(dataDir, "badges.json");
  const outPath = path.join(dataDir, "boosters.json");

  const badges = JSON.parse(fs.readFileSync(badgesPath, "utf8"));
  const usdNok = Number(badges && badges.rates && badges.rates.USDNOK);
  // samme grense som lib/data.ts: en urimelig kurs gir feil priser i kroner
  if (!(usdNok > 5 && usdNok < 25)) throw new Error(`badges.json: urimelig kurs USD/NOK (${usdNok})`);
  const order = gameOrder(badges);
  if (order.length < 100) throw new Error(`badges.json har bare ${order.length} spill med pool – rører ikke boosters.json`);

  // Finnes fila, men kan ikke leses, røres den ikke (aldri dårlige data over gode)
  let before = { updatedAt: null, games: {} };
  if (fs.existsSync(outPath)) {
    try {
      before = JSON.parse(fs.readFileSync(outPath, "utf8"));
    } catch (e) {
      throw new Error(`${outPath} kan ikke leses (${e.message}) – rører den ikke`);
    }
    if (!isObj(before) || !isObj(before.games)) throw new Error(`${outPath} har ikke «games» – rører den ikke`);
  }

  const save = (file) => {
    const problems = writeProblems(before, file);
    if (problems.length) throw new Error(`lagringen nektes: ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? ` (+${problems.length - 5})` : ""}`);
    const tmp = `${outPath}.tmp`;
    fs.writeFileSync(tmp, serialize(file));
    fs.renameSync(tmp, outPath);
  };

  const c0 = countBoosters(before);
  const log = (msg) => console.log(msg);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  log(
    `Boosterpakker: ${order.length} spill i profil-indeksen; ${c0.named} med pakke fra før (${c0.priced} med pris), ${c0.total - c0.named} uten pakke. ` +
      (appids ? `Bare ${appids.join(", ")}.` : `Maks ${cap} spill, priser eldre enn ${days} d, maks ${maxMinutes} min.`),
  );
  const wrong = await search.canary(steamGet);
  if (wrong) log(`ADVARSEL: markedssøket virker ikke (${wrong}). Navn og bilder hoppes over; kjøpsordrene hentes som vanlig.`);
  const r = await run({
    noSearch: !!wrong,
    order,
    names: gameNames(badges),
    file: before,
    usdNok,
    days,
    cap,
    appids,
    maxMs: maxMinutes * 60000,
    get: steamGet,
    sleep,
    clock: Date.now,
    log,
    save,
    searchGapMs: search.searchGap(process.env.BOOSTER_SEARCH_SLEEP_MS),
    bookGapMs: Math.max(1500, Number(process.env.BOOSTER_SLEEP_MS || 1500)),
  });
  const s = r.stats;
  if (r.touched.length) save(r.file);
  else log("Ingenting endret – fila skrives ikke.");
  const c1 = countBoosters(r.file);
  log(
    `Ferdig etter ${r.seconds} s og ${s.requests} forespørsler: ${s.searched} søk (${s.found} fant pakken, ${s.guessed} funnet i ordreboken uten bilde, ${s.missing} uten pakke), ` +
      `${s.priced} kjøpsordre hentet (${s.withBuyers} med kjøpere), ${s.empty} uten prisdata, ${s.invalid} ubrukelige svar, ` +
      `${s.failures} nettverksfeil, ${s.throttled} strupinger.`,
  );
  const why = { tid: "tidsgrensen er nådd", strupet: "Steam struper", nett: "for mange nettverksfeil på rad", svar: "for mange ubrukelige svar på rad" };
  if (r.stopped) log(`Stoppet pent (${why[r.stopped] || r.stopped}); det som er hentet er lagret, resten tas neste kjøring.`);
  const ex = r.touched.map((a) => [a, r.file.games[a]]).filter(([, e]) => e && e.h && e.b > 0).slice(0, 3);
  for (const [a, e] of ex) log(`  ${a}  ${e.h}: ${fmtKr(e.b, usdNok)} (${e.n} kjøpsordre)${e.s ? `, utsalg ${fmtKr(e.s, usdNok)}` : ""}`);
  const withImage = Object.values(r.file.games).filter((e) => isObj(e) && e.h && e.ik).length;
  log(`I fila: ${c1.total} spill, ${c1.named} med pakke (${withImage} med bilde), ${c1.priced} med pris.`);
}

module.exports = {
  MISS_RETRY_DAYS,
  MAX_EMPTY,
  MAX_THROTTLE,
  applyOrderbook,
  applySearch,
  classify,
  countBoosters,
  dueBoosters,
  forcedDue,
  gameNames,
  gameOrder,
  guessHash,
  orderbookToUsd,
  orderbookUrl,
  pickBooster,
  run,
  searchUrl,
  serialize,
  writeProblems,
};

// Bare når skriptet kjøres direkte (require() fra testene skal aldri hente noe)
if (require.main === module) {
  main().catch((e) => {
    console.error("Avbrutt:", e.message);
    process.exit(1);
  });
}
