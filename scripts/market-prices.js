#!/usr/bin/env node
/**
 * Laveste utsalgspris for alle samlekort (vanlige og foil) og boosterpakker på Steam-markedet, hentet samlet: 100 gjenstander per
 * kall i stedet for én (scripts/steam-search.js) → public/data/marked/<skjerv>.json.
 *
 * Inventaret på /profil bruker dem til å vise et anslag for hver gjenstand med en gang (lib/price-bank.ts); den ekte kjøpsordren
 * hentes etterpå, én og én, for søket har ingen kjøpsordrer. Bakgrunner og emoticons er ikke med: motoren har den ekte
 * kjøpsordren deres. Tempoet og grunnen til det står i scripts/steam-search.js. Alt er ca. 1 900 søk, og en utsalgspris som er et par uker
 * gammel, er god nok til et anslag: derfor 14 dager og ca. 300 søk per natt (første gang tar det en uke å fylle).
 *
 * Fila ligger IKKE i Git (7 MB som endrer seg hver natt ville fått repoet til å vokse uten grense). Den publiseres til assets-repoet
 * (scripts/publish-assets.js beholder repoets versjon når en maskin ikke har den), og en maskin uten fila starter med den publiserte.
 *
 *   { v: 1, day: <dager siden 1970>, g: { "<appid>": [<dag spillet ble hentet>, { "<navn uten appid>": <cent>, … }] } }
 *   Skjervet er appid / 10 (uten rest) % 32. Et spill byttes ut helt når alle sidene er lest; ellers står det gamle.
 *
 * Bruk:  node scripts/market-prices.js [--days 14] [--max-minutes 40] [--max-calls 300] [--max-throttle 3] [--appids 908050,211820]
 *   Eldst først, aldri hentet aller først. MARKET_SLEEP_MS kan bare gjøre pausen lengre.
 * Struping, feil på rad og ubrukelige svar stopper pent og lagrer det som er hentet (samme regler som fetch-card-market.js).
 */
"use strict";
const fs = require("fs");
const path = require("path");
const { classify } = require("./fetch-boosters.js");
const { GAMES_MAX, ITEM_CLASS, MAX_THROTTLE, PAGE_MAX, SEARCH_GAP_MS, canary, parseSearch, searchGap, searchUrl, steamGet, throttleWaitMs } = require("./steam-search.js");

const SHARDS = 32;
const DAY_MS = 86400000;
/** spill per søk: jo flere, jo mindre koster den halvfulle siste siden */
const CHUNK = GAMES_MAX;
const CLASSES = [ITEM_CLASS.card, ITEM_CLASS.booster];
const MAX_GAP_MS = 28000;
const MAX_FAIL_ROW = 5;
const FAIL_PAUSE_MS = 10000;
/** andelen av treffene vi må ha sett for at spillene i runden regnes som hele (noe selges mens vi blar) */
const WHOLE = 0.98;
/** lagres underveis etter så mange runder */
const CHECKPOINT = 5;

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const dayOf = (ms) => Math.floor(ms / DAY_MS);
const shardOf = (appid) => Math.floor(Number(appid) / 10) % SHARDS;
const shardName = (i) => `${String(i).padStart(2, "0")}.json`;

/** Hvilke spill som skal hentes nå: aldri hentet først, så eldst; likt → `order` (våre egne spill foran) */
function dueGames(order, games, today, days) {
  const rank = new Map(order.map((a, i) => [a, i]));
  const at = (a) => (Array.isArray(games[a]) ? games[a][0] : -Infinity);
  return order.filter((a) => !(today - at(a) < days)).sort((x, y) => (at(x) === at(y) ? 0 : at(x) - at(y)) || rank.get(x) - rank.get(y));
}

/** Radene fra en hel runde → spillenes nye poster. Et spill uten treff får en tom liste (ingenting til salgs). */
function chunkGames(appids, rows, day) {
  const out = Object.fromEntries(appids.map((a) => [a, [day, {}]]));
  for (const r of rows) {
    const cut = r.h.indexOf("-");
    const g = out[r.h.slice(0, cut)];
    if (g && r.ask !== null) g[1][r.h.slice(cut + 1)] = Math.round(r.ask * 100);
  }
  return out;
}

/** To kopier av samme skjerv → den ferskeste posten for hvert spill (publiseringen fra en maskin med gamle priser, publish-assets.js) */
function newestShard(a, b) {
  if (!isObj(a) || a.v !== 1 || !isObj(a.g)) return b;
  if (!isObj(b) || b.v !== 1 || !isObj(b.g)) return a;
  const g = { ...a.g };
  for (const [appid, post] of Object.entries(b.g)) if (!Array.isArray(g[appid]) || post[0] > g[appid][0]) g[appid] = post;
  return { v: 1, day: Math.max(a.day || 0, b.day || 0), g };
}

