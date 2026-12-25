#!/usr/bin/env node
/**
 * Kortpriser fra Steam-markedet der SteamCardExchange mangler dem (TODO «B. Rester på /profil», 18. nov 2026)
 * → data/card-market.json. SCE vinner alltid; dette fyller bare hull (regelen står i scripts/card-prices.js).
 *
 * Hva som manglet (målt 18. nov på 1 618 spill med pool): 414 spill hadde ingen kortliste fra Steams markedssøk (icons.json),
 * så /profil fikk ingen kort og regnet med anslag (settpris / N) selv om SCE hadde prisene; 38 spill manglet SCE-pris på
 * 1–5 vanlige kort (90 kort: navn som ikke finnes der); ~390 spill manglet foil-pris på minst ett kort.
 *
 * Per spill ÉTT søk per kortkant (vanlig / foil) i markedssøket (scripts/steam-search.js): hashname, icon_url og laveste utsalgspris
 * i USD, også fra Norge. Ingen kjøpsordre her:
 * kortprisene er det en kjøper betaler (samme som SCEs «Price: $x»).
 *
 * Utvalg og rekkefølge: (0) spill uten kortliste, (1) spill med vanlige kort uten SCE-pris, (2) spill med foil-kort uten
 * SCE-pris; innenfor hver: aldri hentet først, så eldst, så beste funn (gameOrder i fetch-boosters.js). Vanlige kort hentes på
 * nytt etter --days når SCE mangler en pris, ellers (bare kortlista) etter LIST_DAYS (30); foil etter FOIL_DAYS (7). Maks --cap
 * spill og --max-minutes per kjøring. Tørrkjøring 18. nov: 1 047 spill på tur første gang (414 kortliste, 34 vanlige priser,
 * 599 bare foil) ≈ 7 netter à 150; deretter ~110 spill per natt.
 *
 * Bruk:  node scripts/fetch-card-market.js [--cap 150] [--days 3] [--max-minutes 20] [--appids 72000,258090]
 *   DATA_DIR=<mappe> leser og skriver i en annen datamappe (som motoren og fetch-boosters.js)
 *
 * Steam struper hardt: ett kall om gangen, `SEARCH_GAP_MS` mellom søkene (CARD_MARKET_SLEEP_MS kan bare gjøre
 * pausen lengre; hvorfor: steam-search.js). Struping (429/403/HTML), feil på rad og ubrukelige svar håndteres som i
 * fetch-boosters.js (samme classify): vent Retry-After eller 90 s × antall, doble pausen, stopp pent etter tre strupinger
 * eller fem feil på rad. Et stopp lagrer det som er hentet og gir exit 0.
 *
 * Aldri dårlige data over gode: fila skrives atomisk (.tmp + rename), aldri med færre spill enn før, og hver post må være
 * gyldig (writeProblems). Et søk etter vanlige kort som gir 0 treff for et spill som hadde kort, endrer ingenting (Steam
 * svarer av og til tomt); en side med feil valuta (ikke «$») er ubrukelig. Tester: tests/card-prices.test.ts.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const search = require("./steam-search.js");
const { classify, gameOrder } = require("./fetch-boosters.js");
const { cardKey, missingOf } = require("./card-prices.js");

const DAY_MS = 86400000;
const MAX_THROTTLE = search.MAX_THROTTLE;
const MAX_FAIL_ROW = 5;
const FAIL_PAUSE_MS = 10000;
const MAX_GAP_MS = 28000;
const CHECKPOINT = 25;
/** sider per kant og spill (100 treff per side; et sett har høyst 15 kort, så én holder nesten alltid) */
const MAX_PAGES = 3;
const SOURCE = "Steam-markedets søk: laveste utsalgspris (USD) per kort";

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const nowIso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
const isoMs = (v) => (typeof v === "string" ? Date.parse(v) : NaN);
const round4 = (x) => Math.round(x * 10000) / 10000;
function toInt(v) {
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : 0;
  const n = parseInt(String(v == null ? "" : v).replace(/[^\d-]/g, ""), 10);
  return Number.isFinite(n) ? n : 0;
}

