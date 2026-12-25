#!/usr/bin/env node
/**
 * Runde 132a «Billigste badges»: henter kortene og ordreboka for de billigste kortsettene. Strengt sekvensielt med pause, og lang pause ved struping. Gratis.
 *
 *   node scripts/billigste.js                      → kortlister for spill som mangler, så ordrebøker (eldst først) til budsjettet
 *   … --budget 1500                               → høyst så mange ordrebok-kall (standard 1500)
 *   … --max-minutes 45                            → start ingen nye kall etter så mange minutter (standard 60)
 *   … --meta-only / --books-only                  → bare kortlistene / bare ordrebøkene
 *   … --top 300                                   → kandidater per valg (standard 300: de billigste settene hos steam.tools)
 *
 * Inn:  public/data/sets.json (settpris, antall kort, foilpris – skrevet av build-data), data/badges.json (kursen).
 *       Kortene (navn, markedsnavn, bilde, SCE-pris) og badgene leses fra spillets side hos SteamCardExchange (Steams
 *       markedssøk svarer «Page Not Found» fra 15. des 2026); cardsAndBadges i scripts/sce-page.js (felles med /api/billigste/kort).
 * Ut:   data/billigste-kort.json – appid → { at, n: [[navn, markedsnavn, icon_url, sce-pris]…], f: [[navn, markedsnavn, null,
 *       sce-pris]…], bi, bn, bf } (kortene og badgene; hentes på nytt etter 30 dager)
 *       data/billigste-bok.json – markedsnavn → { at, b, nb, s, ns, sl: [[pris, antall]…≤5] } (USD; det kjøperen betaler)
 * Selve billigste.json lages av build-data (lib/billigste-data.ts) fra disse filene, uten nett.
 *
 * Kandidatene: de `--top` billigste settene for nivå 1 (= nivå 1–5) og for foil (sets.json). Ordrebøkene hentes i rekkefølge:
 * aldri hentet først (billigste spill først), så de eldste; en bok yngre enn 20 t hoppes over.
 * SteamCardExchange: SCE_SLEEP_MS mellom sidene (som fetch-sce.js). Steam-struping (429/403/HTML): vent 90 s → 5 min → 15 min, gi opp etter tre på rad. Nettverksfeil: 10 s, stopp etter fem på rad.
 */
const fs = require("fs");
const path = require("path");
const { cardsAndBadges } = require("./sce-page.js");
const { retryAfterS } = require("./steam-search.js");

const root = path.resolve(__dirname, "..");
const P = {
  sets: path.join(root, "public", "data", "sets.json"),
  badges: path.join(root, "data", "badges.json"),
  sce: path.join(root, "data", "sce.json"),
  kort: path.join(root, "data", "billigste-kort.json"),
  bok: path.join(root, "data", "billigste-bok.json"),
};
const arg = (flag, dflt) => {
  const i = process.argv.indexOf(flag);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? Number(process.argv[i + 1]) : dflt;
};
const has = (f) => process.argv.includes(f);
const BUDGET = arg("--budget", 1500);
const MAX_MIN = arg("--max-minutes", 60);
const TOP = arg("--top", 300);
let bookMs = Math.max(1200, Number(process.env.BOOK_SLEEP_MS) || 1200); // dobles når Steam struper
const FRESH_MS = 20 * 3600_000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const t0 = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timeUp = () => Date.now() - t0 > MAX_MIN * 60_000;
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const r4 = (v) => Math.round(v * 10000) / 10000;

function readJson(p, dflt) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return dflt;
  }
}
/** Én nøkkel per linje (små git-endringer), skrevet atomisk */
function writeLines(p, obj) {
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const body = keys.map((k) => `${JSON.stringify(k)}: ${JSON.stringify(obj[k])}`).join(",\n");
  fs.writeFileSync(p + ".tmp", `{\n${body}\n}\n`);
  fs.renameSync(p + ".tmp", p);
}