const countItems = (games) => Object.values(games).reduce((n, g) => n + (Array.isArray(g) && isObj(g[1]) ? Object.keys(g[1]).length : 0), 0);

/** Lagringsvakten: aldri færre spill, aldri under 90 % av prisene vi hadde, og hver post må være gyldig */
function writeProblems(before, after) {
  const p = [];
  const [b, a] = [Object.keys(before).length, Object.keys(after).length];
  if (a < b) p.push(`færre spill (${a} mot ${b})`);
  const [bi, ai] = [countItems(before), countItems(after)];
  if (ai < bi * 0.9) p.push(`mange færre priser (${ai} mot ${bi})`);
  for (const [appid, g] of Object.entries(after)) {
    if (!/^\d+$/.test(appid) || !Array.isArray(g) || !Number.isInteger(g[0]) || !isObj(g[1])) p.push(`${appid}: ugyldig post`);
    else if (!Object.values(g[1]).every((c) => Number.isInteger(c) && c > 0 && c < 1e8)) p.push(`${appid}: ugyldig pris`);
  }
  return p;
}

/**
 * Selve løkka; klokka, søvnen og hentingen sendes inn (testes med falske svar i tests/price-bank.test.ts).
 * @returns {Promise<{ games: Record<string, any>, stats: Record<string, number>, stopped: string | null, touched: string[] }>}
 */
async function run(o) {
  const log = o.log || (() => {});
  const games = { ...o.games };
  const stats = { due: o.due.length, requests: 0, items: 0, partial: 0, invalid: 0, throttled: 0, failures: 0 };
  const touched = [];
  const t0 = o.clock();
  let gap = o.gapMs ?? SEARCH_GAP_MS;
  let last = -Infinity;
  let failRow = 0;
  let badRow = 0;
  let stopped = null;
  const stop = (why) => {
    stopped = why;
    return null;
  };

  /** ett kall; undefined = runden hoppes over, null = stopp */
  async function call(url) {
    for (;;) {
      const wait = last + gap - o.clock();
      if (wait > 0) await o.sleep(wait);
      if (o.clock() - t0 > o.maxMs) return stop("tid");
      if (stats.requests >= o.maxCalls) return stop("budsjett");
      stats.requests++;
      const r = await o.get(url).catch(() => null);
      last = o.clock();
      const c = classify(r);
      if (c.kind === "json") {
        failRow = 0;
        return c.json;
      }
      if (c.kind === "fail") {
        stats.failures++;
        log(`  ${c.why} (${failRow + 1}/${MAX_FAIL_ROW} på rad)`);
        if (++failRow >= MAX_FAIL_ROW) return stop("nett");
        await o.sleep(FAIL_PAUSE_MS);
        return undefined;
      }
      stats.throttled++;
      const waitMs = c.retryAfter ? c.retryAfter * 1000 : throttleWaitMs(stats.throttled);
      if (stats.throttled >= (o.maxThrottle ?? MAX_THROTTLE) || o.clock() - t0 + waitMs > o.maxMs) return stop("strupet");
      gap = Math.min(gap * 2, MAX_GAP_MS);
      log(`  Steam struper (${r ? r.status : "?"}), venter ${Math.round(waitMs / 1000)} s og senker tempoet (${stats.throttled}/${MAX_THROTTLE})`);
      await o.sleep(waitMs);
      last = o.clock();
    }
  }

  let rounds = 0;
  for (let i = 0; i < o.due.length && !stopped; i += CHUNK) {
    const appids = o.due.slice(i, i + CHUNK);
    const rows = new Map();
    let total = 0;
    let whole = false;
    for (let start = 0; ; ) {
      const json = await call(searchUrl({ appids, itemClass: CLASSES, start }));
      if (!json) break;
      const p = parseSearch(json, start);
      if (p.status !== "ok") {
        stats.invalid++;
        if (++badRow >= MAX_FAIL_ROW) stop("svar");
        break;
      }
      badRow = 0;
      total = p.total;
      for (const r of p.rows) rows.set(r.h, r);
      start += p.seen;
      if (p.seen < PAGE_MAX || start >= total) {
        whole = rows.size >= total * WHOLE;
        break;
      }
    }
    if (!whole) {
      stats.partial++;
      continue;
    }
    Object.assign(games, chunkGames(appids, [...rows.values()], dayOf(o.clock())));
    touched.push(...appids);
    stats.items += rows.size;
    if (o.save && ++rounds % CHECKPOINT === 0) {
      o.save(games, touched);
      log(`  ${touched.length}/${o.due.length} spill, ${stats.items} priser, ${stats.requests} kall, ${Math.round((o.clock() - t0) / 1000)} s`);
    }
  }
  return { games, stats, stopped, touched };
}

