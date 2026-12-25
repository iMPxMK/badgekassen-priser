/**
 * Kortpriser per kort (laveste salgspris, USD) fra to kilder, ÉN regel for hele datalaget (18. nov 2026):
 *
 *   1. SteamCardExchange (data/sce.json `cardPrices`, `npm run sce -- --prices`) – vinner når den har en pris. Vakt (runde 107,
 *      Design): er SCE-prisen over 10 × markedets laveste salgspris for samme kort og kant, brukes markedets pris (`guard` i
 *      svaret, så nattjobben kan logge kortet). Har markedet ingen salg, gjelder SCE.
 *   2. Steam-markedet (data/card-market.json, scripts/fetch-card-market.js i nattjobben) – fyller BARE hull: kort SCE ikke
 *      har pris på (navn som ikke finnes der, eller spill der markedets kortliste mangler). Samme betydning som SCE-prisen
 *      (laveste utsalgspris inkludert gebyr, det en kjøper betaler), så nettsiden viser den på samme måte.
 *
 * Kortlista selv (navn og bilder) kommer fra Steams markedssøk (icons.json / motorens cards_art). Mangler den, brukes
 * markedets kortliste herfra når den er hel (marketCardList / marketCardsArt) – på /profil og i pool-filas `cards_art`
 * (runde 103 punkt 3: detaljens kortvifte, simulatoren og logoen), aldri hentet ved besøk. Runde 107: mangler markedets
 * liste også, brukes SCEs kortnavn (sceCardsArt) med plassholderbilder (icon "") i pool-fila, til nattjobben har bildene.
 *
 * Brukes av scripts/split-games.js (pool-filenes `cards_art[].p` og `prices_at`), lib/data.ts (profileIndex → profil.json:
 * `p`/`pf` per kort, og kortlista fra markedet når Steams kortbilder mangler) og scripts/fetch-card-market.js (hvilke spill
 * som mangler priser). Rene funksjoner, ingen I/O. Tester: tests/card-prices.test.ts (npm run test:ts).
 *
 * data/card-market.json:
 *   { source, updatedAt, games: { "<appid>": { normal?: Border, foil?: Border } } }
 *   Border = { at: ISO-tid for søket, total: Steams total_count, cards: [{ n: navnet på markedet uten «<appid>-», p: USD | null, ik? }] }
 *   `ik` (icon_url) lagres bare for spill uten kortbilder fra før (kortlista til /profil).
 */
"use strict";

/** Kortnavn som nøkkel på tvers av kilder: uten «(Trading Card)», små bokstaver, rette apostrofer, ett mellomrom. «/» blir
 *  «-»: markedets navn kan ikke ha skråstrek («Xu / Sue» hos SCE er «Xu - Sue» på markedet, «Big SISTER 1/3» er «1-3»). */
function cardKey(name) {
  return String(name == null ? "" : name)
    .replace(/\s*\(Trading Card\)\s*$/i, "")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s*\/\s*/g, (m) => (/\s/.test(m) ? " - " : "-"))
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Foil-kortene heter «Navn (Foil)» eller «Navn (Foil Trading Card)» på markedet; prisene står under navnet uten */
const FOIL_SUFFIX = /\s*\((?:Foil|Foil Trading Card)\)\s*$/i;
const baseName = (name) => String(name == null ? "" : name).replace(FOIL_SUFFIX, "");
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const okPrice = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Runde 107 (Design): over så mange ganger markedets laveste salgspris regnes en SCE-pris som feil (Sakura Knight 2 «Cheers»:
 *  5,09 $ hos SCE mot 0,08 $ på markedet), og markedets pris brukes. */
const SCE_GUARD_X = 10;
/** 21. nov 2026: har markedet ingen pris på kortet, sjekkes SCE-prisen mot settprisen (steam.tools, hele settet): ett kort kan
 *  ikke være verdt mer enn hele settet, og over så mange ganger settprisen er SCE-prisen nesten sikkert foreldet eller feillest
 *  (Make America Great Again «Trump's Chopper»: 139 $ hos SCE mot 1,09 $ for hele settet). Da regnes kortet som uten pris. */
const SCE_SET_GUARD_X = 3;

