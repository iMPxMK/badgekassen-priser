// Henter to ting som brukes til «i poolen»-sjekken og badge-ikonene, og lagrer dem permanent:
//
//  1) SteamCardExchange-siden per spill (steamcardexchange.net/index.php?gamepage-appid-<appid>):
//     - alle gjenstander med serie, type og sjeldenhet: kort og bakgrunner fra data-gallery-desc
//       ("Series 1 - Animated Background 3 of 3 - Maple Cinnamon"), emoticons fra emoticon-seksjonen (:navn:)
//     - tellingene i toppen («Emoticons: 5», «Backgrounds: 5») som kontroll
//     - badge-ikonene for nivå 1–5 (community_assets/images/items/<appid>/<hash>.png), navnene (badgeNames) og foil-badgen
//       (foilBadge). `--badge-names` henter på nytt bare spill uten navn og rører bare badgefeltene (runde 61: logoen).
//     - filnavnet på originalmotivet per kort (runde 151, `cardArt` { navn: hash }); `--card-art` henter bare det for spill som mangler det
//     → data/sce.json  { appid: { fetched, latestSeries, items: [{series,type,name}], badges: {1:url,…,5:url} } }
//
//  2) Aktivitet per gjenstand i den gode listen fra Steams priceoverview (volume = salg siste døgn):
//     → data/activity.json { hashname: { volume, lowest, checked } }
//
//  3) Runde 68/69 (Min Steam-profil): laveste salgspris PER KORT, vanlig og foil, står på samme SCE-side
//     («Price: $0.30» under hvert kortnavn) → `cardPrices` { navn: { n, f } } + `pricesAt` i sce.json.
//     `npm run sce -- --prices [--cap 400] [--days 3] [--top 100]` henter sidene på nytt for spill i den gode listen der prisene
//     mangler eller er eldre enn --days (eldst først, maks --cap sider). 116s: --top N tar de N øverste spillene i lista først
//     når prisene deres er eldre enn 1 døgn (nattjobben: `--prices --top 100 --gems --cap 400`). Kort SCE ikke har pris på, får Steam-markedets
//     laveste pris fra scripts/fetch-card-market.js (data/card-market.json; regelen i scripts/card-prices.js). Sekkprisen («753-Sack of Gems», priceoverview)
//     og gem-verdien per spill (ajaxgetgoovalueforitemtype: kort, foil-kort og de andre gjenstandene – verdien er lik for
//     alle kort i et spill og lik for alle bakgrunner/emoticons, målt 28.10) → data/gems.json. `--gems [--cap 300]`
//     henter verdier for spill som mangler dem (tre kall per spill, 0,35 s pause).
//
// Kjøres lokalt (Steam blokkerer deler av dette fra GitHub):  npm run sce   (npm run sce -- --refetch = alt på nytt)
// Strengt sekvensielt med pause, checkpoint hvert 25. spill / 50. gjenstand, kan gjenopptas.

const fs = require("fs");
const path = require("path");
const { MAX_THROTTLE, retryAfterS, throttleWaitMs } = require("./steam-search.js");

const root = path.resolve(__dirname, "..");
const badgesPath = path.join(root, "data", "badges.json");
const scePath = path.join(root, "data", "sce.json");
const actPath = path.join(root, "data", "activity.json");
const gemsPath = path.join(root, "data", "gems.json");
const GOO_SLEEP = Number(process.env.GOO_SLEEP_MS || 350);
const argAfter = (flag, dflt) => {
  const i = process.argv.indexOf(flag);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? Number(process.argv[i + 1]) : dflt;
};

const SCE_SLEEP = Number(process.env.SCE_SLEEP_MS || 1200);
const ACT_SLEEP = Number(process.env.ACT_SLEEP_MS || 3000);
const ACT_MAX_AGE_DAYS = Number(process.env.ACT_MAX_AGE_DAYS || 7);
const ONLY = (process.env.SCE_ONLY || "").toLowerCase(); // "sce" | "activity" | ""
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const load = (p, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
};
const save = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj));
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

const { decodeEntities, decode, cap, parseSce } = require("./sce-page.js");

async function get(url, referer) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html,application/json;q=0.9,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9", ...(referer ? { Referer: referer } : {}) } });
  return res;
}