/* ---------- Kommandolinja ---------- */

const root = path.resolve(__dirname, "..");
const dataDir = path.join(root, "public", "data");
const dir = path.join(dataDir, "marked");
const ASSETS = "https://impxmk.github.io/badgekassen-assets/data";

async function published(name) {
  const res = await fetch(`${ASSETS}/${name}`, { signal: AbortSignal.timeout(60000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

/** Skjervene fra disken; mangler de, fra den publiserte siden (første gang på en ny maskin) */
async function load() {
  const games = {};
  for (let i = 0; i < SHARDS; i++) {
    const file = path.join(dir, shardName(i));
    const j = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : await published(`marked/${shardName(i)}`);
    if (j && isObj(j.g)) Object.assign(games, j.g);
  }
  return games;
}

function save(before, games) {
  const problems = writeProblems(before, games);
  if (problems.length) throw new Error(`lagringen nektes: ${problems.slice(0, 5).join("; ")}`);
  fs.mkdirSync(dir, { recursive: true });
  const shards = Array.from({ length: SHARDS }, () => ({}));
  for (const a of Object.keys(games).sort((x, y) => Number(x) - Number(y))) shards[shardOf(a)][a] = games[a];
  const day = dayOf(Date.now());
  shards.forEach((g, i) => {
    const file = path.join(dir, shardName(i));
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ v: 1, day, g }));
    fs.renameSync(`${file}.tmp`, file);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const num = (flag, dflt) => {
    const v = arg(flag);
    if (v === undefined) return dflt;
    if (!(Number(v) >= 0)) throw new Error(`${flag} må være et tall (fikk «${v}»)`);
    return Number(v);
  };
  const days = num("--days", 14);
  const maxMinutes = num("--max-minutes", 40);
  const maxCalls = num("--max-calls", 300);

  const before = await load();
  const setsFile = path.join(dataDir, "sets.json");
  const sets = fs.existsSync(setsFile) ? JSON.parse(fs.readFileSync(setsFile, "utf8")) : await published("sets.json");
  const ours = Object.keys(JSON.parse(fs.readFileSync(path.join(root, "data", "badges.json"), "utf8")).games || {});
  const order = [...new Set([...ours, ...Object.keys((sets && sets.sets) || {})])].filter((a) => /^\d+$/.test(a));
  if (order.length < 5000) throw new Error(`bare ${order.length} spill med samlekort – noe er galt med sets.json`);
  const only = arg("--appids");
  const due = only ? only.split(",").filter((a) => /^\d+$/.test(a)) : dueGames(order, before, dayOf(Date.now()), days);
  console.log(`Markedets utsalgspriser: ${order.length} spill, ${due.length} på tur (eldre enn ${days} d). Fra før: ${countItems(before)} priser i ${Object.keys(before).length} spill. Høyst ${maxCalls} kall og ${maxMinutes} min.`);
  if (!due.length) return;
  const wrong = await canary(steamGet);
  if (wrong) {
    console.log(`ADVARSEL: markedssøket virker ikke (${wrong}). Ingen priser hentet; de som finnes, står.`);
    return;
  }
  const r = await run({
    due,
    games: before,
    maxMs: maxMinutes * 60000,
    maxCalls,
    maxThrottle: num("--max-throttle", MAX_THROTTLE),
    gapMs: searchGap(process.env.MARKET_SLEEP_MS),
    get: steamGet,
    sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
    clock: Date.now,
    log: console.log,
    save: (games) => save(before, games),
  });
  if (r.touched.length) save(before, r.games);
  const s = r.stats;
  const why = { tid: "tidsgrensen er nådd", budsjett: "kallbudsjettet er brukt", strupet: "Steam struper", nett: "for mange nettfeil på rad", svar: "for mange ubrukelige svar på rad" };
  console.log(`Ferdig: ${r.touched.length} spill og ${s.items} priser på ${s.requests} kall (${s.partial} runder ikke hele, ${s.invalid} ubrukelige svar, ${s.failures} nettfeil, ${s.throttled} strupinger).${r.stopped ? ` Stoppet: ${why[r.stopped]}.` : ""}`);
  console.log(`I alt: ${countItems(r.games)} priser i ${Object.keys(r.games).length} spill.`);
}

module.exports = { CHUNK, SHARDS, chunkGames, countItems, dueGames, newestShard, run, shardName, shardOf, writeProblems };

if (require.main === module) {
  main().catch((e) => {
    console.error("Avbrutt:", e.message);
    process.exit(1);
  });
}