/** Markedets kort for ett spill → nøkkel → { n?: {p, at}, f?: {p, at} } (bare kort med pris) */
function marketIndex(entry) {
  const out = new Map();
  if (!isObj(entry)) return out;
  for (const border of ["normal", "foil"]) {
    const b = entry[border];
    if (!isObj(b) || !Array.isArray(b.cards) || typeof b.at !== "string") continue;
    for (const c of b.cards) {
      if (!isObj(c) || typeof c.n !== "string" || !okPrice(c.p)) continue;
      const key = cardKey(baseName(c.n));
      const slot = out.get(key) || {};
      slot[border === "foil" ? "f" : "n"] = { p: c.p, at: b.at };
      out.set(key, slot);
    }
  }
  return out;
}

/**
 * Oppslag for ett spill: (kortnavn, foil) → { p, src, at }. SCE vinner; markedet fyller bare hull.
 * Kortnavnet kan være markedets (med «(Trading Card)», «(Foil)», «(Foil Trading Card)») eller SCEs.
 * @param {Record<string, { n?: number, f?: number }> | null | undefined} scePrices sce.json `cardPrices` for spillet
 * @param {unknown} marketEntry card-market.json `games[appid]`
 * @param {Record<string, string> | null | undefined} [cardHash] sce.json `cardHash` (SCE-navn → markedets hashname uten «<appid>-»)
 * @param {{ n?: number | null, f?: number | null } | null | undefined} [setUsd] settprisen for hele settet (vanlig / foil), til
 *   reservevakten når markedet ikke har kortet (SCE_SET_GUARD_X)
 * @returns {(name: string, foil?: boolean) => { p: number | null, src: "sce" | "marked" | null, at: string | null, guard?: { sce: number, market: number } }}
 *   `guard` står når SCE-prisen ble forkastet av vakten (SCE over SCE_GUARD_X × markedets pris)
 */
function cardPriceLookup(scePrices, marketEntry, cardHash, setUsd) {
  const sce = isObj(scePrices) ? scePrices : {};
  const byKey = new Map(Object.entries(sce).map(([k, v]) => [cardKey(k), v]));
  // 21. nov: SCEs prisnøkkel er visningsnavnet; markedets hashname for samme kort (sce.json `cardHash`) finner den også
  if (isObj(cardHash)) for (const [k, h] of Object.entries(cardHash)) if (typeof h === "string" && sce[k] && !byKey.has(cardKey(h))) byKey.set(cardKey(h), sce[k]);
  const market = marketIndex(marketEntry);
  return (name, foil = false) => {
    const base = baseName(name);
    const key = cardKey(base);
    const s = (isObj(sce[base]) && sce[base]) || byKey.get(key);
    const sv = isObj(s) ? (foil ? s.f : s.n) : undefined;
    const m = market.get(key);
    const mv = m && (foil ? m.f : m.n);
    if (okPrice(sv)) {
      if (mv && sv > SCE_GUARD_X * mv.p) return { p: mv.p, src: "marked", at: mv.at, guard: { sce: sv, market: mv.p } };
      const set = isObj(setUsd) ? (foil ? setUsd.f : setUsd.n) : null;
      if (!mv && okPrice(set) && sv > SCE_SET_GUARD_X * set) return { p: null, src: null, at: null, guard: { sce: sv, set } };
      return { p: sv, src: "sce", at: null };
    }
    if (mv) return { p: mv.p, src: "marked", at: mv.at };
    return { p: null, src: null, at: null };
  };
}

/**
 * Kortlista fra markedet (vanlige kort) for et spill uten kortbilder fra Steams markedssøk (icons.json / motoren), til
 * /profil. Bare når lista er HEL: like mange kort som settet har (`expected`) og som Steam sa fantes (total). En halv liste
 * ville blandet kort og inventar i regningen (candidatesFor i lib/profile-calc.ts), så da brukes ingen.
 * @returns {{ name: string, icon: string | null }[]}
 */
function marketCardList(marketEntry, expected) {
  const b = isObj(marketEntry) ? marketEntry.normal : null;
  if (!isObj(b) || !Array.isArray(b.cards) || !(expected > 0)) return [];
  const cards = b.cards.filter((c) => isObj(c) && typeof c.n === "string" && c.n && !FOIL_SUFFIX.test(c.n));
  if (cards.length !== expected || b.total !== cards.length) return [];
  if (new Set(cards.map((c) => cardKey(c.n))).size !== cards.length) return [];
  return cards.map((c) => ({ name: c.n, icon: typeof c.ik === "string" && c.ik ? c.ik : null }));
}