async function runSce(badges, sce) {
  const games = badges.games || {};
  const order = [];
  for (const it of badges.items) if (games[it.appid] && !order.includes(it.appid)) order.push(it.appid);
  for (const a of Object.keys(games)) if (!order.includes(a)) order.push(a);
  // --refetch: hent alle på nytt (f.eks. når parseren har lært å lese en ny seksjon).
  const refetch = process.argv.includes("--refetch");
  // --badges: hent på nytt bare spill som mangler badge-ikoner (parseren leste ikke akamaihd-verten før 7. okt 2026)
  const onlyBadges = process.argv.includes("--badges");
  const onlyNames = process.argv.includes("--badge-names");
  // Spill eldre enn 30 dager hentes på nytt (nye serier dukker opp; pool-check nekter å ekskludere på foreldet side)
  const STALE_MS = 30 * 86400000;
  const todo = order.filter((a) =>
    onlyNames ? sce[a] && sce[a].status === 200 && !sce[a].badgeNames : refetch || !sce[a] || !sce[a].fetched || !sce[a].counts || Date.now() - new Date(sce[a].fetched).getTime() > STALE_MS || (onlyBadges && sce[a].status === 200 && !(sce[a].badges && Object.keys(sce[a].badges).length)),
  );
  console.log(`SCE: ${todo.length} spill mangler (${order.length - todo.length} ferdige fra før).`);
  let n = 0;
  let fails = 0;
  for (const appid of todo) {
    await sleep(SCE_SLEEP);
    let res;
    try {
      res = await get(`https://www.steamcardexchange.net/index.php?gamepage-appid-${appid}`);
    } catch (e) {
      console.log(`  nettverksfeil ${appid}: ${e.message}`);
      fails++;
      if (fails >= 5) throw new Error("for mange nettverksfeil");
      continue;
    }
    if (res.status === 429 || res.status === 403) {
      console.log(`  SCE ${res.status}, venter 5 min`);
      await sleep(300000);
      continue;
    }
    if (!res.ok) {
      sce[appid] = { fetched: nowIso(), status: res.status, items: [], badges: {}, latestSeries: 0 };
      n++;
      continue;
    }
    const html = await res.text();
    const parsed = parseSce(html);
    // --badge-names rører bare badgefeltene (vareliste, tall og dato står, så pool-sjekken ikke endrer seg av dette)
    if (onlyNames) sce[appid] = { ...sce[appid], badges: Object.keys(parsed.badges).length ? parsed.badges : sce[appid].badges, badgeNames: parsed.badgeNames, foilBadge: parsed.foilBadge };
    else sce[appid] = { fetched: nowIso(), status: 200, ...parsed };
    fails = 0;
    n++;
    if (n % 25 === 0) {
      save(scePath, sce);
      console.log(`  SCE ${n}/${todo.length} spill`);
    }
  }
  save(scePath, sce);
  console.log(`SCE ferdig: ${n} spill hentet nå, ${Object.keys(sce).length} totalt.`);
}

const DAY_MS = 86400000;
/**
 * Rekkefølgen kortprisene hentes i (ren funksjon, testet i tests/sce-prices.test.ts).
 * Runde 68: spill i den gode listen uten priser, uten god side, eller med priser eldre enn `days`, eldst først.
 * 116s (runde 116): med `top` > 0 kommer de `top` øverste spillene i lista FØRST (rangert etter beste margin_usd per spill, som
 * nettsidens rang; bare spill med funn, margin > 0) når prisene deres er eldre enn `topDays` (1 døgn) – så kostnaden bak de
 * øverste funnene aldri er et anslag (nettsiden merker kortpriser eldre enn 3 døgn «anslag»). Høyst `cap` spill i alt.
 * @returns {{ todo: string[], top: number }} appid-er i rekkefølge, og hvor mange av dem som kom fra toppen
 */
function pricePlan(items, sce, { cap = 400, days = 3, top = 0, topDays = 1, now = Date.now() } = {}) {
  const order = [];
  const seen = new Set();
  for (const it of items) {
    if (seen.has(it.appid)) continue;
    seen.add(it.appid);
    order.push(it.appid);
  }
  const age = (a) => (sce[a] && sce[a].pricesAt ? now - new Date(sce[a].pricesAt).getTime() : Infinity);
  const bad = (a) => !sce[a] || sce[a].status !== 200;
  let first = [];
  if (top > 0) {
    const best = new Map();
    for (const it of items) {
      const m = typeof it.margin_usd === "number" && Number.isFinite(it.margin_usd) ? it.margin_usd : -Infinity;
      if (!best.has(it.appid) || m > best.get(it.appid)) best.set(it.appid, m);
    }
    first = [...best.entries()]
      .filter(([, m]) => m > 0)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, top)
      .map(([a]) => a)
      .filter((a) => bad(a) || age(a) > topDays * DAY_MS);
  }
  const taken = new Set(first);
  const rest = order.filter((a) => !taken.has(a) && (bad(a) || age(a) > days * DAY_MS)).sort((a, b) => age(b) - age(a));
  const todo = [...first, ...rest].slice(0, cap);
  return { todo, top: Math.min(first.length, todo.length) };
}