/** Kandidatene: de billigste settene for nivå 1 og for foil, billigste først (unionen, rangert etter beste plass) */
function candidates(sets) {
  const rows = Object.entries(sets).filter(([, s]) => s && s[0]);
  const by = (i) =>
    rows
      .filter(([, s]) => s[i] && s[i] > 0)
      .sort((a, b) => a[1][i] - b[1][i])
      .slice(0, TOP)
      .map(([a]) => a);
  const normal = by(1);
  const foil = by(3);
  const rank = new Map();
  normal.forEach((a, i) => rank.set(a, Math.min(rank.get(a) ?? 1e9, i)));
  foil.forEach((a, i) => rank.set(a, Math.min(rank.get(a) ?? 1e9, i)));
  return { order: [...rank.keys()].sort((a, b) => rank.get(a) - rank.get(b)), normal: new Set(normal), foil: new Set(foil) };
}

// ── Steam ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
let strikes = 0;
let netFails = 0;
const WAITS = [90_000, 300_000, 900_000];
class GiveUp extends Error {}

/** Én GET med strupingsregelen; null = svaret er ubrukelig (ikke struping) */
async function steamJson(url, referer) {
  for (;;) {
    let res;
    try {
      res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json, text/javascript, */*; q=0.01", Referer: referer, "X-Requested-With": "XMLHttpRequest" }, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      netFails++;
      console.log(`  nettverksfeil (${netFails}/5): ${e.message}`);
      if (netFails >= 5) throw new GiveUp("fem nettverksfeil på rad");
      await sleep(10_000);
      continue;
    }
    netFails = 0;
    const text = res.status === 429 || res.status === 403 ? "" : await res.text();
    const throttled = res.status === 429 || res.status === 403 || text.trim().startsWith("<");
    if (throttled) {
      if (strikes >= WAITS.length) throw new GiveUp(`Steam struper (${res.status})`);
      const ra = retryAfterS(res.headers.get("retry-after"));
      const wait = ra ? ra * 1000 : WAITS[strikes];
      strikes++;
      bookMs = Math.min(bookMs * 2, 28_000);
      if (Date.now() - t0 + wait > MAX_MIN * 60_000) throw new GiveUp(`Steam struper (${res.status})`);
      console.log(`  ${res.status} fra Steam, venter ${Math.round(wait / 1000)} s (${strikes}/${WAITS.length})`);
      await sleep(wait);
      continue;
    }
    strikes = 0;
    if (!res.ok) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
}

const SCE_MS = Math.max(1200, Number(process.env.SCE_SLEEP_MS) || 1200);
/** nei fra SteamCardExchange; etter tre hentes ingen flere kortlister */
let sceNei = 0;
/** Kortene og badgene i ett spill fra SteamCardExchange; null = siden kunne ikke leses */
async function fetchCards(appid) {
  await sleep(SCE_MS);
  let res;
  try {
    res = await fetch(`https://www.steamcardexchange.net/index.php?gamepage-appid-${appid}`, { headers: { "User-Agent": UA, Accept: "text/html", "Accept-Language": "en-US,en;q=0.9" }, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    netFails++;
    if (netFails >= 5) throw new GiveUp("fem nettverksfeil på rad");
    return null;
  }
  netFails = 0;
  if (res.status === 429 || res.status === 403) {
    sceNei++;
    console.log(`  SteamCardExchange ${res.status} (${sceNei}/3)`);
    if (sceNei < 3) await sleep(300_000);
    return null;
  }
  if (!res.ok) return { at: nowIso(), n: [], f: [], miss: res.status };
  return { at: nowIso(), ...cardsAndBadges(await res.text(), appid) };
}

/** Ordreboka for ett kort → USD (eCurrency 1 USD, 9 NOK, 3 EUR) */
async function fetchBook(h, rates) {
  const qp = encodeURIComponent(JSON.stringify([753, h]));
  const j = await steamJson(`https://steamcommunity.com/market/orderbook?q=Load&qp=${qp}`, "https://steamcommunity.com/market/");
  const d = j?.data?.data ?? (j?.data?.eCurrency !== undefined ? j.data : j?.eCurrency !== undefined ? j : null);
  if (!d) return null;
  const code = Number(d.eCurrency);
  const per = code === 1 ? 1 : code === 9 ? rates.USDNOK : code === 3 && rates.EURNOK ? rates.USDNOK / rates.EURNOK : null;
  if (!per) return null;
  const usd = (c) => (Number(c) > 0 ? r4(Number(c) / 100 / per) : null);
  const lv = (raw) => {
    const a = Array.isArray(raw) ? raw : [];
    const out = [];
    for (let k = 0; k + 1 < a.length && out.length < 5; k += 2) {
      const p = usd(a[k]);
      const q = Number(a[k + 1]);
      if (p !== null && q > 0) out.push([p, q]);
    }
    return out;
  };
  return { at: nowIso(), b: usd(d.amtMaxBuyOrder), nb: Math.max(0, Number(d.cBuyOrders) || 0), s: usd(d.amtMinSellOrder), ns: Math.max(0, Number(d.cSellOrders) || 0), sl: lv(d.rgCompactSellOrders) };
}

// ── Kjøringen ──────────────────────────────────────────────────────────────────────────────────────────────────────────
(async () => {
  const sets = readJson(P.sets, null)?.sets;
  if (!sets) {
    console.log("billigste: public/data/sets.json mangler (kjør npm run data:build først)");
    process.exit(1);
  }
  const rates = readJson(P.badges, {})?.rates || {};
  if (!(rates.USDNOK > 0)) {
    console.log("billigste: mangler kurs i data/badges.json");
    process.exit(1);
  }
  const kort = readJson(P.kort, {});
  const bok = readJson(P.bok, {});
  const { order, normal, foil } = candidates(sets);
  console.log(`billigste: ${order.length} kandidater (${normal.size} vanlige, ${foil.size} foil), ${Object.keys(kort).length} med kortliste, ${Object.keys(bok).length} ordrebøker fra før`);
  let calls = 0;
  try {
    // 1) kortlistene som mangler (eller er ufullstendige og over en uke gamle)
    if (!has("--books-only")) {
      // mangler, eller over 30 dager gammel (nye serier), eller ufullstendig og over en uke gammel
      const want = (a) => {
        const k = kort[a];
        if (!k) return true;
        const age = Date.now() - Date.parse(k.at);
        const short = (k.n?.length || 0) < (sets[a]?.[2] || 0);
        return age > 30 * 86400_000 || (short && age > 7 * 86400_000);
      };
      const todo = order.filter(want);
      console.log(`billigste: ${todo.length} spill mangler kortliste`);
      let n = 0;
      for (const a of todo) {
        if (timeUp() || sceNei >= 3) break;
        const c = await fetchCards(a);
        calls++;
        if (c) kort[a] = c;
        if (++n % 20 === 0) {
          writeLines(P.kort, kort);
          console.log(`  kortlister ${n}/${todo.length}`);
        }
      }
      writeLines(P.kort, kort);
    }
    // 2) ordrebøkene: aldri hentet først (billigste spill først), så de eldste
    if (!has("--meta-only")) {
      const queue = [];
      order.forEach((a, rank) => {
        const k = kort[a];
        if (!k) return;
        const list = [...(normal.has(a) ? k.n : []), ...(foil.has(a) ? k.f : [])];
        for (const [, h] of list) queue.push({ h, rank, at: bok[h]?.at ? Date.parse(bok[h].at) : 0 });
      });
      const due = queue.filter((q) => Date.now() - q.at > FRESH_MS).sort((x, y) => (x.at === 0) === (y.at === 0) ? (x.at === 0 ? x.rank - y.rank : x.at - y.at) : x.at === 0 ? -1 : 1);
      console.log(`billigste: ${due.length} av ${queue.length} ordrebøker skal hentes (budsjett ${BUDGET})`);
      let n = 0;
      for (const q of due) {
        if (n >= BUDGET || timeUp()) break;
        await sleep(bookMs);
        const b = await fetchBook(q.h, rates);
        calls++;
        n++;
        if (b) bok[q.h] = b;
        if (n % 50 === 0) {
          writeLines(P.bok, bok);
          console.log(`  ordrebøker ${n}/${Math.min(BUDGET, due.length)} (${Math.round((Date.now() - t0) / 60000)} min)`);
        }
      }
      writeLines(P.bok, bok);
    }
  } catch (e) {
    writeLines(P.kort, kort);
    writeLines(P.bok, bok);
    if (!(e instanceof GiveUp)) throw e;
    console.log(`billigste: stoppet (${e.message}); det som ble hentet, er lagret`);
  }
  console.log(`billigste: ferdig, ${calls} kall til Steam på ${Math.round((Date.now() - t0) / 60000)} min`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