/** Foil-kortets navn på markedet for et vanlig kort, etter Steams faste regel: «X (Trading Card)» → «X (Foil Trading Card)»,
 *  ellers «X (Foil)». Sjekket 18. nov 2026 mot alle 12 741 kortpar i icons.json og motorens cards_art: ingen avvik. Et navn
 *  som alt er et foil-navn, står som det er. */
function foilNameOf(name) {
  const n = String(name == null ? "" : name).trim();
  if (FOIL_SUFFIX.test(n)) return n;
  return /\s*\(Trading Card\)\s*$/i.test(n) ? n.replace(/\s*\(Trading Card\)\s*$/i, " (Foil Trading Card)") : `${n} (Foil)`;
}

/** Det vanlige kortets navn for et foil-navn (motsatt av foilNameOf): «X (Foil Trading Card)» → «X (Trading Card)», «X (Foil)» → «X» */
function normalNameOf(name) {
  const n = String(name == null ? "" : name).trim();
  if (/\s*\(Foil Trading Card\)\s*$/i.test(n)) return n.replace(/\s*\(Foil Trading Card\)\s*$/i, " (Trading Card)");
  return n.replace(/\s*\(Foil\)\s*$/i, "");
}

/**
 * Runde 103 punkt 3 (Design): kortbildene til pool-fila (samme form som `cards_art`) fra Steam-markedet, for spill uten
 * kortbilder fra Steams markedssøk (icons.json / motoren). Samme regel som /profil: bare når markedets kortliste er HEL
 * (marketCardList), ellers ingenting. Vanlige kort med bildet fra markedet (`ik`), og ett foil-kort per vanlig kort: navnet
 * fra markedets foil-søk når kortet står der, ellers Steams faste navneregel (foilNameOf); bildet er foil-bildet når det er
 * kjent, ellers det vanlige (som kortvifta selv gjør på foil-rader uten foil-bilder). Prisene legges på etterpå med
 * cardPriceLookup (SCE vinner), så denne har ingen priser. Mangler et bilde, er `icon` "" (Art viser plassholderen).
 * @param {unknown} marketEntry card-market.json `games[appid]`
 * @param {number} expected kortantallet i settet (SCE «Cards: N», ellers steam.tools)
 * @returns {{ name: string, icon: string, foil: boolean }[]}
 */
function marketCardsArt(marketEntry, expected) {
  const normal = marketCardList(marketEntry, expected);
  if (!normal.length) return [];
  const foilBy = new Map();
  const fb = isObj(marketEntry) ? marketEntry.foil : null;
  if (isObj(fb) && Array.isArray(fb.cards)) {
    for (const c of fb.cards) if (isObj(c) && typeof c.n === "string" && c.n) foilBy.set(cardKey(baseName(c.n)), c);
  }
  const out = normal.map((c) => ({ name: c.name, icon: c.icon || "", foil: false }));
  for (const c of normal) {
    const f = foilBy.get(cardKey(c.name));
    const fik = f && typeof f.ik === "string" && f.ik ? f.ik : null;
    out.push({ name: f && FOIL_SUFFIX.test(f.n) ? f.n : foilNameOf(c.name), icon: fik || c.icon || "", foil: true });
  }
  return out;
}

/**
 * Runde 107 (Design, svar på 103.3): kortlista fra SCEs kortnavn (sce.json `cardPrices`, i sidens rekkefølge) når verken
 * Steams kortbilder eller markedets liste finnes. Bare når lista er HEL (like mange unike kort som SCE «Cards: N»). Bildene er
 * plassholdere (icon "" = Art tegner gradienten, ingen forespørsel) til nattjobben har hentet dem; prisene legges på etterpå
 * med cardPriceLookup. Ett foil-kort per vanlig kort, med Steams faste navneregel (foilNameOf).
 * 21. nov (kodegjennomgangen): SCEs visningsnavn er ikke alltid Steams hashname (ca. hvert fjerde spill: «(Trading Card)»
 * mangler, «/» mot «-», mellomrom), så slike navn kan ikke brukes i kjøpslenker. Har sce.json markedets hashname for HVERT kort
 * (`cardHash`, fra lenkene på SCE-siden), brukes de i stedet (sceHashOf), og lista kan kjøpes som den er.
 * @param {Record<string, unknown> | null | undefined} scePrices
 * @param {number | null | undefined} expected SCE «Cards: N»
 * @param {Record<string, string> | null | undefined} [cardHash] sce.json `cardHash`
 * @returns {{ name: string, icon: string, foil: boolean }[]}
 */