/** Runde 68: kortprisene (hele siden på nytt) for spill i den gode listen uten priser eller med priser eldre enn --days.
 *  116s: `--top N` henter først de N øverste spillene i lista når prisene deres er eldre enn 1 døgn (pricePlan over). */
async function runPrices(badges, sce) {
  const cap = argAfter("--cap", 400);
  const days = argAfter("--days", 3);
  const top = argAfter("--top", 0);
  const plan = pricePlan(badges.items, sce, { cap, days, top });
  const todo = plan.todo;
  const order = [...new Set(badges.items.map((it) => it.appid))];
  console.log(`Kortpriser: ${todo.length} av ${order.length} spill hentes på nytt (${top > 0 ? `${plan.top} av topp ${top} eldre enn 1 d, så ` : ""}eldre enn ${days} d, maks ${cap}).`);
  let n = 0;
  let fails = 0;
  let nei = 0;
  for (const appid of todo) {
    await sleep(SCE_SLEEP);
    let res;
    try {
      res = await get(`https://www.steamcardexchange.net/index.php?gamepage-appid-${appid}`);
    } catch (e) {
      console.log(`  nettverksfeil ${appid}: ${e.message}`);
      if (++fails >= 5) throw new Error("for mange nettverksfeil");
      continue;
    }
    if (res.status === 429 || res.status === 403) {
      nei++;
      console.log(`  SCE ${res.status} (${nei}/3)`);
      if (nei >= 3) break;
      await sleep(300000);
      continue;
    }
    if (!res.ok) {
      // Siden er borte: behold det vi har, men ikke spør igjen i dag
      if (sce[appid]) sce[appid].pricesAt = nowIso();
      continue;
    }
    const parsed = parseSce(res.text ? await res.text() : "");
    // Parse-vakt: en side uten kort eller badger overskriver aldri en god post (aldri dårlige data over gode)
    if (!parsed.items.length && sce[appid] && sce[appid].items && sce[appid].items.length) {
      sce[appid].pricesAt = nowIso();
      continue;
    }
    sce[appid] = { fetched: nowIso(), status: 200, ...parsed, pricesAt: nowIso() };
    fails = 0;
    n++;
    if (n % 25 === 0) {
      save(scePath, sce);
      console.log(`  kortpriser ${n}/${todo.length}`);
    }
  }
  save(scePath, sce);
  const withP = order.filter((a) => sce[a] && sce[a].cardPrices && Object.keys(sce[a].cardPrices).length).length;
  console.log(`Kortpriser ferdig: ${n} hentet nå, ${withP} av ${order.length} spill har priser.`);
}

/** Runde 151: spillene i lista (beste margin øverst), så resten av spillene motoren følger. Også rekkefølgen i scripts/kort-motiv.js. */
function artOrder(badges) {
  const best = new Map();
  for (const it of badges.items || []) {
    const m = typeof it.margin_usd === "number" && Number.isFinite(it.margin_usd) ? it.margin_usd : -Infinity;
    if (!best.has(it.appid) || m > best.get(it.appid)) best.set(it.appid, m);
  }
  const order = [...best.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([a]) => a);
  for (const a of Object.keys(badges.games || {})) if (!best.has(a)) order.push(a);
  return order;
}
/** Spill som mangler filnavnene på originalmotivene (`cardArt`) */
const artPlan = (badges, sce, cap = 100) => artOrder(badges).filter((a) => !sce[a] || (sce[a].status === 200 && !sce[a].cardArt)).slice(0, cap);

/** Runde 151: `npm run sce -- --card-art [--cap N]` henter siden bare for spill uten `cardArt` og rører bare det feltet. Trengs ikke i
 *  nattjobben: `--prices` leser de samme sidene og tar filnavnene med. Stopper ved første 429/403 (det som er hentet, er lagret). */
