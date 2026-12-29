/**
 * Én natt, i to deler: `node scripts/natt.js del1` (kjøpsordrene) og `del2` (pakker, kortpriser, billigste, utsalg, SteamCardExchange).
 * Dataene ligger i t/data (grenen testdata). Hvert steg jobber på en kopi, og kopien tar bare over når den er gyldig.
 * Ett steg om gangen. Gir et steg opp fordi Steam struper, hoppes resten av Steam-stegene over.
 * Miljø: PROVE=true (små tall), FRIST (ms), NATT. Resultat: resultat/<del>.json, og prisene i resultat/priser.json.gz.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");
const { forrigeDel2 } = require("./forrige.js");
const { IKKE_TID, avvik, erStruping, gaOpp, godkjenn, rekkefolge } = require("./natt-lib.js");

const ROOT = path.join(__dirname, "..");
const T = path.join(ROOT, "t", "data");
const UT = path.join(ROOT, "resultat");
const PROVE = process.env.PROVE === "true";
const FRIST = Number(process.env.FRIST) || Date.now() + 40 * 60000;
const les = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const iso = () => new Date().toISOString();
const sekIgjen = () => Math.floor((FRIST - Date.now()) / 1000);
const start = Date.now();
/** jobben må stoppe selv etter 5,5 t */
const JOBB_S = 19800;
const igjen = () => Math.min(sekIgjen() - 300, JOBB_S - Math.floor((Date.now() - start) / 1000));

function kjor(cmd, args, env, maksS) {
  return new Promise((ok) => {
    const logg = { kode: null, struping: 0, gaOpp: false, avbrutt: false, siste: [] };
    const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const drep = setTimeout(() => ((logg.avbrutt = true), p.kill("SIGTERM")), maksS * 1000);
    for (const s of [p.stdout, p.stderr]) {
      let rest = "";
      s.setEncoding("utf8");
      s.on("data", (d) => {
        process.stdout.write(d);
        const l = (rest + d).split("\n");
        rest = l.pop();
        for (const x of l) {
          if (erStruping(x)) logg.struping++;
          if (gaOpp(x)) logg.gaOpp = true;
          if (x.trim()) logg.siste = [...logg.siste, x.trim().slice(0, 300)].slice(-3);
        }
      });
    }
    p.on("error", (e) => (logg.siste.push(e.message), clearTimeout(drep), ok(logg)));
    p.on("close", (k) => (clearTimeout(drep), (logg.kode = k), ok(logg)));
  });
}
const skriv = (navn, r) => {
  fs.mkdirSync(UT, { recursive: true });
  fs.writeFileSync(path.join(UT, `${navn}.json`), JSON.stringify(r, null, 1));
};