function sceCardsArt(scePrices, expected, cardHash) {
  if (!isObj(scePrices) || !(typeof expected === "number" && expected > 0)) return [];
  const names = Object.keys(scePrices).filter((n) => typeof n === "string" && n.trim());
  if (names.length !== expected || new Set(names.map((n) => cardKey(n))).size !== names.length) return [];
  const hash = sceHashOf(names, cardHash);
  const shown = hash ? names.map((n) => hash[n]) : names;
  return [...shown.map((n) => ({ name: n, icon: "", foil: false })), ...shown.map((n) => ({ name: foilNameOf(n), icon: "", foil: true }))];
}

/** Markedets hashname for hvert av SCE-navnene, eller null når ett mangler eller to blir like (da gjelder SCE-navnene) */
function sceHashOf(names, cardHash) {
  if (!isObj(cardHash) || !names.length) return null;
  const out = {};
  for (const n of names) {
    const h = cardHash[n];
    if (typeof h !== "string" || !h.trim() || FOIL_SUFFIX.test(h)) return null;
    out[n] = h.trim();
  }
  return new Set(Object.values(out).map((h) => cardKey(h))).size === names.length ? out : null;
}

/**
 * 22. des 2026 (Gi kort, funn B): Steams markedssøk viser ikke alltid alle kortene i settet (17 spill, f.eks. Strategic Mind:
 * Blitzkrieg med 4 av 6), og da så et uferdig sett ut som ferdig. Har SteamCardExchange markedsnavnet på HVERT kort i settet
 * (like mange som «Cards: N»), og alle kortene våre er blant dem, legges de som mangler til (vanlig og foil, uten bilde ennå).
 * Har lista vår et kort SCE ikke kjenner, er seriene ulike, og da står lista som den er.
 * @param {{ name: string, icon: string, foil: boolean }[]} art
 * @param {unknown} sceHash sce.json `cardHash`
 * @param {number | null | undefined} sceN SCE «Cards: N»
 */
function fillFromSce(art, sceHash, sceN) {
  if (!isObj(sceHash) || !(typeof sceN === "number" && sceN > 0)) return art;
  const names = [...new Map(Object.values(sceHash).filter((h) => typeof h === "string" && h.trim() && !FOIL_SUFFIX.test(h)).map((h) => [cardKey(h), h.trim()])).entries()];
  if (names.length !== sceN) return art;
  const all = new Set(names.map(([k]) => k));
  const have = new Set(art.filter((c) => !c.foil).map((c) => cardKey(c.name)));
  if (have.size >= sceN || [...have].some((k) => !all.has(k))) return art;
  const foils = new Set(art.filter((c) => c.foil).map((c) => cardKey(baseName(c.name))));
  const miss = names.filter(([k]) => !have.has(k));
  return [
    ...art,
    ...miss.map(([, h]) => ({ name: h, icon: "", foil: false })),
    ...(foils.size ? miss.filter(([k]) => !foils.has(k)).map(([, h]) => ({ name: foilNameOf(h), icon: "", foil: true })) : []),
  ];
}

/**
 * Kortantallet i settet og settprisen (runde 64/66, Designs regel), ÉN regel for lib/data.ts og scripts/split-games.js:
 * SteamCardExchange («Cards: N») vinner alltid, ellers kortbildene, ellers steam.tools. Avviker tallet fra steam.tools',
 * skaleres settprisen med snittprisen per kort (anslag). 22. des 2026: har motoren alt skalert (cost_scaled, regnet bare fra
 * kortbildene), regnes den opprinnelige prisen tilbake først – før gjaldt motorens tall selv når SCE sa noe annet (14 spill).
 * @param {{ sceN?: number | null, artN?: number, cards: number | null, cardsSrc?: number | null, scaled?: boolean, cost: number | null }} o
 * @returns {{ cards: number | null, src: number | null, cost: number | null, scaled: boolean }}
 */
