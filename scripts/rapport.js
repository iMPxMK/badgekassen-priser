/**
 * Dagsrapporten: leser resultat/del1.json og del2.json, sammenligner prisene med dem som står på nettsiden nå, fører natta inn i
 * t/status.json og skriver resultat/rapport.md. Avslutter med kode 1 når noe må ses på.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { NETTER, avvik, vurderSteg } = require("./natt-lib.js");
const { forrigeDel2 } = require("./forrige.js");
const UT = path.join(__dirname, "..", "resultat");
const STATUS = path.join(__dirname, "..", "t", "status.json");
const les = (f) => (fs.existsSync(path.join(UT, f)) ? JSON.parse(fs.readFileSync(path.join(UT, f), "utf8")) : null);
const tall = (n) => (n === null || n === undefined ? "ukjent" : Number(n).toLocaleString("nb-NO"));
const usd = (n) => `${Number(n).toFixed(2).replace(".", ",")} $`;

async function motSiden() {
  try {
    const mine = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(UT, "priser.json.gz"))));
    const l = await fetch("https://impxmk.github.io/badgekassen-assets/data/list.json", { signal: AbortSignal.timeout(60000) }).then((r) => r.json());
    const siden = {};
    for (const r of [...l.normal, ...l.foil]) if (mine[r.hashname]) siden[r.hashname] = r.toppBudUsd ?? r.kjopsordreUsd;
    return { at: l.updatedAt, ...avvik(siden, Object.fromEntries(Object.entries(mine).map(([h, v]) => [h, v[0]]))) };
  } catch (e) {
    return { feil: e.message };
  }
}

(async () => {
  const d1 = les("del1.json");
  const d2 = les("del2.json");
  const prove = process.env.PROVE === "true";
  const natt = process.env.NATT;
  const m = await motSiden();
  const st = JSON.parse(fs.readFileSync(STATUS, "utf8"));
  const daarlig = [];
  if (!d1) daarlig.push("del 1 ga ikke noe resultat");
  else if (!d1.godkjent) daarlig.push(`del 1 ble ikke godkjent: ${d1.feil.join("; ")}`);
  if (!d2) daarlig.push("del 2 ga ikke noe resultat");
  const v = d2 && vurderSteg(d2, forrigeDel2(natt));
  if (v) daarlig.push(...v.feil);
  // fullført = prisene er godkjent, Steam stoppet oss ikke, og steg det ikke var tid til, gikk natta før (vurderSteg)
  const fullfort = !!d1?.godkjent && !!v?.teller;
  if (!prove && (d1 || d2)) {
    st.netter = [...(st.netter ?? []).filter((n) => n.natt !== natt), { natt, fullfort, start: d1?.start ?? d2?.start, slutt: d2?.slutt ?? d1?.slutt }];
    fs.writeFileSync(STATUS, JSON.stringify(st, null, 1) + "\n");
  }
  const n = (st.netter ?? []).filter((x) => x.fullfort).length;
  const L = [prove ? "## Kort prøve" : `## Natta ${natt}: ${fullfort ? "fullført" : "ikke fullført"} (${n} av ${NETTER})`, ""];
  const t = d1?.tall ?? {};
  L.push("| | |", "|---|---|");
  L.push(`| Spill i fila | ${tall(t.spill)} (før: ${tall(t.spillFor)}) |`);
  L.push(`| Gjenstander med ny pris | ${tall(t.hentet)} |`);
  L.push(`| De beste med fersk pris | ${tall(t.ferske)} av ${tall(t.topp)} |`);
  L.push(`| Manglende priser | ${tall(t.utenPris)} rader uten kjøpsordre, ${tall(t.eldreEnn7d)} eldre enn sju dager, ${tall(t.utenSettpris)} spill uten settpris |`);
  L.push(`| Ganger Steam ba oss vente (429/403) | ${tall((d1?.strupinger ?? 0) + (d2?.strupinger ?? 0))} |`);
  L.push(`| Godkjent | ${d1?.godkjent ? "ja" : "nei, forrige priser beholdes"} |`);
  const rad = (navn, a) => (a && !a.feil ? `| ${navn} | ${tall(a.felles)} | ${tall(a.like)} | ${tall(a.over10)} | ${tall(a.antallStore ?? a.store.length)} | ${tall(a.mistet)} |` : `| ${navn} | ikke sammenlignet${a?.feil ? ` (${a.feil})` : ""} | | | | |`);
  L.push("", "| Sammenlignet med | Felles | Like | Over 10 % | Store avvik (over 20 % og 0,10 $) | Uten kjøpere nå |", "|---|---|---|---|---|---|", rad("forrige testdata", d1?.motForrige), rad(`nettsiden (${m.at ?? "ukjent tid"})`, m));
  if (m.store?.length) L.push("", "Største avvik fra nettsiden:", "", ...m.store.slice(0, 10).map((x) => `- ${x.h}: ${usd(x.fra)} på siden, ${usd(x.til)} her`));
  if (d2) L.push("", "| Steg i del 2 | Resultat | Minutter |", "|---|---|---|", ...d2.steg.map((s) => `| ${s.navn} | ${s.resultat} | ${s.minutter ?? ""} |`));
  if (v?.utsatt.length) L.push("", `**Utsatt, går først neste natt** (ikke nok tid): ${v.utsatt.join(", ")}`);
  if (daarlig.length) L.push("", "**Må ses på:**", "", ...daarlig.map((x) => `- ${x}`));
  if (!prove && n >= NETTER) L.push("", "De tre testnettene er fullført. Jobben starter ikke flere.");
  fs.mkdirSync(UT, { recursive: true });
  fs.writeFileSync(path.join(UT, "rapport.md"), L.join("\n") + "\n");
  fs.writeFileSync(path.join(UT, "mot-siden.json"), JSON.stringify(m));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, L.join("\n") + "\n");
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `daarlig=${daarlig.length > 0}\n`);
  console.log(L.join("\n"));
})();