async function runCardArt(badges, sce) {
  const todo = artPlan(badges, sce, argAfter("--cap", 100));
  console.log(`Filnavn på kortmotiver: ${todo.length} spill hentes.`);
  let n = 0;
  let fails = 0;
  for (const appid of todo) {
    await sleep(SCE_SLEEP);
    let res;
    try {
      res = await get(`https://www.steamcardexchange.net/index.php?gamepage-appid-${appid}`);
    } catch (e) {
      console.log(`  nettverksfeil ${appid}: ${e.message}`);
      if (++fails >= 5) break;
      continue;
    }
    if (res.status === 429 || res.status === 403) {
      console.log(`  SCE ${res.status}, stopper`);
      break;
    }
    if (!res.ok) continue;
    const parsed = parseSce(await res.text());
    if (!parsed.items.length) continue;
    sce[appid] = sce[appid] ? { ...sce[appid], cardArt: parsed.cardArt } : { fetched: nowIso(), status: 200, ...parsed };
    fails = 0;
    n++;
    if (n % 25 === 0) save(scePath, sce);
  }
  save(scePath, sce);
  console.log(`Filnavn på kortmotiver ferdig: ${n} spill hentet nå.`);
}

/** Runde 69c: sekkprisen og gem-verdiene per spill (kort, foil-kort, bakgrunner/emoticons). */
async function runGems(badges, sce, gems) {
  const cap = argAfter("--cap", 300);
  const MAX_AGE = 90 * 86400000;
  // Sekken: laveste salgspris nå (markedet, USD). Feiler kallet, står forrige verdi.
  try {
    const res = await get("https://steamcommunity.com/market/priceoverview/?appid=753&currency=1&market_hash_name=753-Sack%20of%20Gems");
    if (res.ok) {
      const j = await res.json();
      const p = Number(String(j.lowest_price || "").replace(/[^\d.]/g, ""));
      if (j.success && p > 0 && p < 10) {
        gems.sack_usd = p;
        gems.sack_at = nowIso();
        console.log(`Sack of Gems: $${p}`);
      }
    } else console.log(`priceoverview (sekk): HTTP ${res.status}`);
  } catch (e) {
    console.log(`priceoverview (sekk): ${e.message}`);
  }
  gems.games = gems.games || {};
  const order = [];
  for (const it of badges.items) if (!order.includes(it.appid)) order.push(it.appid);
  for (const a of Object.keys(badges.games || {})) if (!order.includes(a)) order.push(a);
  const todo = order.filter((a) => !gems.games[a] || !gems.games[a].at || Date.now() - new Date(gems.games[a].at).getTime() > MAX_AGE).slice(0, cap);
  console.log(`Gem-verdier: ${todo.length} spill mangler (${order.length - todo.length} fra før).`);
  let struping = 0;
  let pause = GOO_SLEEP;
  const goo = async (appid, type, border) => {
    await sleep(pause);
    const res = await get(`https://steamcommunity.com/auction/ajaxgetgoovalueforitemtype/?appid=${appid}&item_type=${type}&border_color=${border}`);
    if (res.status === 429 || res.status === 403) {
      if (++struping >= MAX_THROTTLE) return null;
      const ra = retryAfterS(res.headers.get("retry-after"));
      const ms = ra ? ra * 1000 : throttleWaitMs(struping);
      pause = Math.min(pause * 2, 28000);
      console.log(`  Steam struper (${res.status}) på gem-verdi, venter ${Math.round(ms / 1000)} s (${struping}/${MAX_THROTTLE})`);
      await sleep(ms);
      return null;
    }
    if (!res.ok) return null;
    const j = await res.json().catch(() => null);
    return j && j.success ? Number(j.goo_value) : null;
  };
  let n = 0;
  for (const appid of todo) {
    if (struping >= MAX_THROTTLE) {
      console.log("Stoppet: Steam struper.");
      break;
    }
    const cards = (sce[appid] && sce[appid].counts && sce[appid].counts.cards) || (badges.games && badges.games[appid] && badges.games[appid].cards) || 0;
    const card = await goo(appid, 2, 0);
    if (card === null) continue;
    const foil = await goo(appid, 2, 1);
    // Den første gjenstanden etter kortene (bakgrunn eller emoticon); verdien er lik for alle i spillet (målt 28.10)
    const item = cards > 0 ? await goo(appid, cards + 2, 0) : null;
    gems.games[appid] = { card, foil, item, at: nowIso() };
    n++;
    if (n % 25 === 0) {
      save(gemsPath, gems);
      console.log(`  gem-verdier ${n}/${todo.length}`);
    }
  }
  save(gemsPath, gems);
  console.log(`Gem-verdier ferdig: ${n} spill hentet nå, ${Object.keys(gems.games).length} totalt.`);
}

