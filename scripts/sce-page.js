/**
 * Tolkningen av spillsidene hos SteamCardExchange (steamcardexchange.net/index.php?gamepage-appid-<appid>), felles for
 * scripts/fetch-sce.js (sce.json), scripts/billigste.js (nattjobben for /billigste) og /api/billigste/kort (spill utenfor de
 * 200 billigste, hentet når noen velger dem; 15. des 2026). Ren: ingen filer, ingen nett.
 */
"use strict";
const { normalNameOf } = require("./card-prices.js");
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/** HTML-entitetene SCE bruker, uten å røre mellomrom (hashnames i lenker) */
function decodeEntities(s) {
  return s.replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function decode(s) {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
}

function parseSce(html) {
  // Kort og bakgrunner har data-gallery-desc="Series N - <Type> X of Y - <Navn>".
  const items = [];
  for (const m of html.matchAll(/data-gallery-desc="([^"]+)"/g)) {
    const d = decode(m[1]);
    const mm = d.match(/^Series (\d+) - (.+?) \d+ of \d+ - (.+)$/);
    if (mm) items.push({ series: Number(mm[1]), type: mm[2].trim(), name: mm[3].trim() });
  }
  // Emoticons og bakgrunner står i egne seksjoner per serie: <span id="series-N-emoticons" class="anchor">.
  // Emoticon-kortene har ikke data-gallery-desc, bare navnet (:navn:) og sjeldenheten (text-rarity-<x>).
  const rarityByKey = {};
  const sections = [...html.matchAll(/id="series-(\d+)-(emoticons|backgrounds)"/g)];
  for (let i = 0; i < sections.length; i++) {
    const series = Number(sections[i][1]);
    const kind = sections[i][2];
    const from = sections[i].index;
    const nextAnchor = html.indexOf('class="anchor"', from + 40);
    const chunk = html.slice(from, nextAnchor > 0 ? nextAnchor : undefined);
    if (kind === "emoticons") {
      for (const m of chunk.matchAll(/<div class="text-sm text-center break-all">([^<]+)<\/div>\s*<div class="[^"]*text-rarity-(\w+)"/g)) {
        const name = decode(m[1]);
        items.push({ series, type: "Emoticon", name, rarity: cap(m[2]) });
      }
    } else {
      // Sjeldenhet for bakgrunner: samme rekkefølge som gallery-desc i denne seksjonen.
      const names = [...chunk.matchAll(/data-gallery-desc="Series \d+ - (?:Animated )?Background \d+ of \d+ - ([^"]+)"/g)].map((m) => decode(m[1]));
      const rars = [...chunk.matchAll(/text-rarity-(\w+)"/g)].map((m) => cap(m[1]));
      if (names.length === rars.length) names.forEach((n, j) => (rarityByKey[`${series}|${n}`] = rars[j]));
    }
  }
  for (const it of items) if (!it.rarity && rarityByKey[`${it.series}|${it.name}`]) it.rarity = rarityByKey[`${it.series}|${it.name}`];
  // Fjern duplikater (kortene står to ganger: vanlig og foil-visning)
  const seen = new Set();
  const unique = items.filter((it) => {
    const k = `${it.series}|${it.type}|${it.name}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const latestSeries = unique.reduce((m, it) => Math.max(m, it.series), 0);
  // Tellingene i toppen av siden («Emoticons: 5», «Backgrounds: 5») brukes til å kontrollere parsingen.
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const counts = {
    emoticons: Number((text.match(/Emoticons: (\d+)/) || [])[1] || 0),
    backgrounds: Number((text.match(/Backgrounds: (\d+)/) || [])[1] || 0),
    cards: Number((text.match(/Cards: (\d+)/) || [])[1] || 0),
  };
  // Badge-ikoner: <img src=".../community_assets/images/items/<appid>/<hash>.png" alt="Series N - Navn"> <div>Navn</div> … <div>Level N</div>
  // Foil-badgen står i egen seksjon ETTER de vanlige og er også merket «Level 1»: før 15. okt 2026 overskrev den nivå 1
  // (simulatoren viste foil-badgen som nivå 1). Nå vinner første treff per nivå, og et nivå som kommer igjen er foil.
  const badges = {};
  const badgeNames = {};
  let foilBadge = null;
  // Bildene ligger på to verter: *.steamstatic.com/community_assets/images/items/… og
  // steamcdn-a.akamaihd.net/steamcommunity/public/images/items/… (png eller jpg). Før ble bare den første lest, så
  // 748 av 1 091 spill sto uten badge-ikoner (og forsiden viste et samlekort i medaljongen i stedet).
  const re = /<img[^>]*src="(https:\/\/[a-z0-9.-]+\/(?:community_assets|steamcommunity\/public)\/images\/items\/\d+\/[a-f0-9]+\.(?:png|jpg))"[^>]*alt="([^"]*)"[^>]*>\s*<div[^>]*>([^<]*)<\/div>\s*<div[^>]*>\s*<div[^>]*>\s*Level (\d)\s*<\/div>/g;
  for (const m of html.matchAll(re)) {
    const alt = decode(m[2]);
    const sm = alt.match(/^Series (\d+)/);
    const series = sm ? Number(sm[1]) : 1;
    if (series !== latestSeries && latestSeries > 0) continue;
    const name = decode(m[3]).trim();
    if (badges[m[4]]) {
      if (!foilBadge) foilBadge = { icon: m[1], name };
      continue;
    }
    badges[m[4]] = m[1];
    if (name) badgeNames[m[4]] = name;
  }
  const title = (html.match(/<meta property="og:title" content="Showcase :: ([^"]+)"/) || [])[1];
  // Runde 68: pris per kort. Kortnavnet står i <div class="text-sm text-center break-words">, og rett under en lenke til
  // markedet med «Price: $x». Foil-visningen lenker til «… (Foil)». Mangler prisen (ingen i salg) hoppes kortet over.
  const cardPrices = {};
  // 21. nov (kodegjennomgangen): markedets hashname per kort (lenken under navnet, uten «<appid>-») – SCEs visningsnavn er
  // ikke alltid Steams («(Trading Card)» mangler, «/» mot «-», mellomrom). Lagres som `cardHash` { navn: hashname for det
  // VANLIGE kortet }; finnes bare foil-lenken, regnes det vanlige navnet ut med Steams faste regel (normalNameOf).
  const cardHash = {};
  const priceRe = /<div class="text-sm text-center break-words">([^<]+)<\/div>\s*<a href="https:\/\/steamcommunity\.com\/market\/listings\/753\/([^"]+)"[^>]*>\s*Price:\s*\$([\d,]+(?:\.\d+)?)\s*<\/a>/g;
  for (const m of html.matchAll(priceRe)) {
    const name = decode(m[1]);
    let hash = decodeEntities(m[2]);
    try {
      hash = decodeURIComponent(hash);
    } catch {
      // beholder rå
    }
    const price = Number(m[3].replace(/,/g, ""));
    if (!name || !Number.isFinite(price) || price <= 0) continue;
    // 19. nov: foil-lenken heter «Navn (Foil)» ELLER «Navn (Foil Trading Card)» (Sakura Knight 2 «Cheers»: foil-prisen 5,09 $
    // ble lest som vanlig pris, markedet sa 0,08 $)
    const foil = /\(Foil(?: Trading Card)?\)\s*$/i.test(hash);
    const entry = cardPrices[name] || (cardPrices[name] = {});
    entry[foil ? "f" : "n"] = price;
    const hm = hash.match(/^\d+-(.+)$/);
    if (hm && hm[1].trim()) {
      if (!foil) cardHash[name] = hm[1];
      else if (!cardHash[name]) cardHash[name] = normalNameOf(hm[1]);
    }
  }
  // Runde 151: filnavnet på originalmotivet per kort (lenka rundt kortbildet, «Wallpaper»), bare nyeste serie. «Card n of m» skiller kortene
  // fra bakgrunnene, som har samme slags lenke. Kort uten lenke mangler i lista. scripts/kort-motiv.js finner utsnittet.
  const cardArt = {};
  const artRe = /<a href="https:\/\/[^"\s]+\/images\/items\/\d+\/([0-9a-f]{40})\.jpg"[^>]*>\s*<img[^>]*data-gallery-desc="Series (\d+) - Card \d+ of \d+ - ([^"]+)"/g;
  for (const m of html.matchAll(artRe)) {
    const name = decode(m[3]);
    if (Number(m[2]) === latestSeries && name && !cardArt[name]) cardArt[name] = m[1];
  }
  return {
    items: unique,
    latestSeries,
    counts,
    badges,
    badgeNames,
    foilBadge,
    title: title ? decode(title) : null,
    cardPrices,
    cardArt,
    ...(Object.keys(cardHash).length ? { cardHash } : {}),
    pricesAt: Object.keys(cardPrices).length ? nowIso() : null,
  };
}
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase();

const decodeCard = (t) =>
  String(t)
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&")
    .trim();
const normalOf = (h) => h.replace(/ \(Foil Trading Card\)$/, " (Trading Card)").replace(/ \(Foil\)$/, "");
const foilOf = (h) => (/ \(Trading Card\)$/.test(h) ? h.replace(/ \(Trading Card\)$/, " (Foil Trading Card)") : `${h} (Foil)`);

/** Kortene på SCE-siden: bilde (economy/image), navn, markedslenke og «Price: $x», vanlige og foil, bare nyeste serie */
function parseCards(html, appid, latest) {
  const foilAt = html.indexOf("Foil Trading Cards");
  const re = /<img[^>]*?src="[^"]*?\/economy\/image\/([^"/?]+)[^"]*"[^>]*?data-gallery-desc="Series (\d+) - Card \d+ of \d+ - [^"]*"[^>]*>\s*<\/a>\s*<div class="text-sm text-center break-words">([^<]+)<\/div>(?:\s*<a href="https:\/\/steamcommunity\.com\/market\/listings\/753\/([^"]+)"[^>]*>\s*(?:Price:\s*\$([\d,]+(?:\.\d+)?))?)?/g;
  const n = new Map();
  const f = new Map();
  for (const m of html.matchAll(re)) {
    if (latest && Number(m[2]) !== latest) continue;
    const name = decodeCard(m[3]);
    let h = m[4] ? decodeCard(m[4]) : null;
    if (h) {
      try {
        h = decodeURIComponent(h);
      } catch {
        // beholder rå
      }
    }
    const foil = h ? /\(Foil(?: Trading Card)?\)\s*$/i.test(h) : foilAt > 0 && m.index > foilAt;
    const price = m[5] ? Number(m[5].replace(/,/g, "")) : null;
    (foil ? f : n).set(name, { h, ik: m[1], p: price && price > 0 ? price : null });
  }
  const rows = [];
  const frows = [];
  for (const [name, c] of n) {
    const fh = f.get(name)?.h;
    const h = c.h && c.h.startsWith(`${appid}-`) ? c.h : fh ? normalOf(fh) : `${appid}-${name}`;
    rows.push([name, h, c.ik, c.p]);
    const fc = f.get(name);
    frows.push([`${name} (Foil)`, fc?.h && fc.h.startsWith(`${appid}-`) ? fc.h : foilOf(h), null, fc?.p ?? null]);
  }
  return { n: rows, f: f.size >= n.size ? frows : [] };
}

/** Kortene og badgene i ett spill fra HTML-en (samme form som en rad i data/billigste-kort.json, uten `at`) */
function cardsAndBadges(html, appid) {
  const p = parseSce(html);
  const cards = parseCards(html, appid, p.latestSeries || 0);
  return {
    ...cards,
    ...(p.badges && Object.keys(p.badges).length ? { bi: p.badges } : {}),
    ...(p.badgeNames && Object.keys(p.badgeNames).length ? { bn: p.badgeNames } : {}),
    ...(p.foilBadge?.icon ? { bf: { ik: p.foilBadge.icon, n: p.foilBadge.name || p.foilBadge.title || null } } : {}),
  };
}

module.exports = { decodeEntities, decode, cap, parseSce, parseCards, cardsAndBadges, normalOf, foilOf };