/* ---------- Ren tolking ---------- */

const searchUrl = (appid, border, start) => search.searchUrl({ appids: [appid], itemClass: search.ITEM_CLASS.card, foil: border === "foil", start });

/**
 * Én side av markedssøket → kortene på siden.
 * @returns {{ status: "ok", total: number, seen: number, pagesize: number, cards: { n: string, p: number | null, ik: string | null }[] }
 *   | { status: "ugyldig" } | { status: "valuta" }}
 *   «ugyldig» = kan ikke brukes (prøv igjen neste kjøring); «valuta» = prisene er ikke i dollar
 */
function parseCardPage(json, appid, border, start = 0) {
  const page = search.parseSearch(json, start);
  if (page.status !== "ok") return page;
  const prefix = `${appid}-`;
  const cards = page.rows
    .filter((r) => r.h.startsWith(prefix) && /Trading Card/.test(r.type) && /Foil/.test(r.type) === (border === "foil"))
    .map((r) => ({ n: r.h.slice(prefix.length), p: r.ask, ik: r.icon }));
  return { status: "ok", total: page.total, seen: page.seen, pagesize: Math.max(1, page.seen), cards };
}

/** Kortbildene for et spill: motorens cards_art, ellers icons.json (samme som cardsArtFor i lib/data.ts) */
function artFor(badges, icons, appid) {
  const g = isObj(badges && badges.games) ? badges.games[appid] : null;
  if (isObj(g) && Array.isArray(g.cards_art) && g.cards_art.length) return g.cards_art;
  const c = isObj(icons && icons.cards) ? icons.cards[appid] : null;
  return Array.isArray(c) ? c : [];
}

/** SCE-kortnavnene i nyeste serie (til foil-sjekken når kortbildene mangler) */
function sceCardNames(sceGame) {
  if (!isObj(sceGame) || !Array.isArray(sceGame.items)) return [];
  const latest = toInt(sceGame.latestSeries);
  return sceGame.items.filter((it) => isObj(it) && it.type === "Card" && (!latest || it.series === latest) && typeof it.name === "string").map((it) => it.name);
}

/** Kortlista (navn og bilder) endrer seg ikke; den hentes på nytt etter så mange dager når SCE har alle prisene */
const LIST_DAYS = 30;
/** Foil-prisene er minst viktige (bare foil-craftet på /profil): tidligst etter så mange dager */
const FOIL_DAYS = 7;

/**
 * Hvilke spill og kanter som skal hentes nå, i rekkefølge: kortliste mangler → vanlige priser mangler → bare foil mangler;
 * innenfor: aldri hentet først, så eldst, så plassen i `order`. Maks `cap` spill.
 * Vanlige kort: når SCE mangler en pris, etter `days`; når bare kortlista mangler, etter LIST_DAYS. Foil etter
 * max(days, FOIL_DAYS).
 * @param {string[]} order appid-er, beste funn først
 * @param {{ badges: any, icons: any, sce: Record<string, any>, games: Record<string, any> }} src
 * @returns {{ a: string, borders: ("normal" | "foil")[], icons: boolean }[]}
 */
function dueCards(order, src, now, days, cap) {
  const rank = new Map(order.map((a, i) => [a, i]));
  const stale = (b, d) => !isObj(b) || !(now - isoMs(b.at) < d * DAY_MS);
  const due = [];
  for (const a of order) {
    const art = artFor(src.badges, src.icons, a).filter((c) => isObj(c) && !c.foil && typeof c.name === "string");
    const sceGame = isObj(src.sce) ? src.sce[a] : null;
    const miss = missingOf({ names: art.map((c) => c.name), sceNames: sceCardNames(sceGame), scePrices: isObj(sceGame) ? sceGame.cardPrices : null });
    const e = isObj(src.games) ? src.games[a] : null;
    const borders = [];
    if ((miss.normal && stale(e && e.normal, days)) || (miss.list && stale(e && e.normal, LIST_DAYS))) borders.push("normal");
    if (miss.foil && stale(e && e.foil, Math.max(days, FOIL_DAYS))) borders.push("foil");
    if (!borders.length) continue;
    const tier = miss.list && borders.includes("normal") ? 0 : borders.includes("normal") ? 1 : 2;
    const times = borders.map((b) => isoMs(e && isObj(e[b]) ? e[b].at : null)).map((t) => (Number.isFinite(t) ? t : -Infinity));
    due.push({ a, borders, icons: miss.list, tier, t: Math.min(...times) });
  }
  due.sort((x, y) => x.tier - y.tier || (x.t === y.t ? 0 : x.t - y.t) || rank.get(x.a) - rank.get(y.a));
  return due.slice(0, Math.max(0, cap)).map(({ a, borders, icons }) => ({ a, borders, icons }));
}