async function runActivity(badges, act) {
  const cutoff = Date.now() - ACT_MAX_AGE_DAYS * 86400000;
  const todo = badges.items.filter((it) => it.margin_usd > 0).filter((it) => !act[it.hashname] || new Date(act[it.hashname].checked).getTime() < cutoff);
  console.log(`Aktivitet: ${todo.length} gjenstander å sjekke.`);
  let n = 0;
  for (const it of todo) {
    await sleep(ACT_SLEEP);
    const url = `https://steamcommunity.com/market/priceoverview/?appid=753&currency=1&market_hash_name=${encodeURIComponent(it.hashname)}`;
    let res;
    try {
      res = await get(url, "https://steamcommunity.com/market/");
    } catch (e) {
      console.log(`  nettverksfeil ${it.hashname}: ${e.message}`);
      continue;
    }
    if (res.status === 429 || res.status === 403) {
      console.log(`  Steam ${res.status}, venter 5 min`);
      await sleep(300000);
      continue;
    }
    let j = null;
    try {
      j = await res.json();
    } catch {
      j = null;
    }
    if (!j || !j.success) {
      act[it.hashname] = { volume: null, lowest: null, checked: nowIso() };
    } else {
      act[it.hashname] = { volume: j.volume ? Number(String(j.volume).replace(/,/g, "")) : 0, lowest: j.lowest_price || null, median: j.median_price || null, checked: nowIso() };
    }
    n++;
    if (n % 50 === 0) {
      save(actPath, act);
      console.log(`  aktivitet ${n}/${todo.length}`);
    }
  }
  save(actPath, act);
  console.log(`Aktivitet ferdig: ${n} sjekket nå, ${Object.keys(act).length} totalt.`);
}

