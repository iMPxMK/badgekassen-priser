/**
 * Reglene for testnettene, uten nett og filer, så de kan testes (tests/natt.test.js).
 *  - Vinduet: en natt kan starte fra 16:30 UTC og må være ferdig før 06:10 UTC. Er det under 3 t igjen, hoppes den over.
 *  - Én natt kjøres én gang. Etter tre fullførte netter starter ingen flere.
 *  - Rekker ikke natta alle stegene i del 2 (GitHub starter av og til mange timer for sent), utsettes resten og går først neste natt.
 *    Natta teller likevel, men bare når de utsatte stegene gikk natta før: ingen steg kan være borte to netter på rad.
 *  - Nye priser godtas bare når minst 90 % av spillene er med og minst 95 % av de 1 500 beste har fersk pris.
 */
"use strict";
const NETTER = 3;
const MAKS_FORSOK = 6;
const START_MIN = 16 * 60 + 30;
const SLUTT_MIN = 6 * 60 + 10;
const STENGT_TIL_MIN = 9 * 60 + 30;
const MIN_IGJEN_S = 3 * 3600;
const VARSEL_T = 30;
const DAG = 86400000;

const dagen = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Hvilken natt hører tidspunktet til, og når må den være ferdig? null = utenfor vinduet */
function nattVindu(nowMs) {
  const d = new Date(nowMs);
  const min = d.getUTCHours() * 60 + d.getUTCMinutes();
  const midnatt = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (min >= START_MIN) return { natt: dagen(nowMs), fristMs: midnatt + DAG + SLUTT_MIN * 60000 };
  if (min < SLUTT_MIN) return { natt: dagen(nowMs - DAG), fristMs: midnatt + SLUTT_MIN * 60000 };
  return null;
}

/** Skal denne kjøringen gjøre noe? */
function avgjor({ now, status, prove = false }) {
  const nei = (grunn) => ({ kjor: false, grunn });
  if (prove) {
    const d = new Date(now);
    const min = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (min >= SLUTT_MIN - 20 && min < STENGT_TIL_MIN) return nei("ingen prøver mellom 05:50 og 09:30 UTC, da går den vanlige prisjobben");
    return { kjor: true, natt: "prove", fristMs: now + 40 * 60000, grunn: "kort prøve" };
  }
  const netter = Array.isArray(status?.netter) ? status.netter : [];
  if (netter.filter((n) => n.fullfort).length >= NETTER) return nei("de tre testnettene er fullført");
  if (netter.length >= MAKS_FORSOK) return nei(`${MAKS_FORSOK} netter er forsøkt, noen må se på jobben`);
  if (!(now >= Date.parse(status?.start_fra))) return nei(`første natt er ${status?.start_fra ?? "ikke satt"}`);
  const v = nattVindu(now);
  if (!v) return nei("utenfor vinduet 16:30–06:10 UTC");
  if (netter.some((n) => n.natt === v.natt)) return nei(`natta ${v.natt} er kjørt`);
  if (v.fristMs - now < MIN_IGJEN_S * 1000) return nei("under 3 timer igjen av natta");
  return { kjor: true, ...v, grunn: `natta ${v.natt}` };
}

/** Er de nye prisene gode nok? Tom liste = ja. `start` = når jobben begynte (ms) */
function godkjenn(for_, ny, start, beste = 1500) {
  const feil = [];
  const spillFor = Object.keys(for_?.games ?? {});
  const spillNy = ny?.games ?? {};
  if (!Array.isArray(ny?.items) || !ny.items.length || !Object.keys(spillNy).length) return { feil: ["fila har ingen rader eller spill"], tall: {} };
  const med = spillFor.filter((a) => spillNy[a]).length;
  const andel = spillFor.length ? med / spillFor.length : 1;
  if (andel < 0.9) feil.push(`bare ${med} av ${spillFor.length} spill er med (krever 90 %)`);
  const topp = [...ny.items].sort((a, b) => (b.margin_usd ?? -1e9) - (a.margin_usd ?? -1e9)).slice(0, beste);
  const ferske = topp.filter((r) => Date.parse(r.checked) >= start && r.buy_usd > 0).length;
  if (ferske < topp.length * 0.95) feil.push(`bare ${ferske} av de ${topp.length} beste har fersk pris (krever 95 %)`);
  return { feil, tall: { spill: Object.keys(spillNy).length, spillFor: spillFor.length, rader: ny.items.length, topp: topp.length, ferske } };
}