function setCountOf(o) {
  const src = o.scaled && o.cardsSrc ? o.cardsSrc : o.cards;
  const cost0 = o.scaled && o.cardsSrc && o.cards && o.cost != null ? (o.cost * o.cardsSrc) / o.cards : o.cost;
  const cards = o.sceN > 0 ? o.sceN : o.scaled ? o.cards : o.artN > 0 ? o.artN : o.cards;
  if (!cards || !src || cards === src) return { cards: cards || null, src, cost: cost0 == null ? null : Math.round(cost0 * 10000) / 10000, scaled: false };
  return { cards, src, cost: cost0 == null ? null : Math.round(((cost0 * cards) / src) * 10000) / 10000, scaled: true };
}

/**
 * Runde 103 punkt 3: kortlista for ett spill – ÉN regel for pool-fila (scripts/split-games.js) og forsiden/mobilkortets
 * «Kjøp settet» (cardsListFor i lib/data.ts): (1) motorens kortbilder (badges.json `cards_art`), (2) ikon-cachen (icons.json,
 * `npm run icons`), (3) Steam-markedets kortliste når den er hel (marketCardsArt). Kortantallet til (3) er SCE («Cards: N»),
 * ellers steam.tools. (4) Runde 107: SCEs kortnavn (sceCardsArt) med plassholderbilder – bare når `sce` sendes (pool-fila);
 * forsiden og «Kjøp settet» bruker den ikke, for der blir navnene til kjøpslenker og SCEs navn mangler «(Trading Card)».
 * `src: "sce"` = SCEs visningsnavn (detaljens «Kjøp hele settet» lenker da til markedssøket); `"sce-hash"` = markedets
 * hashnames fra SCE-sidens lenker (`sceHash`, sce.json `cardHash`), som kan kjøpes i multikjøpet.
 * @param {{ engine?: unknown, cache?: unknown, market?: unknown, sce?: unknown, sceHash?: unknown, sceN?: number | null, cards?: number | null }} o
 * @returns {{ art: { name: string, icon: string, foil: boolean }[], src: "bilder" | "marked" | "sce" | "sce-hash" | null }}
 */
function cardListOf(o) {
  if (Array.isArray(o.engine) && o.engine.length) return { art: fillFromSce(o.engine, o.sceHash, o.sceN), src: "bilder" };
  if (Array.isArray(o.cache) && o.cache.length) return { art: fillFromSce(o.cache, o.sceHash, o.sceN), src: "bilder" };
  const n = typeof o.sceN === "number" && o.sceN > 0 ? o.sceN : typeof o.cards === "number" && o.cards > 0 ? o.cards : 0;
  const art = marketCardsArt(o.market, n);
  if (art.length) return { art, src: "marked" };
  const hashes = isObj(o.sceHash) ? o.sceHash : null;
  const sce = o.sce ? sceCardsArt(o.sce, o.sceN, hashes) : [];
  if (!sce.length) return { art: [], src: null };
  return { art: sce, src: sceHashOf(Object.keys(o.sce).filter((k) => k.trim()), hashes) ? "sce-hash" : "sce" };
}

/**
 * Hvilke kort et spill mangler priser for (fetch-card-market.js velger spill etter dette).
 * @param {{ names: string[] | null, sceNames?: string[], scePrices?: Record<string, { n?: number, f?: number }> | null }} o
 *   names = de vanlige kortenes navn fra kortbildene (null = ingen kortbilder: lista må hentes fra markedet);
 *   sceNames = kortnavnene hos SCE (brukes til foil-sjekken når kortbildene mangler)
 * @returns {{ list: boolean, normal: boolean, foil: boolean }} list = kortlista mangler; normal/foil = minst ett kort uten SCE-pris
 *   (uten kortbilder sjekkes SCEs egne kortnavn; uten dem heller regnes de vanlige prisene som manglende)
 */
function missingOf(o) {
  const look = cardPriceLookup(o.scePrices, null);
  const list = !Array.isArray(o.names) || o.names.length === 0;
  const names = list ? (Array.isArray(o.sceNames) ? o.sceNames : []) : o.names;
  const normal = names.length === 0 ? list : names.some((n) => look(n, false).p === null);
  const foil = names.length === 0 ? false : names.some((n) => look(n, true).p === null);
  return { list, normal, foil };
}

module.exports = { FOIL_SUFFIX, SCE_GUARD_X, SCE_SET_GUARD_X, baseName, cardKey, cardListOf, cardPriceLookup, fillFromSce, foilNameOf, marketCardList, marketCardsArt, marketIndex, missingOf, normalNameOf, sceCardsArt, sceHashOf, setCountOf };