// Runde 120 (Badges-vitrinen): badgene til HELE Steam-katalogen, ikke bare spillene motoren
// følger. `npm run sce -- --catalog [--cap N]` henter SCE-siden for hvert kortsett i public/data/sets.json som verken står i sce.json
// eller i katalogen fra før (billigste sett først), og lagrer bare badgene, navnene, tittelen og antall kort i data/sce-catalog.json –
// ett spill per linje, bildefilene uten vert (CATALOG_HOST + "<appid>/<fil>"; samme bilde som på akamaihd-verten). sce.json står urørt
// (pool-sjekken bruker den). Strengt sekvensielt med SCE_SLEEP mellom sidene, lagrer hvert 25. spill og kan gjenopptas.
const catalogPath = path.join(root, "data", "sce-catalog.json");
const CATALOG_HOST = "https://shared.fastly.steamstatic.com/community_assets/images/items/";
/** Fullt bilde-URL → «<appid>/<fil>» (det som står etter /items/), ellers hele adressen */
const itemPath = (u) => {
  const m = String(u || "").match(/\/images\/items\/(\d+\/[^/?#]+)$/);
  return m ? m[1] : u || null;
};
function catalogEntry(parsed) {
  const b = [1, 2, 3, 4, 5].map((lv) => itemPath(parsed.badges && parsed.badges[lv]));
  const n = [1, 2, 3, 4, 5].map((lv) => (parsed.badgeNames && parsed.badgeNames[lv]) || null);
  return {
    at: nowIso().slice(0, 10),
    st: 200,
    t: parsed.title || null,
    k: (parsed.counts && parsed.counts.cards) || null,
    b,
    n,
    f: parsed.foilBadge && parsed.foilBadge.icon ? itemPath(parsed.foilBadge.icon) : null,
    fn: (parsed.foilBadge && parsed.foilBadge.name) || null,
  };
}
function saveCatalog(cat) {
  const ids = Object.keys(cat).sort((a, b) => Number(a) - Number(b));
  const body = ids.map((a) => `${JSON.stringify(a)}: ${JSON.stringify(cat[a])}`).join(",\n");
  fs.writeFileSync(`${catalogPath}.tmp`, `{"host": ${JSON.stringify(CATALOG_HOST)}, "games": {\n${body}\n}}\n`);
  fs.renameSync(`${catalogPath}.tmp`, catalogPath);
}
async function runCatalog(sce) {
  const setsFile = path.join(root, "public", "data", "sets.json");
  const sets = load(setsFile, null);
  if (!sets || !sets.sets) throw new Error("fant ikke public/data/sets.json (kjør npm run data:build)");
  const cat = (load(catalogPath, { games: {} }).games) || {};
  const price = (a) => (sets.sets[a] && sets.sets[a][1] > 0 ? sets.sets[a][1] : Infinity);
  const todo = Object.keys(sets.sets)
    .filter((a) => !sce[a] && !cat[a])
    .sort((a, b) => price(a) - price(b) || Number(a) - Number(b));
  const capN = argAfter("--cap", Infinity);
  console.log(`SCE-katalog: ${todo.length} spill mangler (${Object.keys(cat).length} i katalogen fra før), tar ${Math.min(capN, todo.length)} nå.`);
  let n = 0, fails = 0, blocked = 0;
  const t0 = Date.now();
  for (let i = 0; i < todo.length && n < capN; i++) {
    const appid = todo[i];
    await sleep(SCE_SLEEP);
    let res;
    try {
      res = await get(`https://www.steamcardexchange.net/index.php?gamepage-appid-${appid}`);
    } catch (e) {
      console.log(`  nettverksfeil ${appid}: ${e.message}`);
      if (++fails >= 5) {
        saveCatalog(cat); // kodegjennomgang 15. des: det som er hentet siden forrige lagring, skal ikke gå tapt
        throw new Error("for mange nettverksfeil på rad");
      }
      await sleep(10000);
      i--;
      continue;
    }
    fails = 0;
    if (res.status === 429 || res.status === 403 || res.status >= 500) {
      // SCE vil ha det roligere: vent og prøv SAMME spill igjen (5, 10, 15 min), gi opp etter tre
      if (++blocked > 3) throw new Error(`SCE svarer ${res.status} etter tre pauser – stopper (kjør igjen senere, den fortsetter)`);
      console.log(`  SCE ${res.status}, venter ${5 * blocked} min`);
      saveCatalog(cat);
      await sleep(300000 * blocked);
      i--;
      continue;
    }
    blocked = 0;
    if (!res.ok) cat[appid] = { at: nowIso().slice(0, 10), st: res.status };
    else cat[appid] = catalogEntry(parseSce(await res.text()));
    n++;
    if (n % 25 === 0) {
      saveCatalog(cat);
      const per = (Date.now() - t0) / n;
      console.log(`  katalog ${n}/${Math.min(capN, todo.length)} (${(per / 1000).toFixed(1)} s per spill, ca. ${Math.round(((Math.min(capN, todo.length) - n) * per) / 60000)} min igjen)`);
    }
  }
  saveCatalog(cat);
  const withBadges = Object.values(cat).filter((c) => c.b && c.b.some(Boolean)).length;
  console.log(`SCE-katalog ferdig: ${n} hentet nå, ${Object.keys(cat).length} i katalogen, ${withBadges} med badgebilder.`);
}

// Bare når skriptet kjøres direkte (require() fra tester skal aldri hente noe)
if (require.main === module) (async () => {
  if (process.argv.includes("--catalog")) {
    await runCatalog(load(scePath, {}));
    return;
  }
  const badges = JSON.parse(fs.readFileSync(badgesPath, "utf8"));
  const sce = load(scePath, {});
  const act = load(actPath, {});
  const prices = process.argv.includes("--prices");
  const gemsMode = process.argv.includes("--gems");
  if (process.argv.includes("--card-art")) {
    await runCardArt(badges, sce);
    return;
  }
  if (prices || gemsMode) {
    // Runde 68/69: bare kortpriser og/eller gem-verdier (nattjobben kjører dette hver natt)
    if (prices) await runPrices(badges, sce);
    if (gemsMode) await runGems(badges, sce, load(gemsPath, {}));
    console.log("Ferdig.");
    return;
  }
  if (ONLY !== "activity") await runSce(badges, sce);
  if (ONLY !== "sce") await runActivity(badges, act);
  console.log("Ferdig.");
})().catch((e) => {
  console.error("Avbrutt:", e.message);
  process.exit(1);
});

module.exports = { artOrder, artPlan, parseSce, pricePlan };