async function del1() {
  const kopi = path.join(ROOT, "kopi");
  fs.cpSync(T, kopi, { recursive: true });
  const for_ = les(path.join(T, "badges.json"));
  const prisFor = les(path.join(T, "prices.json")).items;
  const maks = Math.max(60, igjen());
  // VERIFY_TOP 3000 av 4000: kravet er fersk pris på 95 % av de 1 500 beste ETTER hentingen. Mange gamle priser faller når de sjekkes,
  // og da rykker neste gjenstand på lista opp. Med 1700 var den ofte ikke sjekket (natta 26. des 2026: 1 311 av 1 500)
  const env = PROVE
    ? { BUDGET: "70", VERIFY_TOP: "60", VERIFY_CAP: "60", RECHECK_CAP: "5", POOL_CAP: "5", TOP_POOL_CAP: "0", MAX_SECONDS: "900" }
    : { BUDGET: "9000", VERIFY_TOP: "3000", VERIFY_CAP: "4000", RECHECK_CAP: "1000", POOL_CAP: "1500", TOP_POOL_CAP: "1000", MAX_SECONDS: String(maks) };
  const r = await kjor("python3", ["scripts/fetch_prices.py"], { ...env, DATA_DIR: kopi, SLEEP: "3", RECHECK_DAYS: "14", TOP_POOL_GAMES: "50", TOP_POOL_DAYS: "3", MAX_SCREEN_AGE_DAYS: "45", ICON_BUDGET: "0", MIN_BUY_ORDERS: "2" }, maks + 240);
  const ut = { natt: process.env.NATT, prove: PROVE, start: new Date(start).toISOString(), slutt: iso(), kode: r.kode, strupinger: r.struping, gaOpp: r.gaOpp, siste: r.siste, godkjent: false, feil: [] };
  if (r.kode !== 0) ut.feil.push(r.kode === 3 ? "motoren godtok ikke sine egne priser" : r.avbrutt ? "tiden var ute" : `motoren stoppet med kode ${r.kode}`);
  try {
    const ny = les(path.join(kopi, "badges.json"));
    const st = les(path.join(kopi, "prices.json")).items;
    const { feil, tall } = godkjenn(for_, ny, start, PROVE ? 30 : 1500);
    ut.feil.push(...feil);
    const ferske = Object.fromEntries(Object.entries(st).filter(([, v]) => Date.parse(v.checked) >= start - 1000).map(([h, v]) => [h, v]));
    const s = ny.stats ?? {};
    const a = avvik(Object.fromEntries(Object.keys(ferske).filter((h) => prisFor[h]).map((h) => [h, prisFor[h].buy_usd])), Object.fromEntries(Object.entries(ferske).map(([h, v]) => [h, v.buy_usd])));
    Object.assign(ut, {
      tall: { ...tall, oppslag: r.kode === 0 ? s.requests : null, nettfeil: r.kode === 0 ? s.network_failures : null, utenPris: ny.items.filter((x) => !(x.buy_usd > 0)).length, eldreEnn7d: ny.items.filter((x) => start - Date.parse(x.checked) > 7 * 86400000).length, utenSettpris: Object.values(ny.games).filter((g) => !(g.cost_usd > 0)).length, hentet: Object.keys(ferske).length },
      motForrige: { ...a, store: a.store.slice(0, 15), antallStore: a.store.length },
    });
    fs.mkdirSync(UT, { recursive: true });
    fs.writeFileSync(path.join(UT, "priser.json.gz"), zlib.gzipSync(JSON.stringify(Object.fromEntries(Object.entries(ferske).map(([h, v]) => [h, [v.buy_usd, v.n_buy, v.checked]])))));
  } catch (e) {
    ut.feil.push(`filene kan ikke leses (${e.message})`);
  }
  ut.godkjent = ut.feil.length === 0;
  if (ut.godkjent) for (const f of fs.readdirSync(kopi)) if (f.endsWith(".json")) fs.copyFileSync(path.join(kopi, f), path.join(T, f));
  fs.rmSync(kopi, { recursive: true, force: true });
  skriv("del1", ut);
  console.log(ut.godkjent ? "\nDel 1 godkjent." : `\nDel 1 ikke godkjent, forrige priser beholdes: ${ut.feil.join("; ")}`);
}

const antall = {
  "boosters.json": (j) => Object.keys(j.games).length,
  "card-market.json": (j) => Object.keys(j.games).length,
  "billigste-bok.json": (j) => Object.keys(j).length,
  "gems.json": (j) => Object.keys(j.games).length,
  "sce.json": (j) => Object.keys(j).length,
};