const IKKE_TID = "ikke nok tid";

/** Stegene natta før ikke rakk, går først. Ellers samme rekkefølge */
function rekkefolge(steg, forrige) {
  const sist = new Set((forrige?.steg ?? []).filter((s) => s.resultat.includes(IKKE_TID)).map((s) => s.navn));
  return [...steg.filter((s) => sist.has(s.navn)), ...steg.filter((s) => !sist.has(s.navn))];
}

/** Stegene i del 2: hvilke er utsatt til neste natt, hva må ses på, og teller natta? `forrige` = del2.json fra natta før, eller null */
function vurderSteg(d2, forrige) {
  const gikkSist = new Set((forrige?.steg ?? []).filter((s) => !s.resultat.startsWith("hoppet over")).map((s) => s.navn));
  const ut = { utsatt: [], feil: [], teller: !d2.gaOpp };
  for (const s of d2.steg) {
    if (s.resultat === "ok") continue;
    if (s.resultat.includes(IKKE_TID) && gikkSist.has(s.navn)) {
      ut.utsatt.push(s.navn);
      continue;
    }
    ut.feil.push(`${s.navn}: ${s.resultat}`);
    if (s.resultat.startsWith("hoppet over")) ut.teller = false;
  }
  // rakk den ingen steg, er ikke del 2 prøvd
  if (!d2.steg.some((s) => !s.resultat.startsWith("hoppet over"))) ut.teller = false;
  return ut;
}

/** To sett priser { hash: usd } → hvor mange er like, og hvilke skiller seg med over 20 % og over 0,10 $ */
function avvik(a, b) {
  const ut = { felles: 0, like: 0, over10: 0, mistet: 0, store: [] };
  for (const [h, x] of Object.entries(a)) {
    const y = b[h];
    if (!(x > 0) || y === undefined) continue;
    ut.felles++;
    if (!(y > 0)) {
      ut.mistet++;
      continue;
    }
    const d = Math.abs(y - x);
    if (d <= Math.max(0.01, x * 0.005)) ut.like++;
    if (d / x > 0.1) ut.over10++;
    if (d / x > 0.2 && d > 0.1) ut.store.push({ h, fra: x, til: y });
  }
  ut.store.sort((p, q) => Math.abs(q.til - q.fra) - Math.abs(p.til - p.fra));
  return ut;
}

/** Må eieren varsles om at jobben ikke har kjørt? null = nei */
function stille(now, status) {
  const netter = Array.isArray(status?.netter) ? status.netter : [];
  if (netter.filter((n) => n.fullfort).length >= NETTER) return null;
  const sist = Math.max(Date.parse(status?.start_fra) || 0, ...netter.filter((n) => n.fullfort).map((n) => Date.parse(n.slutt) || 0));
  const t = (now - sist) / 3600000;
  return t > VARSEL_T ? `Prisjobben har ikke fullført en natt på ${Math.floor(t)} timer.` : null;
}

/** Struping i loggen: antall, og om skriptet ga opp */
const erStruping = (l) => /Steam struper oss \(|Steam struper \((?:\d|\?)|^\s*(?:429|403) fra Steam|Steam svarte HTTP (?:429|403)/.test(l) || /stopp(?:et)?(?: pent)?:? ?\(?Steam struper/i.test(l);
const gaOpp = (l) => /Steam struper oss fortsatt|stopp(?:et)?(?: pent)?:? ?\(?Steam struper|Steam svarte HTTP (?:429|403)/i.test(l);

module.exports = { IKKE_TID, NETTER, avgjor, avvik, erStruping, gaOpp, godkjenn, nattVindu, rekkefolge, stille, vurderSteg };
