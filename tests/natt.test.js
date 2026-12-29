"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { avgjor, avvik, erStruping, gaOpp, godkjenn, nattVindu, rekkefolge, stille, vurderSteg } = require("../scripts/natt-lib.js");
const s = require("../scripts/steam-search.js");
const { classify } = require("../scripts/fetch-boosters.js");
const ms = (x) => Date.parse(x);
const status = (netter = []) => ({ start_fra: "2026-12-26T16:30:00Z", netter });
const natt = (d, fullfort = true) => ({ natt: d, fullfort, slutt: `${d}T23:00:00Z` });

test("vinduet: 16:30 til 06:10 UTC, og etter midnatt hører til kvelden før", () => {
  assert.equal(nattVindu(ms("2026-12-26T16:29:00Z")), null);
  assert.deepEqual(nattVindu(ms("2026-12-26T16:30:00Z")), { natt: "2026-12-26", fristMs: ms("2026-12-27T06:10:00Z") });
  assert.deepEqual(nattVindu(ms("2026-12-27T01:00:00Z")), { natt: "2026-12-26", fristMs: ms("2026-12-27T06:10:00Z") });
  assert.equal(nattVindu(ms("2026-12-27T06:10:00Z")), null);
});
test("vakten: ingen natt før startdatoen, én gang per natt, og nok tid igjen", () => {
  const k = (now, st) => avgjor({ now: ms(now), status: st }).kjor;
  assert.equal(k("2026-12-25T23:30:00Z", status()), false);
  assert.equal(k("2026-12-26T17:00:00Z", status()), true);
  assert.equal(k("2026-12-27T02:00:00Z", status([natt("2026-12-26", false)])), false);
  assert.equal(k("2026-12-27T03:09:00Z", status()), true);
  assert.equal(k("2026-12-27T03:11:00Z", status()), false);
  assert.equal(k("2026-12-27T08:00:00Z", status()), false);
  assert.equal(k("2026-12-29T18:00:00Z", status(["2026-12-26", "2026-12-27", "2026-12-28"].map((d) => natt(d)))), false);
  assert.equal(avgjor({ now: ms("2026-12-26T17:00:00Z"), status: {} }).kjor, false);
});
test("prøven går utenfor vinduet, men aldri mens den vanlige jobben går", () => {
  const k = (now) => avgjor({ now: ms(now), status: status(), prove: true }).kjor;
  assert.equal(k("2026-12-25T23:30:00Z"), true);
  assert.equal(k("2026-12-26T07:00:00Z"), false);
});
test("godkjenning: 90 % av spillene og 95 % av de beste", () => {
  const t0 = ms("2026-12-26T17:00:00Z");
  const fil = (spill, ferske) => ({ games: Object.fromEntries(Array.from({ length: spill }, (_, i) => [i, {}])), items: Array.from({ length: 100 }, (_, i) => ({ margin_usd: -i, buy_usd: 1, checked: i < ferske ? "2026-12-26T17:01:00Z" : "2026-12-20T00:00:00Z" })) });
  const f = (a, b) => godkjenn(fil(100, 100), fil(a, b), t0, 100).feil.length;
  assert.equal(f(90, 95), 0);
  assert.equal(f(89, 95), 1);
  assert.equal(f(90, 94), 1);
  assert.equal(godkjenn(fil(100, 100), {}, t0).feil.length, 1);
});
test("del 2: det natta ikke rakk, går først neste natt, og ingen steg kan være borte to netter på rad", () => {
  const d2 = (o, gaOpp = false) => ({ gaOpp, steg: Object.entries(o).map(([navn, resultat]) => ({ navn, resultat })) });
  const tid = "hoppet over, ikke nok tid";
  const hel = d2({ A: "ok", B: "ok", C: "ok" });
  const sen = d2({ A: "ok", B: tid, C: tid });
  assert.deepEqual(vurderSteg(hel, null), { utsatt: [], feil: [], teller: true });
  assert.deepEqual(vurderSteg(sen, hel), { utsatt: ["B", "C"], feil: [], teller: true });
  assert.deepEqual(vurderSteg(sen, sen), { utsatt: [], feil: [`B: ${tid}`, `C: ${tid}`], teller: false });
  assert.equal(vurderSteg(sen, null).teller, false);
  assert.equal(vurderSteg(d2({ A: tid, B: tid, C: tid }), hel).teller, false);
  assert.equal(vurderSteg(d2({ A: "ok", B: "hoppet over, Steam strupet", C: "ok" }), hel).teller, false);
  assert.equal(vurderSteg(d2({ A: "ok", B: "ok", C: "ok" }, true), hel).teller, false);
  assert.deepEqual(vurderSteg(d2({ A: "ok", B: "kode 1", C: "ok" }), hel), { utsatt: [], feil: ["B: kode 1"], teller: true });
  const navn = (f) => rekkefolge([{ navn: "A" }, { navn: "B" }, { navn: "C" }], f).map((s) => s.navn).join("");
  assert.deepEqual([navn(null), navn(hel), navn(sen)], ["ABC", "ABC", "BCA"]);
});
test("avvik: over 20 % og over 0,10 $ er stort", () => {
  const a = avvik({ a: 1, b: 1, c: 0.1, d: 2, e: 5 }, { a: 1, b: 1.15, c: 0.15, d: 3, e: 0 });
  assert.deepEqual([a.felles, a.like, a.over10, a.store.length, a.mistet], [5, 1, 3, 1, 1]);
});
test("varsel etter 30 timer, men ikke når de tre nettene er ferdige", () => {
  assert.equal(stille(ms("2026-12-27T20:00:00Z"), status()), null);
  assert.match(stille(ms("2026-12-28T00:00:00Z"), status()), /31 timer/);
  assert.equal(stille(ms("2027-01-05T00:00:00Z"), status(["1", "2", "3"].map((d) => natt(`2026-12-2${d}`)))), null);
});
test("struping: Retry-After først, ellers 90 s, 5 min, 15 min, så stopp", () => {
  assert.deepEqual([1, 2, 3].map(s.throttleWaitMs), [90000, 300000, 900000]);
  assert.equal(s.MAX_THROTTLE, 4);
  assert.equal(s.retryAfterS("120"), 120);
  assert.equal(s.retryAfterS("Sat, 26 Dec 2026 17:02:00 GMT", ms("2026-12-26T17:00:00Z")), 120);
  assert.equal(s.retryAfterS(null), null);
  assert.deepEqual(classify({ status: 429, text: "", retryAfter: "1200" }), { kind: "throttle", retryAfter: 1200 });
});
test("loggen: teller strupinger og ser når et skript gir opp", () => {
  for (const l of ["Steam struper oss (429). Venter 90 sek og senker tempoet", "  Steam struper (429), venter 90 s og senker tempoet (1/4)", "  429 fra Steam, venter 90 s (1/3)"]) assert.deepEqual([erStruping(l), gaOpp(l)], [true, false], l);
  for (const l of ["Steam struper oss fortsatt (429). Stopper pent", "Stoppet pent (Steam struper); det som er hentet", "billigste: stoppet (Steam struper (429)); det som", "Ferdig: 3 spill. Stoppet: Steam struper.", "ADVARSEL: markedssøket virker ikke (Steam svarte HTTP 429)"]) assert.equal(gaOpp(l), true, l);
  for (const l of ["0 strupinger", "Nett: 0 nettverksfeil, 0 strupinger"]) assert.equal(erStruping(l) || gaOpp(l), false, l);
});