async function del2() {
  // skriptene leser data/ og public/data/; begge peker på testdataene
  for (const [l, m] of [["data", "t/data"], ["public", "t/public"]]) if (!fs.existsSync(path.join(ROOT, l))) fs.symlinkSync(m, path.join(ROOT, l));
  fs.mkdirSync(path.join(ROOT, "t", "public", "data"), { recursive: true });
  const r = await fetch("https://impxmk.github.io/badgekassen-assets/data/sets.json", { signal: AbortSignal.timeout(60000) }).then((x) => (x.ok ? x.text() : null)).catch(() => null);
  if (r && Object.keys(JSON.parse(r).sets ?? {}).length > 5000) fs.writeFileSync(path.join(ROOT, "t/public/data/sets.json"), r);
  const p = (stor, liten) => String(PROVE ? liten : stor);
  const steg = [
    { navn: "Boosterpakker", fil: "boosters.json", steam: true, min: PROVE ? 5 : 40, args: ["scripts/fetch-boosters.js", "--cap", p(300, 5), "--days", "3"] },
    { navn: "Kortpriser", fil: "card-market.json", steam: true, min: PROVE ? 5 : 45, args: ["scripts/fetch-card-market.js", "--cap", p(150, 2), "--days", "3"] },
    { navn: "Billigste badges", fil: "billigste-bok.json", steam: true, min: PROVE ? 5 : 130, args: ["scripts/billigste.js", "--budget", p(1800, 10), ...(PROVE ? ["--books-only"] : [])] },
    { navn: "Utsalgspriser", fil: null, steam: true, min: PROVE ? 5 : 45, args: ["scripts/market-prices.js", "--max-calls", p(300, 5)] },
    { navn: "Gems-verdier", fil: "gems.json", steam: true, min: PROVE ? 5 : 20, uten: true, /* har ikke --max-minutes */ args: ["scripts/fetch-sce.js", "--gems", "--cap", p(100, 2)] },
    { navn: "SteamCardExchange", fil: "sce.json", steam: false, min: PROVE ? 5 : 35, args: ["scripts/fetch-sce.js", "--prices", "--cap", p(400, 5)] },
  ];
  const ut = { natt: process.env.NATT, prove: PROVE, start: iso(), steg: [], strupinger: 0, gaOpp: false };
  const del1r = fs.existsSync(path.join(UT, "del1.json")) ? les(path.join(UT, "del1.json")) : null;
  let stopp = !!del1r?.gaOpp;
  // under ti minutter gir nesten ingenting: da er det bedre at steget går først neste natt
  const minst = PROVE ? 120 : 600;
  for (const s of PROVE ? steg : rekkefolge(steg, forrigeDel2(process.env.NATT))) {
    const tid = Math.min(s.min * 60, igjen() - 120);
    if ((s.steam && stopp) || tid < minst) {
      ut.steg.push({ navn: s.navn, resultat: s.steam && stopp ? "hoppet over, Steam strupet" : `hoppet over, ${IKKE_TID}` });
      continue;
    }
    console.log(`\n=== ${s.navn} (høyst ${Math.round(tid / 60)} min)`);
    await new Promise((x) => setTimeout(x, 7000));
    const fil = s.fil && path.join(T, s.fil);
    const kopi = fil && `${fil}.for`;
    if (fil) fs.copyFileSync(fil, kopi);
    const t0 = Date.now();
    const minutter = s.steam && !s.uten ? ["--max-minutes", String(Math.max(1, Math.floor(tid / 60)))] : [];
    const k = await kjor("node", [...s.args, ...minutter], { BOOSTER_SLEEP_MS: "3000", BOOK_SLEEP_MS: "3000", SCE_SLEEP_MS: "3000", GOO_SLEEP_MS: "3000" }, tid + 180);
    let resultat = k.kode === 0 ? "ok" : k.avbrutt ? "tiden var ute" : `kode ${k.kode}`;
    if (k.gaOpp) resultat = "stoppet, Steam strupet";
    if (k.siste.some((l) => /ADVARSEL/.test(l)) && resultat === "ok") resultat = "advarsel";
    let n = null;
    if (fil) {
      const nFor = antall[s.fil](les(kopi));
      try {
        n = antall[s.fil](les(fil));
      } catch {
        n = -1;
      }
      if (n < nFor * 0.9) {
        fs.copyFileSync(kopi, fil);
        resultat = `avvist (${n} poster mot ${nFor} før), forrige beholdes`;
      }
      fs.rmSync(kopi);
    }
    ut.strupinger += k.struping;
    if (s.steam && k.gaOpp) stopp = ut.gaOpp = true;
    ut.steg.push({ navn: s.navn, resultat, minutter: Math.round((Date.now() - t0) / 6000) / 10, strupinger: k.struping, poster: n, siste: k.siste });
  }
  ut.slutt = iso();
  skriv("del2", ut);
}

({ del1, del2 })[process.argv[2]]().catch((e) => {
  console.error(e);
  process.exit(1);
});