/**
 * Én kants søk inn i spillets post. 0 vanlige kort når posten hadde kort = Steam svarte rart: posten står (null tilbake).
 * Ikoner tas bare med når spillet mangler kortbilder (`withIcons`) eller posten alt hadde dem.
 * @returns {Record<string, any> | null} ny post, eller null = ingen endring
 */
function applyBorder(entry, border, res, at, withIcons) {
  const e = isObj(entry) ? entry : {};
  const old = isObj(e[border]) ? e[border] : null;
  if (border === "normal" && res.cards.length === 0 && old && Array.isArray(old.cards) && old.cards.length > 0) return null;
  const keepIcons = withIcons || (!!old && Array.isArray(old.cards) && old.cards.some((c) => isObj(c) && c.ik));
  const seen = new Set();
  const cards = [];
  for (const c of res.cards) {
    const k = cardKey(c.n);
    if (seen.has(k)) continue;
    seen.add(k);
    cards.push(keepIcons && c.ik ? { n: c.n, p: c.p, ik: c.ik } : { n: c.n, p: c.p });
  }
  cards.sort((x, y) => (x.n < y.n ? -1 : x.n > y.n ? 1 : 0));
  return { ...e, [border]: { at, total: res.total, cards } };
}

/** tellinger til lagringsvakten og loggen */
function countMarket(file) {
  const games = isObj(file && file.games) ? file.games : {};
  let cards = 0;
  let priced = 0;
  for (const e of Object.values(games)) {
    if (!isObj(e)) continue;
    for (const b of ["normal", "foil"]) {
      if (!isObj(e[b]) || !Array.isArray(e[b].cards)) continue;
      cards += e[b].cards.length;
      priced += e[b].cards.filter((c) => isObj(c) && typeof c.p === "number").length;
    }
  }
  return { games: Object.keys(games).length, cards, priced };
}

/**
 * Lagringsvakten: aldri færre spill enn før, og hver post må være gyldig.
 * @returns {string[]} problemene (tom = trygt å skrive)
 */
function writeProblems(before, after) {
  const p = [];
  const b = countMarket(before);
  const a = countMarket(after);
  if (a.games < b.games) p.push(`færre spill (${a.games} mot ${b.games} før)`);
  const games = isObj(after && after.games) ? after.games : {};
  for (const [appid, e] of Object.entries(games)) {
    const bad = (why) => p.push(`${appid}: ${why}`);
    if (!/^\d+$/.test(appid)) {
      bad("appid er ikke et tall");
      continue;
    }
    if (!isObj(e) || (!isObj(e.normal) && !isObj(e.foil))) {
      bad("posten har verken vanlige kort eller foil");
      continue;
    }
    for (const border of ["normal", "foil"]) {
      const x = e[border];
      if (x === undefined) continue;
      if (!isObj(x)) bad(`${border} er ikke et objekt`);
      else if (!Number.isFinite(isoMs(x.at))) bad(`${border}: ugyldig tidspunkt`);
      else if (!Array.isArray(x.cards)) bad(`${border}: kortene er ikke en liste`);
      else if (!(Number.isInteger(x.total) && x.total >= 0)) bad(`${border}: ugyldig total`);
      else
        for (const c of x.cards) {
          if (!isObj(c) || typeof c.n !== "string" || !c.n) bad(`${border}: kort uten navn`);
          else if (!(c.p === null || (typeof c.p === "number" && Number.isFinite(c.p) && c.p > 0 && c.p < 10000))) bad(`${border} «${c.n}»: ugyldig pris`);
          else if (c.ik !== undefined && typeof c.ik !== "string") bad(`${border} «${c.n}»: icon_url er ikke tekst`);
        }
    }
  }
  return p;
}

