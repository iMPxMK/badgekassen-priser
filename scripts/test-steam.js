/**
 * Liten prøve: svarer Steam når vi spør fra GitHubs servere?
 * 20 ordrebøker (3 s pause) og 5 markedssøk (7 s pause), ett oppslag om gangen. Stopper ved første 429 eller 403, uten nye forsøk.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const { ITEM_CLASS, SEARCH_GAP_MS, parseSearch, searchUrl, steamGet } = require("./steam-search.js");

const ROOT = path.join(__dirname, "..");
const BOOK_GAP_MS = 3000;
const scale = process.env.TEST_FAST === "1" ? 0.001 : 1; // bare for prøver mot falske svar
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * scale));
const CURRENCY = { 1: "USD", 2: "GBP", 3: "EUR", 9: "NOK" };
const bookUrl = (h) => `https://steamcommunity.com/market/orderbook?q=Load&qp=${encodeURIComponent(JSON.stringify([753, h]))}`;
const { hentet, gjenstander } = JSON.parse(fs.readFileSync(path.join(ROOT, "testliste.json"), "utf8"));

const SEARCHES = [
  { navn: "boosterpakke, 1 spill", appids: [440], itemClass: ITEM_CLASS.booster },
  { navn: "kort, 1 spill", appids: [440], itemClass: ITEM_CLASS.card, foil: false },
  { navn: "foil-kort, 1 spill", appids: [440], itemClass: ITEM_CLASS.card, foil: true },
  { navn: "bakgrunner, 1 spill", appids: [440], itemClass: ITEM_CLASS.background },
  { navn: "boosterpakker, 20 spill", appids: [...new Set(gjenstander.map((g) => g.h.split("-")[0]))], itemClass: ITEM_CLASS.booster },
];

const json = (t) => {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
};

/** @returns {{ ok: boolean, tekst: string }} */
function readBook(text, ref) {
  const d = json(text)?.data?.data;
  if (!d || typeof d !== "object") return { ok: false, tekst: "svar uten prisdata" };
  const cur = CURRENCY[d.eCurrency] || `valuta ${d.eCurrency}`;
  const bid = Number(d.amtMaxBuyOrder) / 100;
  if (!(bid > 0)) return { ok: false, tekst: `ingen kjøpere nå (sist ${ref} USD)` };
  const diff = cur === "USD" ? `, ${bid >= ref ? "+" : ""}${Math.round(((bid - ref) / ref) * 100)} %` : "";
  return { ok: true, tekst: `${bid} ${cur} (sist ${ref} USD${diff})` };
}

function readSearch(text) {
  const p = parseSearch(json(text));
  if (p.status !== "ok") return { ok: false, tekst: `kan ikke brukes (${p.status})` };
  return { ok: p.rows.length > 0, tekst: `${p.total} treff, ${p.rows.filter((r) => r.ask !== null).length} med pris` };
}

(async () => {
  const jobs = [
    ...gjenstander.map((g) => ({ slag: "ordrebok", navn: g.h, url: bookUrl(g.h), gap: BOOK_GAP_MS, les: (t) => readBook(t, g.usd) })),
    ...SEARCHES.map((q) => ({ slag: "markedssøk", navn: q.navn, url: searchUrl(q), gap: SEARCH_GAP_MS, les: readSearch })),
  ];
  const rows = [];
  let stopp = "";
  const t0 = Date.now();
  for (const [i, j] of jobs.entries()) {
    if (i) await sleep(j.gap);
    const t = Date.now();
    let row;
    try {
      const r = await steamGet(j.url);
      const svar = r.status === 200 ? j.les(r.text) : { ok: false, tekst: `HTTP ${r.status}` };
      row = { slag: j.slag, navn: j.navn, status: r.status, ms: Date.now() - t, ...svar };
      if (r.status === 429 || r.status === 403) stopp = `Steam svarte ${r.status} på ${j.slag} (Retry-After: ${r.retryAfter ?? "ikke oppgitt"})`;
    } catch (e) {
      row = { slag: j.slag, navn: j.navn, status: 0, ms: Date.now() - t, ok: false, tekst: `nettfeil: ${e.cause?.code || e.message}` };
    }
    rows.push(row);
    console.log(`${String(i + 1).padStart(2)}/${jobs.length} ${row.ok ? "OK  " : "FEIL"} ${row.slag} HTTP ${row.status} ${row.ms} ms · ${row.navn} · ${row.tekst}`);
    if (stopp) break;
  }
  const sum = (s) => `${rows.filter((r) => r.slag === s && r.ok).length} av ${jobs.filter((j) => j.slag === s).length}`;
  const lines = [
    `Ordrebøker: ${sum("ordrebok")} OK`,
    `Markedssøk: ${sum("markedssøk")} OK`,
    `429: ${rows.filter((r) => r.status === 429).length}, 403: ${rows.filter((r) => r.status === 403).length}`,
    `Oppslag: ${rows.length} av ${jobs.length} på ${Math.round((Date.now() - t0) / 1000)} s. Prisene sammenlignes med ${hentet}.`,
    ...(stopp ? [`STOPPET: ${stopp}`] : []),
  ];
  console.log(`\n${lines.join("\n")}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Prøve mot Steam\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`);
  process.exitCode = stopp || rows.some((r) => !r.ok) ? 1 : 0;
})();