/** Én linje per spill, sortert på appid (små git-differ) */
function serialize(file) {
  const games = isObj(file.games) ? file.games : {};
  const lines = Object.keys(games)
    .sort((x, y) => Number(x) - Number(y))
    .map((a) => `${JSON.stringify(a)}:${JSON.stringify(games[a])}`);
  return `{"source":${JSON.stringify(SOURCE)},"updatedAt":${JSON.stringify(file.updatedAt || null)},"games":{\n${lines.join(",\n")}\n}}\n`;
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
 *   due: { a: string, borders: ("normal" | "foil")[], icons: boolean }[],
 *   file: { updatedAt?: string | null, games: Record<string, any> }, maxMs: number,
 *   get: (url: string) => Promise<{ status: number, text: string, retryAfter?: string | null }>,
 *   sleep: (ms: number) => Promise<void>, clock: () => number, log?: (msg: string) => void,
 *   save?: (file: { updatedAt: string | null, games: Record<string, any> }) => Promise<void> | void, gapMs?: number,
 * }} o
 */
async function run(o) {
  const log = o.log || (() => {});
  const file = { updatedAt: o.file.updatedAt || null, games: { ...o.file.games } };
  const stats = { due: o.due.length, requests: 0, borders: 0, cards: 0, priced: 0, kept: 0, invalid: 0, throttled: 0, failures: 0 };
  let gap = o.gapMs ?? search.SEARCH_GAP_MS;
  const t0 = o.clock();
  let last = -Infinity;
  let failRow = 0;
  let badRow = 0;
  let stopped = null;
  const touched = new Set();

  /** ett kall med pause før og struping/feil håndtert; undefined = hopp over spillet nå */
  async function call(url) {
    for (;;) {
      const wait = last + gap - o.clock();
      if (wait > 0) await o.sleep(wait);
      if (o.clock() - t0 > o.maxMs) throw new Stop("tid");
      stats.requests++;
      let r = null;
      try {
        r = await o.get(url);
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
        gap = Math.min(gap * 2, MAX_GAP_MS);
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
  const unusable = () => {
    stats.invalid++;
    if (++badRow >= MAX_FAIL_ROW) throw new Stop("svar");
  };

  let savedAt = 0;
  try {
    for (const { a, borders, icons } of o.due) {
      if (o.save && touched.size - savedAt >= CHECKPOINT) {
        savedAt = touched.size;
        file.updatedAt = nowIso(o.clock());
        await o.save(file);
        log(`  ${touched.size}/${o.due.length} spill, ${stats.requests} forespørsler`);
      }
      for (const border of borders) {
        // alle sidene for kanten; en side som feiler = kanten hoppes over denne gangen
        const all = [];
        let total = 0;
        let ok = true;
        for (let page = 0, start = 0; page < MAX_PAGES; page++) {
          const json = await call(searchUrl(a, border, start));
          if (json === undefined) {
            ok = false;
            break;
          }
          const res = parseCardPage(json, a, border, start);
          if (res.status !== "ok") {
            unusable();
            ok = false;
            break;
          }
          badRow = 0;
          total = res.total;
          all.push(...res.cards);
          start += res.pagesize;
          if (res.seen === 0 || start >= res.total) break;
        }
        if (!ok) continue;
        stats.borders++;
        // ikonene trengs bare til kortlista (vanlige kort) for spill uten kortbilder
        const next = applyBorder(file.games[a], border, { total, cards: all }, nowIso(o.clock()), border === "normal" && icons);
        if (!next) {
          stats.kept++;
          continue;
        }
        file.games[a] = next;
        stats.cards += all.length;
        stats.priced += all.filter((c) => c.p !== null).length;
        touched.add(a);
      }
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
const readJson = (p, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
};

async function main() {
  const argv = process.argv.slice(2);
  const cap = numArg(argv, "--cap", 150);
  const days = numArg(argv, "--days", 3);
  const maxMinutes = numArg(argv, "--max-minutes", 20);
  const appidsArg = argAfter(argv, "--appids");
  const appids = appidsArg ? appidsArg.split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)) : null;
  if (appidsArg && !appids.length) throw new Error(`--appids må være appid-er med komma mellom (fikk «${appidsArg}»)`);

  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(__dirname, "..", "data");
  const outPath = path.join(dataDir, "card-market.json");
  const badges = JSON.parse(fs.readFileSync(path.join(dataDir, "badges.json"), "utf8"));
  const order = gameOrder(badges);
  if (order.length < 100) throw new Error(`badges.json har bare ${order.length} spill med pool – rører ikke card-market.json`);
  const sce = readJson(path.join(dataDir, "sce.json"), {});
  const icons = readJson(path.join(dataDir, "icons.json"), {});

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

  const src = { badges, icons, sce, games: before.games };
  // --appids: bare disse, uansett alder (kantene som mangler priser; vanlige kort hvis ingenting mangler)
  const due = appids
    ? appids.map((a) => dueCards([a], { ...src, games: {} }, Date.now(), days, 1)[0] || { a, borders: ["normal"], icons: false })
    : dueCards(order, src, Date.now(), days, cap);
  const tiers = { list: due.filter((d) => d.icons).length };
  const log = (msg) => console.log(msg);
  const c0 = countMarket(before);
  log(
    `Kortpriser fra markedet: ${order.length} spill, ${due.length} på tur (${tiers.list} uten kortliste), ` +
      `${due.reduce((s, d) => s + d.borders.length, 0)} søk minst. I fila fra før: ${c0.games} spill, ${c0.priced} kortpriser. ` +
      (appids ? `Bare ${appids.join(", ")}.` : `Maks ${cap} spill, eldre enn ${days} d, maks ${maxMinutes} min.`),
  );
  const wrong = due.length ? await search.canary(search.steamGet) : null;
  if (wrong) return log(`ADVARSEL: markedssøket virker ikke (${wrong}). Ingen kortpriser hentet; de som finnes, står.`);
  const r = await run({
    due,
    file: before,
    maxMs: maxMinutes * 60000,
    get: search.steamGet,
    sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
    clock: Date.now,
    log,
    save,
    gapMs: search.searchGap(process.env.CARD_MARKET_SLEEP_MS),
  });
  const s = r.stats;
  if (r.touched.length) save(r.file);
  else log("Ingenting endret – fila skrives ikke.");
  log(
    `Ferdig etter ${r.seconds} s og ${s.requests} forespørsler: ${s.borders} kortsøk, ${s.cards} kort (${s.priced} med pris), ` +
      `${s.kept} tomme svar som ikke overskrev noe, ${s.invalid} ubrukelige svar, ${s.failures} nettverksfeil, ${s.throttled} strupinger.`,
  );
  const why = { tid: "tidsgrensen er nådd", strupet: "Steam struper", nett: "for mange nettverksfeil på rad", svar: "for mange ubrukelige svar på rad" };
  if (r.stopped) log(`Stoppet pent (${why[r.stopped] || r.stopped}); det som er hentet er lagret, resten tas neste kjøring.`);
  const c1 = countMarket(r.file);
  log(`I fila: ${c1.games} spill, ${c1.cards} kort, ${c1.priced} med pris.`);
}

module.exports = { FOIL_DAYS, LIST_DAYS, MAX_PAGES, applyBorder, artFor, countMarket, dueCards, parseCardPage, run, sceCardNames, searchUrl, serialize, writeProblems };

// Bare når skriptet kjøres direkte (require() fra testene skal aldri hente noe)
if (require.main === module) {
  main().catch((e) => {
    console.error("Avbrutt:", e.message);
    process.exit(1);
  });
}
