// Bildeliv (designrunde 26, BILDELIV-PIPELINE.md): jobben som gir hvert bilde et «life»-felt, uten håndarbeid.
//
//   npm run life                 → steg 1, 2, 4, 6 for alle funn (margin > 0) + rapport
//   npm run life                 → funn + HELE poolen til spill med funn (alt detaljvisningen kan vise)
//   npm run life -- --funn       → bare funn (margin > 0)
//   npm run life -- --all        → alle fulgte gjenstander (items) + poolene
//   npm run life -- --recipes    → bare steg 4 + 6 (ny beslutningstabell) uten å måle på nytt
//   npm run life -- --report     → bare rapporten (export/life-report.html)
//   npm run life -- --limit 40   → de 40 første (til å teste)
//
// Steg (ren Node + sharp, ingen ML her):
//   1 Oppdag   nye/endrede icon_url mot data/life.json (nøkkel = hashname, husker icon-hashen). Tom kø → ferdig straks.
//   2 Mål      palett (runde 6-algoritmen: 18 × 18 piksler, score = sat · (1 − |l − 0,55| · 1,4)), brightness og
//              saturation (gjennomsnitt av HSL-lysstyrke og metning, bare ugjennomsiktige piksler), contrast
//              (p90 − p10 av lysstyrken) og colors (antall fargebøtter med ≥ 3 % dekning) for emoticons;
//              sky (øvre tredel: lav varians) og lights[] (lyse flekker > 0,85, < 2 % av arealet) for bakgrunner.
//   3 Ansikt   gjøres av scripts/life_faces.py (MediaPipe Face Mesh på 4×-bildene) → data/life-faces.json;
//              denne jobben leser den filen hvis den finnes (regions, mouthCurve, face, ears).
//   4 Oppskrift beslutningstabellen under (RECIPE_VERSION). `override` i life.json vinner alltid.
//   5 Oppskaler gjøres av scripts/upscale_emoticons.py (Real-ESRGAN 4×, public/emoticons/*.webp); x4 = finnes der.
//   6 Skriv    data/life.json (lib/data.ts og scripts/split-games.js slår det inn per gjenstand).
//
// Kilder for målingen: bakgrunner måles på Steams 640 × 360-JPEG (runde 31; 360-miniatyren er kvadratisk med tomme kanter
// over og under bildet, så «øvre tredel» var tom kant og ga himmel på 64 %); emoticons på den oppskalerte 216 px-versjonen
// når den finnes, ellers 54 px.
// Hentes sekvensielt med pause (CDN, ikke markeds-API-et).

const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

const root = path.resolve(__dirname, "..");
const LIFE = path.join(root, "data", "life.json");
const FACES = path.join(root, "data", "life-faces.json");
const REPORT = path.join(root, "export", "life-report.html");
const RECIPE_VERSION = 8; // 8 = runde 49 (RAPPORT-6): håndlagd ramme bestemmer temaet (data/theme-hand.json); 7 = runde 48 (RAPPORT-5): spesifikk-lista krympet til stemningstagger, horror/pixel som varianter, kø bare ved spesifikk tagg mot bilde, svakt bilde → topp 1 med lav conf, designets dommer (data/theme-dom.json); 3 = runde 31 (RAPPORT-1): ny himmel, ansikt som tillegg, signatur for alle spill; 4 = runde 33 (RAPPORT-2): usikker klasse, kartet ovenfra i to runder, tomhet på klassifisererens fil, blå himmel std < 0,17; 5 = runde 35 (RAPPORT-3): gjenstand med ansiktsrigg → ansikt, dekning < 3 % → manuell kø, Action alene → bildet velger; 6 = runde 47 (RAPPORT-4): tema per spill – spesifikke/generelle tagger etter designets lister, bildet vinner ved ≥ 40 % mot ≤ 5 %, tema-kø bare ved nesten uavgjort bilde eller spesifikk tagg som er uenig
// 3 = runde 31: bakgrunner måles på 16:9-JPEG (360-miniatyren har tomme kanter som lurte himmeltesten), fargetone øverst,
// spredning over hele bildet, sjekk av svarte og tomme bilder. Alt med eldre versjon måles på nytt.
const MEASURE_VERSION = 3;
const SLEEP_MS = Number(process.env.LIFE_SLEEP_MS || 250);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Badgekassen/1.0";
const IMAGE_BASE = "https://community.fastly.steamstatic.com/economy/image/";
const EMOTE_BASE = "https://community.steamstatic.com/economy/emoticonlarge/";

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const limit = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : Infinity;
const onlyRecipes = flag("--recipes");
const onlyReport = flag("--report");
const all = flag("--all");
const onlyFunn = flag("--funn");
const reportAll = flag("--report-all");
// Kjøringens stempel: gjenstander målt for første gang nå får firstSeen = RUN, og morgenrapporten viser dem.
const RUN = new Date().toISOString().slice(0, 16);
const PER_GROUP = 80; // tak per oppskrift i rapporten (første kjøring har tusenvis)

const load = (p, fb) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fb;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Trygg skriving: midlertidig fil og så bytte, med nye forsøk hvis filen er låst (en annen prosess leser den).
// Uten dette krasjet målingen midt i («UNKNOWN: unknown error, open life.json»).
function writeJsonSafe(file, data) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  for (let i = 0; i < 20; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      const until = Date.now() + 250 * (i + 1);
      while (Date.now() < until) {
        // kort ventetid (synkront, bare ved låst fil)
      }
    }
  }
  throw new Error("Fikk ikke skrevet " + file + " (låst)");
}
function saveLife() {
  writeJsonSafe(LIFE, life);
}
const hex = (r, g, b) => "#" + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");

const badges = load(path.join(root, "data", "badges.json"), { items: [] });
const iconCache = load(path.join(root, "data", "icons.json"), { icons: {} }).icons || {};
const hd = load(path.join(root, "data", "emoticons.json"), { files: {} }).files || {};
const faces = load(FACES, { items: {} }).items || {};
// Runde 28: lagriggen (scripts/life_detect.py → life_rig.py) – ekte lag av bildets piksler per emoticon
const rigs = load(path.join(root, "data", "life-rig.json"), { items: {} }).items || {};
const parts = load(path.join(root, "data", "life-parts.json"), { items: {} }).items || {};
// Runde 29: hva emoticonen forestiller (scripts/life_classify.py, CLIP). override.cls i life.json vinner.
const classes = load(path.join(root, "data", "life-class.json"), { items: {} }).items || {};
const boxes = load(path.join(root, "data", "life-boxes.json"), { items: {} }).items || {};
// Runde 30: Steam-taggene per spill (scripts/fetch-tags.js, npm run tags) og spillets palett (npm run palettes)
const gameTags = load(path.join(root, "data", "game-tags.json"), {});
const gamePal = load(path.join(root, "data", "palettes.json"), { games: {} }).games || {};
// Runde 37 (TEMA-PER-SPILL.md): bildedelen av temaet fra scripts/life_theme.py (CLIP på header, kort og bakgrunner)
const themeClip = load(path.join(root, "data", "life-theme-clip.json"), { games: {} }).games || {};
// Runde 41–43: spill med håndlagd ramme («hand-<appid>» i components/CardFrame.tsx) og dagen den kom
const handFrames = load(path.join(root, "data", "hand-frames.json"), {});
// Tema satt for hånd (designet eller tema-køen): { "<appid>": { sig, variant?, note } } vinner over tagger og bilde
const themeOverrides = load(path.join(root, "data", "theme-overrides.json"), {});
// Runde 48: designets dommer for tema-køen v6 (TEMA-KO-V6-DOM.json → data/theme-dom.json via navn → appid), samme form
const themeDom = load(path.join(root, "data", "theme-dom.json"), {});
// Runde 49 (v8): håndlagd ramme bestemmer temaet (TEMA-HAANDLAGET.json → data/theme-hand.json): foran alt annet
const themeHand = load(path.join(root, "data", "theme-hand.json"), {});
// Runde 41–43: håndlagde heltebilder, public/life/<appid>/hero.json → appid → hashname (gjenstanden lagene gjelder)
const heroSpecs = new Map();
try {
  for (const d of fs.readdirSync(path.join(root, "public", "life"))) {
    if (!/^\d+$/.test(d)) continue;
    const spec = load(path.join(root, "public", "life", d, "hero.json"), null);
    if (spec && spec.item && Array.isArray(spec.layers)) heroSpecs.set(d, spec.item);
  }
} catch {
  // ingen heltebilder ennå
}
// Runde 40 (B): topp 20 per dag (data/top20-log.json) → kandidater til håndlagde rammer, rapportfelt topDays30/lastTopDay
const poolStatusAll = load(path.join(root, "data", "pool-status.json"), { status: {} }).status || {};
const TOP_LOG = path.join(root, "data", "top20-log.json");
const topLog = load(TOP_LOG, { days: {} });
topLog.days = topLog.days || {};
const iconCards = load(path.join(root, "data", "icons.json"), { cards: {} }).cards || {};

/**
 * Runde 31 (RAPPORT-1-RETTELSER.md, regel 7): bakgrunnssignatur for ALLE spill. Kartet fra tagger til signatur er
 * designets. Runde 33 (RAPPORT-2, v4 B): kartet leses OVENFRA i to runder, først bare spesifikke tagger, så de
 * generelle (BG_GENERAL). v3 lot spillets egen taggrekkefølge avgjøre («lesemåte B»), og da vant generelle tagger som
 * «Casual» og «Puzzle» (342 av 511 spill). Spill uten treff eller
 * uten tagger får signatur etter bildet: mørkt (b < 0,3) og kaldt (hue 180–280°) → snø, mørkt og varmt → glør,
 * ellers bobler. «Ro» brukes bare ved redusert bevegelse (nettsiden) eller når life.status ikke er ok.
 * Seed = appid: nettsiden avleder retning, tetthet, fart og størrelse fra den. `tag` er bare for rapporten.
 */
const BG_MAP = [
  ["fog", ["Horror", "Psychological Horror", "Gothic", "Zombies", "Lovecraftian"]],
  ["neon", ["Rhythm", "Music", "Cyberpunk", "Synthwave"]],
  ["glitch", ["Hacking", "Glitch"]],
  ["stars", ["Space", "Sci-fi", "Astronomy"]],
  ["water", ["Underwater", "Ocean", "Fishing"]],
  ["energy", ["Superhero", "Mech", "FPS", "PvP", "Action"]],
  ["snow", ["War", "Survival", "Winter", "Post-apocalyptic"]],
  ["petal", ["Dating Sim", "Romance", "Visual Novel", "Anime", "Story Rich"]],
  ["rays", ["Fantasy", "Religious", "Mystery", "Strategy", "Turn-Based", "Board Game"]],
  ["rain", ["Noir", "Detective", "Drama"]],
  ["ember", ["Souls-like", "Dark Fantasy", "RPG", "Rogue-lite"]],
  ["heat", ["Desert", "Western", "Racing"]],
  ["leaf", ["Nature", "Farming", "Adventure", "Exploration", "Autumn"]],
  ["pixel", ["Pixel Graphics", "2D", "Retro", "8-bit", "Arcade"]],
  ["bubble", ["Casual", "Puzzle", "Cute", "Relaxing", "Colorful", "Simulation", "Family Friendly"]],
];
// Steam-tagger som er varianter av en tagg i kartet (rapporten nevnte «Turn-Based Tactics» og «Rogue-lite» som hull)
const BG_ALIAS = {
  "Turn-Based Strategy": "Turn-Based",
  "Turn-Based Tactics": "Turn-Based",
  "Turn-Based Combat": "Turn-Based",
  "Survival Horror": "Horror",
  "Space Sim": "Space",
  "Action RPG": "RPG",
  "Action Roguelike": "Rogue-lite",
  Roguelike: "Rogue-lite",
  Roguelite: "Rogue-lite",
  "Pixel Art": "Pixel Graphics",
};
const BG_BY_TAG = new Map();
for (const [sig, tags] of BG_MAP) for (const t of tags) if (!BG_BY_TAG.has(t)) BG_BY_TAG.set(t, sig);
// Fast tint per signatur (designets verdier); noen tar spillets egen fargetone, løftet til lys og mettet
const BG_TINT = {
  snow: "rgba(235,240,255,.9)",
  fog: "rgba(200,210,225,.28)",
  neon: "rgba(122,208,255,.6)",
  petal: "rgba(255,190,214,.95)",
  rays: "rgba(255,236,200,.22)",
  rain: "rgba(190,215,255,.7)",
  ember: "rgba(255,170,90,.95)",
  heat: "rgba(255,210,138,.6)",
  water: "rgba(170,220,255,.55)",
  stars: "rgba(255,255,255,.95)",
  glitch: "rgba(124,196,245,.7)",
  leaf: "rgba(226,150,72,.95)",
  bubble: "rgba(200,232,255,.6)",
  pixel: "rgba(160,220,255,.9)",
  energy: "rgba(150,205,255,.95)",
};
// [minste lyshet, minste metning, alfa]. En brun palett gir ellers brune blader.
const BG_TINT_HSL = { neon: [0.65, 0.7, 0.6], petal: [0.8, 0.6, 0.95], ember: [0.62, 0.85, 0.95], leaf: [0.55, 0.65, 0.95], bubble: [0.8, 0.5, 0.6], pixel: [0.65, 0.7, 0.9], energy: [0.72, 0.85, 0.95] };
function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const sat = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, sat, l];
}
function hslToRgb(h, sat, l) {
  const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat;
  const p = 2 * l - q;
  const f = (t) => {
    t = (t + 1) % 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)].map((v) => Math.round(v * 255));
}
const hexHsl = (hex) => rgbToHsl(...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
// Spillets snittlysstyrke og -metning over bakgrunnene (for valg etter bildet)
let gameBright = null;
function gameTone(appid) {
  if (!gameBright) {
    gameBright = new Map();
    for (const [k, e] of Object.entries(life.items)) {
      if (e.type === "Emoticon" || typeof e.brightness !== "number") continue;
      const a = k.split("-")[0];
      const g = gameBright.get(a) || { b: 0, s: 0, n: 0 };
      g.b += e.brightness;
      g.s += typeof e.saturation === "number" ? e.saturation : 0;
      g.n++;
      gameBright.set(a, g);
    }
  }
  const g = gameBright.get(appid);
  return g && g.n ? { b: g.b / g.n, s: g.s / g.n } : null;
}
const gameBrightness = (appid) => (gameTone(appid) ? gameTone(appid).b : null);
// Runde 33 (v4, B): generelle tagger (designets liste) teller først i runde 2, så en spesifikk tagg lenger ned i kartet
// slår en generell høyere opp (visual novels: «Visual Novel» → kirsebærblader før «Casual» → bobler). I runde 2 avgjør
// kartets rekkefølge («Survival» → snø står over «Simulation» → bobler).
// Bare spillets 8 mest stemte tagger (de samme som rapporten viser, og de designet regnet forventningen fra). Med alle
// ~20 avgjorde tagger med få stemmer (f.eks. «Horror» på plass 18 i et datingspill): Tåke + lyn 88 mot forventet 58.
const BG_TAG_DEPTH = 8;
// Runde 48 (v7, A): bare STEMNINGSTAGGER er spesifikke (RAPPORT-5-RETTELSER.md) og kan vinne over bildet; alle andre tagger
// i kartet er generelle (sjanger/format) og vinner aldri over bildet (v6 hadde designets lange liste; v4/v5 BG_GENERAL).
// Aliasene (Survival Horror → Horror, Pixel Art → Pixel Graphics) teller som den spesifikke taggen.
const BG_SPECIFIC = new Set(["Horror", "Zombies", "Gothic", "Lovecraftian", "Cyberpunk", "Synthwave", "Pixel Graphics", "Retro", "Underwater", "Hacking", "Glitch", "Post-apocalyptic", "Winter"]);
const isGeneral = (n) => !BG_SPECIFIC.has(n);
/** Taggdelen av temaet (runde 37): kartet ovenfra i to runder over spillets 8 mest stemte tagger (v4), med v5-regelen
 *  for «Action» alene. Gir { sig: null } uten treff; bildet (CLIP) avgjør da i themeFor. */
function tagSigFor(appid) {
  const t = gameTags[appid];
  let sig = null;
  let tag = null;
  let name = null;
  let round = null;
  // Spillets tagger (med aliaser) → kartets navn; husker spillets egen skrivemåte til rapporten («valgt av»)
  const have = new Map();
  for (const raw of ((t && t.tags) || []).slice(0, BG_TAG_DEPTH)) {
    const n = BG_BY_TAG.has(raw) ? raw : BG_ALIAS[raw];
    if (n && BG_BY_TAG.has(n) && !have.has(n)) have.set(n, raw);
  }
  // Kartet leses OVENFRA (v4, ikke spillets rekkefølge): runde 1 bare spesifikke tagger, runde 2 de generelle
  for (const r of [1, 2]) {
    for (const [s, tags] of BG_MAP) {
      const hit = tags.find((n) => have.has(n) && isGeneral(n) === (r === 2));
      if (hit) {
        sig = s;
        tag = have.get(hit);
        name = hit;
        round = r;
        break;
      }
    }
    if (sig) break;
  }
  // Runde 35 (v5, C): er «Action» eneste treff i runde 2, avgjør bildet: mettet og mørkt (s > 0,5 og b < 0,35) → glør,
  // ellers lyn/energi (58 av 123 runde-2-valg ble lyn/energi bare via Action)
  if (round === 2 && sig === "energy" && [...have.keys()].filter((n) => isGeneral(n)).join() === "Action") {
    const tone = gameTone(appid);
    if (tone && tone.s > 0.5 && tone.b < 0.35) {
      sig = "ember";
      tag = `${tag} + bilde: mettet og mørkt`;
    } else tag = `${tag} + bilde: ${tone ? "ikke mørkt og mettet" : "ikke målt"}`;
  }
  return { sig, tag, name, round, have };
}
/** Partikkelfargen for bakgrunnslivet: designets farge per signatur, eller spillets fargetone løftet til lys og mettet. */
function bgTint(sig, key, variant) {
  if (sig === "energy" && variant === "plasma") return "rgba(200,180,255,.95)";
  if (sig === "energy" && variant === "storm") return "rgba(70,82,98,.75)";
  let tint = BG_TINT[sig];
  const want = BG_TINT_HSL[sig];
  if (key && want) {
    const [h, sat, l] = hexHsl(key);
    // grå paletter (lite metning) gir designets farge; ellers spillets fargetone, løftet til lys og mettet
    if (sat >= 0.25) {
      const [r, g, b] = hslToRgb(h, Math.max(sat, want[1]), Math.max(l, want[0]));
      tint = `rgba(${r},${g},${b},${want[2]})`;
    }
  }
  return tint;
}
/**
 * Runde 37 (TEMA-PER-SPILL.md): ETT tema per spill (life.games[appid]) som ramme, bakgrunnsliv, badge-glød og ordmerke
 * leser. Tagger (to runder) + spillets egne bilder (CLIP, scripts/life_theme.py). Avgjørelsen (v6, RAPPORT-4, runde 47):
 *   enige → conf høy · (B) bildets topp ≥ 40 % og taggens tema ≤ 5 % → bildet, uansett tagg · (A) generell tagg vinner
 *   aldri over bildet: bildet ≥ 25 % → bildet, ellers er taggen tiebreaker · spesifikk tagg og uenig bilde → taggen +
 *   tema-kø · ingen tagg → bildet (≥ 0,15) · ingen av delene → «ro». (C) Tema-kø også når bildets topp 1 og topp 2
 *   ligger under 15 pp fra hverandre og bildet avgjorde. v5 (runde 37) sendte 175 spill i kø: generelle tagger vant over
 *   sikre bilder; målet for v6 er 30–40.
 * Variant for lyn: plasma (Sci-fi, Space, Cyberpunk, Mech, Futuristic, Robots), storm (War, Military, Post-apocalyptic
 * eller lysstyrke < 0,3), ellers bue. key/deep er spillets palett; grå nøkkelfarge (metning < 0,08) → mono (ingen tint).
 * Runde 40–43: «hand-<appid>» når spillet har en håndlagd ramme og har vært i topp 20 de siste 60 dagene.
 */
const PLASMA_TAGS = new Set(["Sci-fi", "Space", "Cyberpunk", "Mech", "Futuristic", "Robots"]);
const STORM_TAGS = new Set(["War", "Military", "Post-apocalyptic"]);
const CLIP_MIN = 0.15; // uten tagg: bildet må være minst så sikkert for å få annet enn pikselstøv-reserven ved Pixel Graphics
const CLIP_SURE = 0.4; // (rapport 4, B) bildet vinner uansett spesifikk tagg når toppen er minst så sikker …
const CLIP_TAG_MAX = 0.05; // … og taggens tema har høyst så mye i CLIP
const LYN_PLASMA = ["Sci-fi", "Space", "Futuristic", "Robots"];
const LYN_BUE = ["Mech", "Superhero"];
const CLIP_TIE = 0.25; // under dette er bildet svakt: vises som lav conf i rapporten (v7: stopper ikke)
const HORROR_MAX = 0.35; // (rapport 5, B) horror vinner alene bare når bildets topp er under dette …
const DARK_SIGS = new Set(["rain", "ember", "snow"]); // … eller bildet selv er mørkt
const ANIME_LEAD = 0.12; // (rapport 5, A) Anime beholder kirsebærblader når bildet er under 12 pp foran
const HORROR_TAGS = new Set(["Horror", "Psychological Horror", "Gothic", "Zombies", "Lovecraftian"]);
const MONO_SAT = 0.08; // nøkkelfarge med mindre metning: rammen får ingen tint
const HAND_KEEP_DAYS = 60; // håndlagd ramme beholdes så lenge etter siste dag i topp 20
const TOP_WINDOW_DAYS = 30; // topDays30 = dager i topp 20 innen dette vinduet
const pp = (v) => `${Math.round(v * 100)} %`;
const themeCache = new Map();
function energyVariant(appid, tags) {
  const top = tags.slice(0, BG_TAG_DEPTH).map((raw) => (BG_BY_TAG.has(raw) ? raw : BG_ALIAS[raw] || raw));
  if (top.some((n) => PLASMA_TAGS.has(n))) return "plasma";
  const b = gameBrightness(appid);
  if (top.some((n) => STORM_TAGS.has(n)) || (b != null && b < 0.3)) return "storm";
  return "bue";
}
/** Topp 20 i dag = de 20 første radene (vanlig craft, margin, uten ekskluderte) → spillene deres, lagret per datadag. */
function top20Today() {
  const rows = (badges.items || []).filter((it) => it.margin_usd > 0 && it.cost_usd != null && !(poolStatusAll[it.hashname] && poolStatusAll[it.hashname].in_pool === false)).sort((a, b) => b.margin_usd - a.margin_usd).slice(0, 20);
  return [...new Set(rows.map((it) => String(it.appid)))];
}
function updateTopLog() {
  const day = String(badges.updated_at || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
  topLog.days[day] = top20Today();
  const keep = Object.keys(topLog.days).sort().slice(-90);
  topLog.days = Object.fromEntries(keep.map((d) => [d, topLog.days[d]]));
  topLog.generated = new Date().toISOString();
  if (!onlyReport) writeJsonSafe(TOP_LOG, topLog);
}
function topStats(appid) {
  const days = Object.keys(topLog.days).sort();
  if (!days.length) return { topDays30: 0, lastTopDay: null };
  const last = new Date(days[days.length - 1] + "T00:00:00Z").getTime();
  let topDays30 = 0;
  let lastTopDay = null;
  for (const d of days) {
    if (!topLog.days[d].includes(appid)) continue;
    lastTopDay = d;
    if ((last - new Date(d + "T00:00:00Z").getTime()) / 86400000 < TOP_WINDOW_DAYS) topDays30++;
  }
  return { topDays30, lastTopDay };
}
/**
 * Runde 51 (YTELSE-OG-UNDERVARIANTER.md A): 13 undervarianter for Kirsebærblader, lagret som temaets variant
 * «sakura-<navn>» (frameVariant ser bare horror/pixel, så rammene er uendret; BgLife tegner varianten). Rekkefølge: de
 * spesielle først (i topp 20 nå → gull, én lyskilde i bakgrunnene → måne), så spillets nøkkelfarge (HSL) etter tabellen.
 * «Vind» (tagg Action/Sports) gjelder bare når fargen ikke gir en egen variant: Action står på halvparten av spillene og
 * ville ellers spist alle de andre (avvik fra tabellens rekkefølge, sagt fra til Design).
 */
function sakuraVariant(appid, key, tags, stat) {
  const days = Object.keys(topLog.days).sort();
  if (stat.lastTopDay && stat.lastTopDay === days[days.length - 1]) return "sakura-gull";
  const bgs = Object.entries(life.items).filter(([k, e]) => k.startsWith(`${appid}-`) && e.type !== "Emoticon" && e.features && Array.isArray(e.features.lights));
  if (bgs.length && bgs.filter(([, e]) => e.features.lights.length === 1).length * 2 >= bgs.length) return "sakura-maane";
  const vind = tags.slice(0, 15).some((t) => t === "Action" || t === "Sports");
  if (!key) return vind ? "sakura-vind" : "sakura";
  const [h0, sat, l] = hexHsl(key);
  const h = h0 * 360;
  if (l < 0.3) return "sakura-natt";
  if (sat < 0.3 && l > 0.6) return "sakura-pastell";
  if (h >= 330 && l < 0.45) return "sakura-rose";
  if (h >= 280 && h < 330) return "sakura-plomme";
  if (h >= 10 && h < 40 && sat > 0.5) return "sakura-lanterne";
  if (h >= 20 && h < 50 && sat < 0.5) return "sakura-host";
  if (h >= 90 && h < 150) return "sakura-blomst";
  if (h >= 200 && h < 250 && l > 0.6) return "sakura-sno";
  if (h >= 180 && h < 220) return "sakura-hav";
  return vind ? "sakura-vind" : "sakura";
}
function themeFor(appid) {
  if (themeCache.has(appid)) return themeCache.get(appid);
  const t = tagSigFor(appid);
  const c = themeClip[appid];
  const top = c && c.top && c.top.length ? c.top[0] : null; // [signatur, sannsynlighet]
  const cp = (s) => (c && c.p && typeof c.p[s] === "number" ? c.p[s] : 0);
  let sig = null;
  let conf = 0;
  let src = "ingen";
  let review = false;
  let weak = false;
  let variant;
  let why = "";
  const ov = themeOverrides[appid];
  const dom = themeDom[appid];
  const hd = themeHand[appid];
  const hasPixel = t.have.has("Pixel Graphics");
  if (hd && hd.sig && (SIG_NAME[hd.sig] || hd.sig === "ro")) {
    // (rapport 6, v8) rammen er tegnet for hånd etter selve gjenstandsbildet: den sterkeste kilden, også etter topp 20
    sig = hd.sig;
    variant = hd.variant || undefined;
    conf = 1;
    src = "ramme";
    why = `håndlagd ramme ${hd.kind} bestemmer temaet`;
  } else if (ov && ov.sig && (SIG_NAME[ov.sig] || ov.sig === "ro")) {
    sig = ov.sig;
    variant = ov.variant || undefined;
    conf = 1;
    src = "override";
    why = `satt for hånd${ov.note ? ": " + ov.note : ""}`;
  } else if (dom && dom.sig && SIG_NAME[dom.sig]) {
    // Runde 48: designets dom for tema-køen v6 vinner over reglene
    sig = dom.sig;
    variant = dom.variant || undefined;
    conf = 1;
    src = "dom";
    why = dom.note || "designets dom (runde 48)";
  } else if (hasPixel && top) {
    // (rapport 5, C) Pixel Graphics: alltid pikselpartikler, men temaet (farger, lag) kommer fra bildet
    sig = top[1] >= CLIP_MIN ? top[0] : "pixel";
    variant = "pixel";
    conf = Math.max(top[1], 0.5);
    src = "bilde+pixel";
    why = `Pixel Graphics gir pikselpartikler; temaet fra bildet: ${SIG_NAME[sig]} ${pp(top[1])}`;
  } else if (t.sig && top) {
    const specific = t.round === 1;
    const kind = specific ? "spesifikk" : "generell";
    const agree = t.sig === top[0] || cp(t.sig) >= top[1] - 0.05;
    if (agree) {
      sig = t.sig;
      conf = Math.min(0.98, 0.6 + cp(t.sig));
      src = "tagg+bilde";
      why = `${kind} tagg «${t.tag}» og bildet (${pp(cp(t.sig))}) er enige`;
    } else if (!specific) {
      // (rapport 5, A/D) en generell tagg vinner aldri: bildets topp 1, lav conf når bildet er svakt. Unntak: Anime beholder
      // kirsebærblader når bildet er under 12 pp foran
      if (t.name === "Anime" && t.sig === "petal" && top[1] - cp("petal") < ANIME_LEAD) {
        sig = "petal";
        conf = Math.min(0.9, 0.5 + cp("petal"));
        src = "tagg+bilde";
        why = `Anime beholder kirsebærblader: bildet (${SIG_NAME[top[0]]} ${pp(top[1])}) er under ${Math.round(ANIME_LEAD * 100)} pp foran (${pp(cp("petal"))})`;
      } else {
        sig = top[0];
        conf = top[1];
        src = "bilde";
        weak = top[1] < CLIP_TIE;
        why = `generell tagg «${t.tag}» (${SIG_NAME[t.sig]}) teller ikke; bildet: ${SIG_NAME[top[0]]} ${pp(top[1])}${weak ? " (svakt)" : ""}`;
      }
    } else if (HORROR_TAGS.has(t.name)) {
      // (rapport 5, B) horror vinner alene bare når bildet er svakt eller selv mørkt; ellers bildets tema med tåkelag
      if (top[1] < HORROR_MAX || DARK_SIGS.has(top[0])) {
        sig = "fog";
        conf = 0.6;
        src = "tagg";
        why = `«${t.tag}» vinner: bildet er ${top[1] < HORROR_MAX ? `svakt (${SIG_NAME[top[0]]} ${pp(top[1])})` : `selv mørkt (${SIG_NAME[top[0]]} ${pp(top[1])})`}`;
      } else {
        sig = top[0];
        variant = "horror";
        conf = top[1];
        src = "bilde+horror";
        why = `bildet: ${SIG_NAME[top[0]]} ${pp(top[1])} med tåkelag («${t.tag}»)`;
      }
    } else if (top[1] >= CLIP_SURE && cp(t.sig) <= CLIP_TAG_MAX) {
      // (rapport 4, B) bildet er sikkert og taggens tema finnes ikke i det: bildet, uansett tagg
      sig = top[0];
      conf = top[1];
      src = "bilde";
      why = `bildet er sikkert: ${SIG_NAME[top[0]]} ${pp(top[1])}, og spesifikk tagg «${t.tag}» (${SIG_NAME[t.sig]}) har bare ${pp(cp(t.sig))}`;
    } else {
      // (rapport 5, D) to uenige kilder: spesifikk tagg vinner, men spillet sjekkes for hånd
      sig = t.sig;
      conf = 0.5;
      src = "tagg";
      review = true;
      why = `spesifikk tagg «${t.tag}» vinner; bildet mener ${SIG_NAME[top[0]]} (${pp(top[1])}) mot ${pp(cp(t.sig))}`;
    }
  } else if (t.sig) {
    sig = t.sig;
    conf = t.round === 1 ? 0.55 : 0.4;
    src = "tagg";
    why = `taggen «${t.tag}» (bildet er ikke målt)`;
  } else if (top) {
    // (rapport 5, D) svakt bilde alene går til topp 1 med lav conf – ingen kø
    sig = top[0];
    conf = top[1];
    src = "bilde";
    weak = top[1] < CLIP_TIE;
    why = `ingen tagg i kartet; bildet: ${SIG_NAME[top[0]]} ${pp(top[1])}${weak ? " (svakt)" : ""}`;
  } else {
    sig = hasPixel ? "pixel" : "ro";
    why = hasPixel ? "Pixel Graphics, bildet er ikke målt" : "ingen tagg i kartet, og bildet er ikke målt";
  }
  // v9 (Designs svar 15.10): lyn som tiebreaker når bildet er svakt (topp under CLIP_TIE, 25 %): Sci-fi, Space, Futuristic
  // og Robots gir lyn · plasma, Mech og Superhero lyn · bue. Aldri over håndlaget ramme, overstyring, designets dom eller
  // en undervariant (horror/pixel) som allerede er satt.
  if (top && top[1] < CLIP_TIE && !variant && !["ramme", "override", "dom"].includes(src) && sig !== "energy") {
    const tg = ((gameTags[appid] && gameTags[appid].tags) || []).slice(0, 15);
    const plasma = tg.find((x) => LYN_PLASMA.includes(x));
    const bue = !plasma && tg.find((x) => LYN_BUE.includes(x));
    if (plasma || bue) {
      why = `v9: bildet er svakt (${SIG_NAME[top[0]]} ${pp(top[1])}); «${plasma || bue}» gir lyn · ${plasma ? "plasma" : "bue"}`;
      sig = "energy";
      variant = plasma ? "plasma" : "bue";
      src = "tagg+lyn";
      conf = Math.max(conf, 0.5);
    }
  }
  if (sig === "pixel" && variant === "pixel") variant = undefined; // pikselstøv har alt sitt eget
  const tags = (gameTags[appid] && gameTags[appid].tags) || [];
  if (!variant && sig === "energy") variant = (ov && ov.variant) || energyVariant(appid, tags);
  const stat0 = topStats(appid);
  if (!variant && sig === "petal") variant = (ov && ov.variant) || sakuraVariant(appid, (gamePal[appid] || {}).key || null, tags, stat0);
  const pal = gamePal[appid] || {};
  const key = pal.key || null;
  const mono = !!key && hexHsl(key)[1] < MONO_SAT;
  const stat = topStats(appid);
  const hand = handFrames[appid] && (!stat.lastTopDay || (Date.now() - new Date(stat.lastTopDay + "T00:00:00Z").getTime()) / 86400000 <= HAND_KEEP_DAYS) ? `hand-${appid}` : undefined;
  const theme = {
    sig,
    ...(variant && { variant }),
    key,
    deep: pal.deep || null,
    ...(mono && { mono: true }),
    seed: Number(appid),
    conf: +conf.toFixed(2),
    src,
    why,
    ...(t.tag && { tag: t.tag, round: t.round }),
    ...(top && { clip: c.top.slice(0, 3) }),
    ...(review && { review: true }),
    ...(weak && { weak: true }),
    ...(hand && { hand }),
    topDays30: stat.topDays30,
    lastTopDay: stat.lastTopDay,
    v: 1,
  };
  themeCache.set(appid, theme);
  return theme;
}
/** Bakgrunnens life.bg fra spillets tema (runde 37 erstatter runde 30-valget per bilde). «ro» → ingen effekt. */
function bgOfTheme(appid) {
  const th = themeFor(appid);
  if (!th || th.sig === "ro") return null;
  return { sig: th.sig, seed: Number(appid), tint: bgTint(th.sig, th.key, th.variant), tag: th.tag || th.src, ...(th.round && { round: th.round }), ...(th.variant && { variant: th.variant }) };
}
/**
 * Runde 31 (regel 4): klassen kommer fra klassifisereren, ansikt er et TILLEGG (life.face, lagriggen oppå klassens egen
 * bevegelse). Sommerfugl krever CLIP «butterfly» ≥ 0,20, ellers vinger. Overstyring (override.cls) vinner alltid.
 * Runde 33 (v4, A): usikker bare når topp < 0,25 OG under 8 prosentpoeng foran nummer to → «gjenstand» og manuell kø
 * (life.review). Ellers beholdes topp-klassen (CLIP fordeler over 15 klasser, median topp 36 %: v3-grensen 0,35 sendte
 * halvparten til køen).
 */
const UNSURE_TOP = 0.25;
const THIN_COVERAGE = 0.03; // v5 (B): under dette → manuell kø
const UNSURE_MARGIN = 0.08;
function chooseClass(c) {
  if (!c || !c.top || !c.top.length) return { cls: "gjenstand", review: true };
  const p = c.p || Object.fromEntries(c.top);
  const [best, bp] = c.top[0];
  const second = c.top[1] ? c.top[1][1] : 0;
  if (bp < UNSURE_TOP && bp - second < UNSURE_MARGIN) return { cls: "gjenstand", review: true };
  if (best === "sommerfugl" || best === "vinger") return { cls: (p.sommerfugl || 0) >= 0.2 ? "sommerfugl" : "vinger", review: false };
  return { cls: best, review: false };
}
// Runde 31 (regel 6, justert 9. okt): «tomt» = under 0,5 % synlige piksler (alfa > 16). Ensfargede figurer (hvit kube,
// gul mynt, neonpiler, hvite figurer på gjennomsiktig) er ekte innhold, selv om de har én farge og lav kontrast; designets
// «farger ≤ 1 eller kontrast < 0,02» merket dem som tomme (sjekket mot Steams egne filer).
/**
 * Himmel øverst i en bakgrunn (målt på 16:9-bildet: std, snitt, fargetone og metning i øvre tredel). Runde 31 (regel 1):
 * jevn øverst er ikke nok, mørke bilder er alltid jevne. Runde 33 (v4, D): blå topp (hue 180–250°, metning > 0,2) godtas
 * med std < 0,17 (skyer gjør toppen ujevn); lys topp (b ≥ 0,18) beholder std < 0,125. Regnes fra de lagrede tallene, så
 * en endring her krever ingen ny måling.
 */
function skyOf(f) {
  if (!f || f.skyStd == null || f.skyMean == null) return !!(f && f.sky);
  const blue = f.skyHue != null && f.skyHue >= 180 && f.skyHue <= 250 && (f.skySat ?? 0) > 0.2;
  return (blue && f.skyStd < 0.17) || (f.skyMean >= 0.18 && f.skyStd < 0.125);
}
const looksEmpty = (m) => (m.visible ?? m.coverage) < 0.005;
const contentScore = (m) => m.visible ?? m.coverage;
const SHEETS = path.join(root, "tmp", "life_sheets");
const unionBox = (bs) => {
  const x0 = Math.min(...bs.map((b) => b.x));
  const y0 = Math.min(...bs.map((b) => b.y));
  const x1 = Math.max(...bs.map((b) => b.x + b.w));
  const y1 = Math.max(...bs.map((b) => b.y + b.h));
  return { x: +x0.toFixed(3), y: +y0.toFixed(3), w: +(x1 - x0).toFixed(3), h: +(y1 - y0).toFixed(3) };
};
const slugOf = (hashname) => {
  const parts = hashname.split(":");
  return parts.length >= 3 ? `${hashname.split("-")[0]}-${parts[1]}` : null;
};
const life = load(LIFE, { generated: null, recipeVersion: RECIPE_VERSION, items: {} });
life.items = life.items || {};

/** Emoticon-navnet er teksten mellom kolonene i hashname («465510-:rose4u:» → rose4u). */
function emoteName(hashname) {
  const m = /:([^:]+):/.exec(hashname);
  return m ? m[1] : null;
}
function sourceUrl(it) {
  if (it.type === "Emoticon") {
    if (hd[it.hashname]) return { url: "file:" + path.join(root, "public", hd[it.hashname]), kind: "hd" };
    // Uten HD-fil: markedsikonet (Steams 54 px-fil er helt gjennomsiktig for noen emoticons, f.eks. :ThinkingFrog:)
    if (it.icon_url) return { url: `${IMAGE_BASE}${it.icon_url}/360fx360f`, kind: "icon" };
    const n = emoteName(it.hashname);
    return n ? { url: EMOTE_BASE + encodeURIComponent(n), kind: "emote54" } : null;
  }
  return it.icon_url ? { url: `${IMAGE_BASE}${it.icon_url}/640fx360f`, kind: "bg640" } : null;
}

async function fetchBuffer(url) {
  if (url.startsWith("file:")) return fs.readFileSync(url.slice(5));
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (res.status === 429 || res.status >= 500) throw new Error("HTTP " + res.status);
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (i === 2) throw e;
      await sleep(3000 * (i + 1));
    }
  }
  return null;
}

/* ---------- steg 2: mål ---------- */
function palette(px, w, h) {
  // runde 6: beste piksel = key; deep = mørkeste med sat > 0,12, dempet til 90 %
  let best = -1;
  let key = null;
  let deepL = 2;
  let deep = null;
  for (let i = 0; i < w * h; i++) {
    const r = px[i * 4];
    const g = px[i * 4 + 1];
    const b = px[i * 4 + 2];
    const a = px[i * 4 + 3];
    if (a < 128) continue;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 510;
    const sat = max > 0 ? (max - min) / max : 0;
    const score = sat * (1 - Math.abs(l - 0.55) * 1.4);
    if (score > best) {
      best = score;
      key = hex(r, g, b);
    }
    if (sat > 0.12 && l < deepL) {
      deepL = l;
      deep = hex(r * 0.9, g * 0.9, b * 0.9);
    }
  }
  if (best < 0.2) key = null;
  return [key, deep ?? (key ? "#0b1420" : null)];
}

async function measure(buf, type) {
  const base = sharp(buf).ensureAlpha();
  const meta = await base.metadata();
  // palett på 18 × 18
  const pal = await base.clone().resize(18, 18, { fit: "fill" }).raw().toBuffer();
  const [key, deep] = palette(pal, 18, 18);
  // målinger på maks 192 px bredde (bevarer sideforhold)
  const W = Math.min(192, meta.width || 192);
  const img = base.clone().resize(W, null, { fit: "inside" });
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const L = new Float32Array(w * h);
  const A = new Uint8Array(w * h);
  let n = 0;
  let vis = 0;
  let sumL = 0;
  let sumS = 0;
  const bins = new Map();
  const ls = [];
  for (let i = 0; i < w * h; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const a = data[i * 4 + 3];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 510;
    L[i] = l;
    if (a > 16) vis++;
    if (a < 128) continue;
    A[i] = 1;
    n++;
    sumL += l;
    sumS += max > 0 ? (max - min) / max : 0;
    ls.push(l);
    const bin = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5); // 8 nivåer per kanal
    bins.set(bin, (bins.get(bin) || 0) + 1);
  }
  if (!n && !vis) return null;
  if (!n) n = 1; // bare halvgjennomsiktig innhold: målingene under blir nøytrale, synligheten står
  ls.sort((a, b) => a - b);
  const p = (q) => ls[Math.min(ls.length - 1, Math.floor(q * ls.length))];
  const contrast = ls.length ? +(p(0.9) - p(0.1)).toFixed(3) : 0; // bare halvgjennomsiktig: ingen målbar kontrast
  let colors = 0;
  for (const c of bins.values()) if (c / n >= 0.03) colors++;
  const out = { palette: [key, deep], brightness: +(sumL / n).toFixed(3), saturation: +(sumS / n).toFixed(3), contrast, colors, coverage: +(n / (w * h)).toFixed(3), visible: +(vis / (w * h)).toFixed(4), features: { sky: false, lights: [], face: 0 } };
  if (type !== "Emoticon") {
    // sky: øvre tredel lav varians (lys eller mørk himmel)
    const top = Math.max(1, Math.floor(h / 3));
    let s1 = 0;
    let s2 = 0;
    let m = 0;
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let ss = 0;
    for (let y = 0; y < top; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const l = L[i];
        s1 += l;
        s2 += l * l;
        m++;
        const r = data[i * 4];
        const g = data[i * 4 + 1];
        const b = data[i * 4 + 2];
        sr += r;
        sg += g;
        sb += b;
        const mx = Math.max(r, g, b);
        ss += mx > 0 ? (mx - Math.min(r, g, b)) / mx : 0;
      }
    const mean = s1 / m;
    const std = Math.sqrt(Math.max(0, s2 / m - mean * mean));
    const [hue] = rgbToHsl(sr / m, sg / m, sb / m);
    const skyHue = Math.round(hue * 360);
    const skySat = ss / m;
    let a1 = 0;
    let a2 = 0;
    for (let i = 0; i < w * h; i++) {
      a1 += L[i];
      a2 += L[i] * L[i];
    }
    const am = a1 / (w * h);
    out.features.stdAll = +Math.sqrt(Math.max(0, a2 / (w * h) - am * am)).toFixed(4);
    // Runde 55: topp 1 % lysstyrke (p99). Tomhet bare når bildet ikke har lyspunkter (p99 < 0,2)
    out.features.p99 = p99Of(L);
    out.features.skyStd = +std.toFixed(3);
    out.features.skyMean = +mean.toFixed(3);
    out.features.skyHue = skyHue;
    out.features.skySat = +skySat.toFixed(3);
    out.features.sky = skyOf(out.features);
    // lights: sammenhengende flekker med l > 0,85, hver < 2 % av arealet; de 6 største, som brøker (x, y)
    const seen = new Uint8Array(w * h);
    const comps = [];
    const stack = [];
    for (let i = 0; i < w * h; i++) {
      if (seen[i] || L[i] <= 0.85) continue;
      let size = 0;
      let sx = 0;
      let sy = 0;
      let peak = 0;
      stack.push(i);
      seen[i] = 1;
      while (stack.length) {
        const j = stack.pop();
        size++;
        const x = j % w;
        const y = (j - x) / w;
        sx += x;
        sy += y;
        if (L[j] > peak) peak = L[j];
        const nb = [j - 1, j + 1, j - w, j + w];
        for (const k of nb) {
          if (k < 0 || k >= w * h || seen[k]) continue;
          if ((k === j - 1 && x === 0) || (k === j + 1 && x === w - 1)) continue;
          if (L[k] > 0.85) {
            seen[k] = 1;
            stack.push(k);
          }
        }
      }
      if (size / (w * h) < 0.02 && size >= 2) comps.push({ x: +(sx / size / w).toFixed(3), y: +(sy / size / h).toFixed(3), size, peak });
    }
    comps.sort((a, b) => b.size - a.size);
    out.features.lights = comps.slice(0, 6).map((c) => [c.x, c.y]);
    out.features.lightCount = comps.length;
  }
  return out;
}

/* ---------- steg 4: oppskrift ---------- */
/**
 * Runde 29: én oppskrift per KLASSE (design/12-bildeliv-typer.dc.html). Navnet er «Klasse: bevegelse»; frontend leser
 * life.cls og life.rig/parts/pivot, navnet er for rapporten og overstyringer. Hver klasse har en reserve som er en
 * helkroppsbevegelse som passer motivet – aldri bare svev.
 */
function emoticonRecipe(entry) {
  const parts = entry.parts || [];
  const kinds = new Set(parts.map((p) => p.kind));
  switch (entry.cls) {
    case "ansikt":
      return entry.rig ? "Ansikt: blunker og snakker" : "Ansikt: puster";
    case "dyr":
      if (kinds.has("tail")) return "Dyr: halen logrer";
      if (kinds.has("ear")) return "Dyr: ørene vipper";
      if (kinds.has("wing")) return "Dyr: vingene slår";
      return entry.rig ? "Dyr: blunker" : "Dyr: nikker";
    case "våpen":
      return "Våpen: svinges";
    case "hjerte":
      return "Hjerte: slår";
    case "blomst":
      return "Blomst: svaier";
    case "stjerne":
      return "Glitter: blinker";
    case "sommerfugl":
      return "Sommerfugl: flakser";
    case "vinger":
      return "Vinger: slår";
    case "hånd":
      return "Hånd: vinker";
    case "mat":
      return "Mat: gelé";
    case "flagg":
      return "Flagg: vaier";
    case "tekst":
      return "Tekst: bokstavene";
    case "krystall":
      return "Krystall: fanger lys";
    default:
      return "Gjenstand: hviler og ristes";
  }
}

/** Lysstyrken som bare 1 % av pikslene er over (histogram, 256 trinn) */
function p99Of(L) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < L.length; i++) hist[Math.min(255, Math.floor(L[i] * 256))]++;
  let need = Math.ceil(L.length * 0.01);
  for (let b = 255; b >= 0; b--) {
    need -= hist[b];
    if (need <= 0) return +(b / 255).toFixed(3);
  }
  return 0;
}

function chooseRecipe(entry, type) {
  const f = entry.features || {};
  if ((entry.status || "ok") !== "ok") return "Ro (kilde)";
  if (type === "Emoticon") return emoticonRecipe(entry);
  // Runde 44 («Tomhet»): helt svart og fargeløst bilde er motivet (Arcane Raise) – ingen bloom, ingen partikler utover rammen.
  // Runde 55: håndlaget heltebilde overstyrer, og bilder med lyspunkter (p99 ≥ 0,2, f.eks. stjerner) er aldri Tomhet;
  // uten målt p99 brukes lyspunktene fra målingen (minst ett = ikke Tomhet)
  const lit = typeof f.p99 === "number" ? f.p99 >= 0.2 : (f.lights || []).length > 0;
  if (entry.brightness < 0.03 && (entry.saturation ?? 0) < 0.03 && !entry.hero && !lit) return "Tomhet";
  const lights = (f.lights || []).length;
  if (f.face > 0.15) return "Portrett";
  if (entry.brightness < 0.25 && f.sky && lights === 1) return "Natt + måne";
  // Runde 31 (regel 1–2): mørk + drivbånd krever b < 0,12 og ny himmel; himmel + lys krever himmel og minst ett lys
  if (entry.brightness < 0.12 && f.sky) return "Mørk + drivbånd";
  if (f.sky && lights >= 1) return "Himmel + lys";
  if (entry.brightness > 0.55) return "Lys dag";
  if (entry.saturation > 0.7 && !f.sky && !(f.face > 0)) return "Abstrakt";
  return "Ro";
}

/* ---------- rapport ---------- */
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}
/**
 * Rapport v3 (runde 31): kan åpnes hvor som helst (alle bildeadresser er absolutte: Steams CDN og den publiserte siden;
 * kontrollarkene for riggene er bakt inn som små WebP-bilder). Viser alle i klasser under 80, et tilfeldig (men stabilt)
 * utvalg i de store, «Manuell kø» (life.review og life.status ≠ ok), per klasse hvor mange som er lagrigget og har
 * ansikt oppå, og hvilken Steam-tagg som valgte bakgrunnssignaturen. Uten --report-all viser emoticon- og
 * bakgrunnsdelen bare det som er nytt siden forrige kjøring med nye gjenstander (morgenrapporten).
 */
const SITE = "https://steam-badges.vercel.app";
const SIG_NAME = {
  snow: "Snø / aske",
  fog: "Tåke + lyn",
  neon: "Neon-puls",
  petal: "Kirsebærblader",
  rays: "Lysstråler",
  rain: "Regn",
  ember: "Glør",
  heat: "Varmeflimmer",
  water: "Vannkrusning",
  stars: "Stjernehimmel",
  glitch: "Glitch",
  leaf: "Løv",
  bubble: "Bobler",
  pixel: "Pikselstøv",
  energy: "Lyn / energi",
  ro: "Ro (ingen signatur)",
};
// Stabil «tilfeldig» rekkefølge: FNV-1a av hashname (samme utvalg hver gang, uavhengig av rekkefølgen i dataene)
function fnv(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
const sample = (list, n) => (list.length <= n ? list : [...list].sort((a, b) => fnv(a.hashname) - fnv(b.hashname)).slice(0, n));
// Uten 4×-fil: markedsbildet (finnes alltid); emoticonlarge-adressen mangler for noen (404, f.eks. :pm_pussy:)
const emoImg = (r) => (hd[r.hashname] ? SITE + hd[r.hashname] : r.icon_url ? `${IMAGE_BASE}${r.icon_url}/128fx128f` : EMOTE_BASE + encodeURIComponent(emoteName(r.hashname) || ""));
const bgImg = (r) => (r.icon_url ? `${IMAGE_BASE}${r.icon_url}/384fx216f` : "");
async function sheetData(slug, suffix) {
  const p = path.join(SHEETS, `${slug}${suffix}.png`);
  if (!fs.existsSync(p)) return null;
  try {
    const buf = await sharp(p).resize({ width: 420, withoutEnlargement: true }).webp({ quality: 50 }).toBuffer();
    return "data:image/webp;base64," + buf.toString("base64");
  } catch {
    return null;
  }
}

async function writeReport(allRows) {
  const lastNew = life.lastNew || null;
  const scope = reportAll ? allRows : allRows.filter((r) => lastNew && r.life.firstSeen === lastNew);
  const inScope = new Set(scope);
  const emo = allRows.filter((r) => r.type === "Emoticon");
  const bgs = allRows.filter((r) => r.type !== "Emoticon");
  const statusOf = (r) => r.life.status || "ok";
  const queue = allRows.filter((r) => r.life.review || r.life.thin || statusOf(r) !== "ok");

  const card = async (r, opts = {}) => {
    const l = r.life;
    const isEmo = r.type === "Emoticon";
    const img = isEmo ? emoImg(r) : bgImg(r);
    const f = l.features || {};
    const lights = isEmo ? "" : (f.lights || []).map(([x, y]) => `<div class="dot" style="left:${(x * 100).toFixed(1)}%;top:${(y * 100).toFixed(1)}%"></div>`).join("");
    // v4: topp tre CLIP-klasser og marginen (topp minus nummer to, prosentpoeng) som avgjør «usikker»
    const top = l.clsTop ? l.clsTop.slice(0, 3).map(([c, p]) => `${c} ${Math.round(p * 100)} %`).join(", ") + (l.clsTop.length > 1 ? ` · margin ${Math.round((l.clsTop[0][1] - l.clsTop[1][1]) * 100)} pp` : "") : "";
    const nums = isEmo
      ? `${top ? "CLIP: " + top + " · " : ""}b ${l.brightness} · kontrast ${l.contrast} · farger ${l.colors} · dekning ${l.coverage}`
      : `b ${l.brightness} · s ${l.saturation} · himmel ${f.sky ? "ja" : "nei"} (std ${f.skyStd}, b ${f.skyMean}, hue ${f.skyHue ?? "–"}) · lys ${f.lightCount ?? 0}`;
    const tags = [];
    if (isEmo && l.face) tags.push(`<em class="ok">ansikt oppå (lagrigg)</em>`);
    if (isEmo && l.rig === false && l.rigReason) tags.push(`<em>ingen ansiktsrigg: ${esc(l.rigReason)}</em>`);
    if (isEmo && l.parts && l.parts.length) tags.push(`<em class="ok">deler: ${esc([...new Set(l.parts.map((p) => p.kind + (p.side ? " " + p.side : "")))].join(", "))}</em>`);
    if (l.review) tags.push(`<em class="warn">usikker klasse → gjenstand</em>`);
    if (l.thin) tags.push(`<em class="warn">nesten tom: figuren dekker ${Math.round((l.coverage ?? 0) * 1000) / 10} %</em>`);
    if (l.clsFrom === "ansiktsrigg") tags.push(`<em class="ok">klasse fra ansiktsriggen (var gjenstand)</em>`);
    if (l.hand) tags.push(`<em class="ok">håndmalt (${l.hand.layers.length} lag)</em>`);
    if (statusOf(r) !== "ok") tags.push(`<em class="warn">${esc(statusOf(r))}</em>`);
    if (l.altSource) tags.push(`<em class="warn">annen kilde har innhold</em>`);
    if (l.override) tags.push(`<em>override</em>`);
    const slug = isEmo ? slugOf(r.hashname) : null;
    const sheets = [];
    if (slug && opts.sheets) {
      for (const suf of ["", "--parts"]) {
        const d = await sheetData(slug, suf);
        if (d) sheets.push(`<img class="sheet" src="${d}" alt="">`);
      }
    }
    return `<figure class="${isEmo ? "emo" : "bg"} ${sheets.length ? "has-sheet" : ""}" style="--k:${(l.palette && l.palette[0]) || "#7cc4f5"};--d:${(l.palette && l.palette[1]) || "#0b1420"}">
  <div class="pic"><img src="${esc(img)}" loading="lazy" alt="">${lights}</div>
  <figcaption><b>${esc(r.name)}</b><span>${esc(r.game)} · ${esc(l.recipe || "")}</span><small>${esc(nums)}</small>${tags.join("")}</figcaption>
  ${sheets.join("\n")}
</figure>`;
  };

  // Emoticons per klasse
  const byCls = {};
  for (const r of emo) (byCls[r.life.cls || "?"] = byCls[r.life.cls || "?"] || []).push(r);
  const clsOrder = Object.entries(byCls).sort((a, b) => b[1].length - a[1].length);
  const clsStats = clsOrder.map(([k, v]) => ({ k, n: v.length, rig: v.filter((r) => r.life.rig && r.life.rig.files).length, face: v.filter((r) => r.life.face).length, parts: v.filter((r) => r.life.parts && r.life.parts.length).length, review: v.filter((r) => r.life.review).length }));
  let emoSections = "";
  for (const [k, all] of clsOrder) {
    const v = all.filter((r) => inScope.has(r));
    if (!v.length) continue;
    const s = clsStats.find((x) => x.k === k);
    const shown = sample(v, PER_GROUP);
    const cards = [];
    for (const r of shown) cards.push(await card(r, { sheets: true }));
    emoSections += `<h2 id="k-${esc(k)}">${esc(k)} <small>${all.length} · lagrigget ${s.rig} · ansikt oppå ${s.face} · deler ${s.parts}${s.review ? " · usikre " + s.review : ""}</small></h2>
<p class="meta">${shown.length < v.length ? `Tilfeldig utvalg: ${shown.length} av ${v.length}.` : `Alle ${v.length}.`}</p><div class="grid">${cards.join("\n")}</div>`;
  }
  // Bakgrunner per oppskrift
  const byRec = {};
  for (const r of bgs) (byRec[r.life.recipe] = byRec[r.life.recipe] || []).push(r);
  let bgSections = "";
  for (const [k, all] of Object.entries(byRec).sort((a, b) => b[1].length - a[1].length)) {
    const v = all.filter((r) => inScope.has(r));
    if (!v.length) continue;
    const shown = sample(v, PER_GROUP);
    const cards = [];
    for (const r of shown) cards.push(await card(r));
    bgSections += `<h2 id="b-${esc(k.replace(/\W+/g, "-"))}">${esc(k)} <small>${all.length} bakgrunner</small></h2>
<p class="meta">${shown.length < v.length ? `Tilfeldig utvalg: ${shown.length} av ${v.length}.` : `Alle ${v.length}.`}</p><div class="grid">${cards.join("\n")}</div>`;
  }
  // Manuell kø
  const qCards = [];
  for (const r of queue) qCards.push(await card(r, { sheets: false }));
  // Bakgrunnsliv: ett kort per spill, gruppert per signatur, med taggen som valgte den
  const games = {};
  for (const r of bgs) {
    const appid = String(r.hashname).split("-")[0];
    const k = r.life.bg ? r.life.bg.sig : "ro";
    const g = (games[k] = games[k] || new Map());
    if (!g.has(appid)) g.set(appid, r);
  }
  const gameCard = (r) => {
    const appid = String(r.hashname).split("-")[0];
    const t = gameTags[appid];
    const bg = r.life.bg;
    const round = bg && bg.round === 1 ? " · runde 1 (spesifikk)" : bg && bg.round === 2 ? " · runde 2 (generell)" : "";
    const why = bg ? (r.life.override && "bg" in r.life.override ? "valgt i designpakken (override)" : bg.tag ? `valgt av: ${bg.tag}${round}` : "") : `ingen: ${statusOf(r)}`;
    return `<figure class="bg"><div class="pic"><img src="${esc(bgImg(r))}" loading="lazy" alt=""></div><figcaption><b>${esc(r.game)}</b><span class="why">${esc(why)}</span><small>${esc(t && t.tags ? t.tags.slice(0, 8).join(" · ") : "ingen tagger")}</small>${bg ? `<small><i style="display:inline-block;width:10px;height:10px;border-radius:50%;vertical-align:-1px;background:${esc(bg.tint)}"></i> ${esc(bg.tint)} · seed ${bg.seed}</small>` : ""}</figcaption></figure>`;
  };
  const sigOrder = Object.entries(games).sort((a, b) => (a[0] === "ro" ? 1 : b[0] === "ro" ? -1 : b[1].size - a[1].size));
  const nGames = new Set(bgs.map((r) => String(r.hashname).split("-")[0])).size;
  const perGame = [...Object.values(games)].flatMap((g) => [...g.values()]);
  const byRound = { 1: 0, 2: 0, bilde: 0, annet: 0 };
  for (const r of perGame) {
    const b = r.life.bg;
    if (b && b.round) byRound[b.round]++;
    else if (b && String(b.tag || "").startsWith("bilde")) byRound.bilde++;
    else byRound.annet++;
  }
  const bgLifeHtml = `<h2 id="bakgrunnsliv">Bakgrunnsliv <small>signatur per spill · ${nGames} spill · kartet ovenfra: runde 1 (spesifikk tagg) ${byRound[1]} · runde 2 (generell tagg) ${byRound[2]} · etter bildet ${byRound.bilde} · override/ro ${byRound.annet}</small></h2><div class="totals">${sigOrder.map(([k, g]) => `<a href="#s-${k}">${esc(SIG_NAME[k] || k)} <b>${g.size}</b></a>`).join("")}</div>` +
    sigOrder.map(([k, g]) => `<h2 id="s-${k}">${esc(SIG_NAME[k] || k)} <small>${g.size} spill</small></h2><div class="grid">${[...g.values()].map(gameCard).join("\n")}</div>`).join("\n");

  // Runde 37: «Tema per spill» – ett kort per spill (samlekort i en ring i nøkkelfargen + bakgrunnen ved siden av),
  // gruppert per tema, med hva som avgjorde (tagg, bilde, begge), CLIP-topp 3, variant, håndlagd ramme og topp 20-dager.
  // Tema-køen: spesifikk tagg mot uenig bilde (manuell sjekk).
  const themes = life.games || {};
  const firstBg = new Map();
  for (const r of bgs) {
    const a = String(r.hashname).split("-")[0];
    if (!firstBg.has(a) && r.icon_url) firstBg.set(a, r);
  }
  const gameName = (a) => ((badges.games || {})[a] && badges.games[a].game) || (firstBg.get(a) && firstBg.get(a).game) || a;
  const themeCard = (a) => {
    const th = themes[a];
    const g = (badges.games || {})[a] || {};
    const card = ((g.cards_art && g.cards_art.length ? g.cards_art : iconCards[a]) || []).find((c) => !c.foil);
    const bg = firstBg.get(a);
    const name = th.sig === "ro" ? "Ro" : `${SIG_NAME[th.sig] || th.sig}${th.variant ? " · " + th.variant : ""}`;
    const tags = [];
    tags.push(`<em class="${th.src === "tagg+bilde" ? "ok" : th.src === "ingen" ? "warn" : ""}">${esc(th.src)} · sikkerhet ${pp(th.conf)}</em>`);
    if (th.review) tags.push(`<em class="warn">tema-kø: taggen og bildet er uenige</em>`);
    if (th.weak) tags.push(`<em class="warn">svakt bilde (lav conf)</em>`);
    if (th.variant === "horror" || th.variant === "pixel") tags.push(`<em class="ok">variant ${esc(th.variant)}</em>`);
    if (th.hand) tags.push(`<em class="ok">håndlagd ramme ${esc(th.hand)}</em>`);
    if (th.mono) tags.push(`<em>mono (grå nøkkelfarge, ingen tint)</em>`);
    const clip = th.clip ? th.clip.map(([s, p]) => `${SIG_NAME[s] || s} ${pp(p)}`).join(", ") : "ikke målt";
    const t = gameTags[a];
    return `<figure class="theme" style="--k:${esc(th.key || "#7cc4f5")};--d:${esc(th.deep || "#0b1420")}">
  <div class="pics"><div class="ring"><span>${card ? `<img src="${IMAGE_BASE}${esc(card.icon)}/128fx128f" loading="lazy" alt="">` : ""}</span></div><div class="pic">${bg ? `<img src="${esc(bgImg(bg))}" loading="lazy" alt="">` : ""}</div></div>
  <figcaption><b>${esc(gameName(a))}</b><span class="why">${esc(name)} · ${esc(th.why)}</span><small>CLIP: ${esc(clip)}</small><small>${esc(t && t.tags ? t.tags.slice(0, 8).join(" · ") : "ingen tagger")}</small><small>topp 20: ${th.topDays30} av siste ${TOP_WINDOW_DAYS} dager${th.lastTopDay ? ", sist " + th.lastTopDay : ""} · seed ${th.seed}</small>${tags.join("")}</figcaption>
</figure>`;
  };
  const byTheme = {};
  for (const [a, th] of Object.entries(themes)) (byTheme[th.sig] = byTheme[th.sig] || []).push(a);
  const themeOrder = Object.entries(byTheme).sort((x, y) => (x[0] === "ro" ? 1 : y[0] === "ro" ? -1 : y[1].length - x[1].length));
  const themeQueue = Object.keys(themes).filter((a) => themes[a].review);
  const srcCount = {};
  for (const th of Object.values(themes)) srcCount[th.src] = (srcCount[th.src] || 0) + 1;
  const candidates = Object.entries(themes).filter(([, th]) => th.topDays30 >= 7).sort((x, y) => y[1].topDays30 - x[1].topDays30);
  const themeHtml = `<h2 id="tema">Tema per spill <small>${Object.keys(themes).length} spill · tagg+bilde ${srcCount["tagg+bilde"] || 0} · bare tagg ${srcCount.tagg || 0} · bare bilde ${srcCount.bilde || 0} · ingen ${srcCount.ingen || 0} · tema-kø ${themeQueue.length}</small></h2>
<div class="totals">${themeOrder.map(([k, v]) => `<a href="#t-${k}">${esc(SIG_NAME[k] || k)} <b>${v.length}</b></a>`).join("")}</div>
<p class="meta">Kandidater til håndlagd ramme (≥ 7 dager i topp 20 siste ${TOP_WINDOW_DAYS}): ${candidates.length ? candidates.map(([a, th]) => `${esc(gameName(a))} (${th.topDays30}${th.hand ? ", har" : ""})`).join(" · ") : "ingen ennå (loggen startet " + (Object.keys(topLog.days).sort()[0] || "–") + ")"}</p>
<h2 id="tema-ko">Tema-kø <small>${themeQueue.length} · v7: bare to uenige kilder (spesifikk tagg mot bilde) · svake bilder (${Object.values(themes).filter((t) => t.weak).length}) går til topp 1 med lav conf · varianter: horror ${Object.values(themes).filter((t) => t.variant === "horror").length}, pixel ${Object.values(themes).filter((t) => t.variant === "pixel").length} · dommer fra runde 48: ${srcCount.dom || 0}</small></h2><div class="grid">${themeQueue.map(themeCard).join("\n")}</div>
${themeOrder.map(([k, v]) => `<h2 id="t-${k}">${esc(SIG_NAME[k] || k)} <small>${v.length} spill</small></h2><div class="grid">${v.map(themeCard).join("\n")}</div>`).join("\n")}`;

  const rigged = emo.filter((r) => r.life.rig && r.life.rig.files).length;
  const faced = emo.filter((r) => r.life.face).length;
  const statTable = `<table class="stats"><tr><th>klasse</th><th>antall</th><th>lagrigget</th><th>ansikt oppå</th><th>deler</th><th>usikre</th></tr>${clsStats.map((s) => `<tr><td><a href="#k-${esc(s.k)}">${esc(s.k)}</a></td><td>${s.n}</td><td>${s.rig}</td><td>${s.face}</td><td>${s.parts}</td><td>${s.review}</td></tr>`).join("")}</table>`;
  const html = `<!doctype html><html lang="no"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bildeliv – rapport v${RECIPE_VERSION}</title>
<style>
body{margin:0;padding:24px;background:#06090d;color:#eaf1f8;font:13px/1.5 Manrope,system-ui,sans-serif}
a{color:#7cc4f5}
h1{font:28px/1.1 "Instrument Serif",Georgia,serif;margin:0 0 6px}h2{font:22px/1.1 "Instrument Serif",Georgia,serif;margin:36px 0 8px}h2 small{color:#6b849e;font:12px/1.4 system-ui}
nav,.totals{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 8px}nav a,.totals a{color:#b9d2e5;text-decoration:none;border:1px solid #1e2c3b;border-radius:999px;padding:4px 10px;font:10px/1.6 ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase}nav a b,.totals a b{color:#fff}
.kpi{display:flex;flex-wrap:wrap;gap:10px;margin:14px 0}.kpi div{border:1px solid #1e2c3b;border-radius:10px;padding:8px 12px;background:#0d131b}.kpi b{display:block;font-size:20px}.kpi span{color:#8fabc2;font-size:11px}
table.stats{border-collapse:collapse;margin:8px 0 4px}table.stats td,table.stats th{border-bottom:1px solid #16212c;padding:4px 12px;text-align:right;font:12px ui-monospace,monospace}table.stats th{color:#6b849e;font-weight:400}table.stats td:first-child,table.stats th:first-child{text-align:left}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
figure{margin:0;border:1px solid #1e2c3b;border-radius:10px;overflow:hidden;background:#0d131b}
.pic{position:relative;aspect-ratio:16/10;background:radial-gradient(60% 80% at 14% 100%,color-mix(in srgb,var(--k) 40%,transparent) 0%,transparent 56%),linear-gradient(160deg,var(--d) 0%,#070b10 100%)}
.bg .pic img{width:100%;height:100%;object-fit:cover;display:block}
.emo .pic{aspect-ratio:1/1}.emo .pic img{position:absolute;inset:14%;width:72%;height:72%;object-fit:contain}
.dot{position:absolute;width:8px;height:8px;margin:-4px 0 0 -4px;border-radius:50%;background:#fff;box-shadow:0 0 0 2px rgba(255,210,138,.8)}
figcaption{padding:8px 10px;display:grid;gap:2px}figcaption span{color:#8fabc2;font-size:11px}figcaption span.why{color:#ffd28a}figcaption small{color:#6b849e;font:10px/1.5 ui-monospace,monospace}figcaption em{color:#8fabc2;font:10px ui-monospace,monospace;font-style:normal}figcaption em.ok{color:#7fd8a4}figcaption em.warn{color:#e8a33d}
figure.has-sheet{grid-column:span 2}figure.has-sheet .sheet{width:100%;display:block;border-top:1px solid #1e2c3b}
figure.theme .pics{display:grid;grid-template-columns:96px 1fr;gap:8px;padding:8px 8px 0;align-items:center}figure.theme .ring{width:96px;aspect-ratio:1;border-radius:12px;padding:3px;background:conic-gradient(from 0deg,color-mix(in srgb,var(--k) 30%,transparent),var(--k) 25%,#fff 32%,var(--k) 40%,color-mix(in srgb,var(--k) 30%,transparent) 60%,var(--k) 80%,color-mix(in srgb,var(--k) 30%,transparent))}figure.theme .ring span{display:block;width:100%;height:100%;border-radius:9px;background:var(--d);overflow:hidden}figure.theme .ring img{width:100%;height:100%;object-fit:cover;display:block}figure.theme .pic{aspect-ratio:16/9;border-radius:8px;overflow:hidden}figure.theme .pic img{width:100%;height:100%;object-fit:cover;display:block}
p.meta{color:#6b849e;margin:0 0 8px}
</style>
<h1>Bildeliv – rapport v${RECIPE_VERSION}</h1>
<p class="meta">${new Date().toISOString().slice(0, 16).replace("T", " ")} · beslutningstabell v${RECIPE_VERSION} · ${reportAll ? "alle gjenstander" : "nye siden " + (lastNew ? lastNew.replace("T", " ") : "–")} · bilder lastes fra Steams CDN og ${SITE} (rapporten kan åpnes hvor som helst)</p>
<div class="kpi"><div><b>${allRows.length}</b><span>gjenstander</span></div><div><b>${emo.length}</b><span>emoticons</span></div><div><b>${bgs.length}</b><span>bakgrunner</span></div><div><b>${rigged}</b><span>lagrigget</span></div><div><b>${faced}</b><span>med ansikt oppå</span></div><div><b>${queue.length}</b><span>i manuell kø</span></div><div><b>${nGames - ((games.ro && games.ro.size) || 0)} / ${nGames}</b><span>spill med bakgrunnssignatur</span></div><div><b>${Object.keys(themes).length - ((byTheme.ro && byTheme.ro.length) || 0)} / ${Object.keys(themes).length}</b><span>spill med tema</span></div><div><b>${themeQueue.length}</b><span>i tema-kø</span></div></div>
<nav><a href="#ko">Manuell kø <b>${queue.length}</b></a><a href="#tema-ko">Tema-kø <b>${themeQueue.length}</b></a>${clsOrder.map(([k, v]) => `<a href="#k-${esc(k)}">${esc(k)} <b>${v.length}</b></a>`).join("")}<a href="#bakgrunner">Bakgrunner</a><a href="#bakgrunnsliv">Bakgrunnsliv</a><a href="#tema">Tema per spill</a></nav>
${statTable}
<h2 id="ko">Manuell kø <small>${queue.length} · usikker klasse (topp under 25 % og under 8 pp foran nummer to), figuren dekker under 3 % eller status som ikke er ok</small></h2><div class="grid">${qCards.join("\n")}</div>
<h2 id="emoticons">Emoticons per klasse</h2>
${emoSections}
<h2 id="bakgrunner">Bakgrunner per oppskrift</h2>
${bgSections}
${bgLifeHtml}
${themeHtml}
</html>`;
  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, html);
}

/* ---------- hovedløp ---------- */
(async () => {
  // Gjenstandene jobben dekker: funn (eller alle fulgte med --all) + hele poolen til spill med funn, så hver nye
  // bakgrunn og emoticon i et nytt spill får liv samme natt. Pool-gjenstander mangler ofte icon_url i badges.json;
  // da brukes icons.json (samme reserve som split-games.js).
  // Funnene får samme reserve fra icons.json som resten av poolen (15. okt: Brothel Tycoon «Yvonne» manglet icon_url i badges.json)
  const base = (badges.items || []).filter((it) => (all || it.margin_usd > 0) && it.hashname).map((it) => (it.icon_url ? it : { ...it, icon_url: iconCache[it.hashname] || null }));
  const items = [...base];
  if (!onlyFunn) {
    const seen = new Set(base.map((it) => it.hashname));
    const apps = new Set(base.filter((it) => it.margin_usd > 0).map((it) => it.appid));
    for (const appid of apps) {
      const g = (badges.games || {})[appid];
      for (const it of (g && g.items) || []) {
        if (!it.hashname || seen.has(it.hashname)) continue;
        seen.add(it.hashname);
        items.push({ ...it, appid, game: g.game, icon_url: it.icon_url || iconCache[it.hashname] || null });
      }
    }
  }
  // Steg 1: oppdag
  const queue = items.filter((it) => {
    const cur = life.items[it.hashname];
    const src = sourceUrl(it);
    if (!src) return false;
    return !cur || cur.icon !== (it.icon_url || null) || cur.sourceKind !== src.kind || cur.measureVersion !== MEASURE_VERSION || (it.type === "Emoticon" && cur.visible == null);
  });
  const todo = queue.slice(0, limit);
  console.log(`Gjenstander: ${items.length} (${all ? "alle fulgte" : onlyFunn ? "funn" : "funn + poolene"}). Nye/endrede å måle: ${queue.length}${todo.length < queue.length ? ` (tar ${todo.length})` : ""}.`);
  let newCount = 0;
  if (!onlyRecipes && !onlyReport) {
    let done = 0;
    let failed = 0;
    for (const it of todo) {
      const src = sourceUrl(it);
      try {
        const buf = await fetchBuffer(src.url);
        if (!buf) throw new Error("ingen fil");
        let m = await measure(buf, it.type);
        if (!m && it.type === "Emoticon") {
          // helt gjennomsiktig: prøv de andre kildene; finnes ingenting, merkes den «kilde mangler» (vises uten effekter)
          for (const url of [emoteName(it.hashname) && EMOTE_BASE + encodeURIComponent(emoteName(it.hashname)), it.icon_url && `${IMAGE_BASE}${it.icon_url}`].filter(Boolean)) {
            await sleep(SLEEP_MS); // samme pause som alle andre kall mot Steam
            const b = await fetchBuffer(url).catch(() => null);
            m = b ? await measure(b, it.type).catch(() => null) : null;
            if (m) break;
          }
          if (!m) {
            const prevE = life.items[it.hashname];
            life.items[it.hashname] = { ...(prevE || {}), icon: it.icon_url || null, sourceKind: src.kind, type: it.type, measured: new Date().toISOString(), firstSeen: (prevE && prevE.firstSeen) || RUN, measureVersion: MEASURE_VERSION, status: "kilde mangler", visible: 0, features: { sky: false, lights: [], face: 0 } };
            // visible: 0, ellers sto den i kø for ny måling hver natt (køen ser etter emoticons uten «visible»)
            done++;
            await sleep(SLEEP_MS);
            continue;
          }
        }
        if (!m) throw new Error("tomt bilde");
        let status = "ok";
        let measuredFrom = null;
        let altSource = null;
        // Runde 31 (regel 3): nesten svart og helt jevn bakgrunn → full kilde på nytt; fortsatt svart → «sjekk kilde»
        const black = (x) => x.brightness < 0.03 && (x.features.stdAll ?? 1) < 0.01;
        if (it.type !== "Emoticon" && black(m)) {
          const full = it.icon_url ? await fetchBuffer(`${IMAGE_BASE}${it.icon_url}`).catch(() => null) : null;
          const m2 = full ? await measure(full, it.type) : null;
          if (m2 && !black(m2)) {
            m = m2;
            measuredFrom = "full";
          } else if ((m.saturation ?? 0) >= 0.03) status = "sjekk kilde"; // runde 44: svart OG fargeløst = «Tomhet», ikke en feil
        }
        // Runde 31 (regel 6, justert): ser emoticonen tom ut, prøves emoticonlarge og markedsbildet (alfa beholdes)
        if (it.type === "Emoticon" && looksEmpty(m)) {
          const alts = [];
          const en = emoteName(it.hashname);
          if (en) alts.push(EMOTE_BASE + encodeURIComponent(en));
          if (it.icon_url) alts.push(`${IMAGE_BASE}${it.icon_url}`);
          let best = null;
          for (const url of alts) {
            const b = await fetchBuffer(url).catch(() => null);
            const ma = b ? await measure(b, it.type).catch(() => null) : null;
            if (ma && !looksEmpty(ma) && (!best || contentScore(ma) > contentScore(best.m))) best = { m: ma, url };
            await sleep(SLEEP_MS);
          }
          if (best) {
            altSource = best.url; // HD-filen ser tom ut, en annen kilde har innhold: til manuell kø
            status = "hd tom";
          } else status = "kilde mangler";
        }
        const prevE = life.items[it.hashname];
        const ne = { ...(prevE || {}), icon: it.icon_url || null, sourceKind: src.kind, type: it.type, measured: new Date().toISOString(), firstSeen: (prevE && prevE.firstSeen) || RUN, ...m, measureVersion: MEASURE_VERSION, status };
        if (measuredFrom) ne.measuredFrom = measuredFrom;
        else delete ne.measuredFrom;
        if (altSource) ne.altSource = altSource;
        else delete ne.altSource;
        life.items[it.hashname] = ne;
        if (!prevE) newCount++;
        done++;
      } catch (e) {
        failed++;
        console.warn(`  feil: ${it.hashname}: ${e.message}`);
      }
      if (!src.url.startsWith("file:")) await sleep(SLEEP_MS);
      if ((done + failed) % 50 === 0) {
        saveLife();
        console.log(`  ${done + failed}/${todo.length}`);
      }
    }
    console.log(`Målt: ${done} (nye: ${newCount}), feilet: ${failed}.`);
    if (newCount > 0) life.lastNew = RUN;
  }
  // Steg 3 (fra Python) + steg 4 + 5 + 6
  updateTopLog(); // runde 40: dagens topp 20 først, så temaets topDays30/lastTopDay er ferske
  const counts = {};
  const rows = [];
  for (const it of items) {
    const e = life.items[it.hashname];
    if (!e) continue;
    const fa = faces[it.hashname];
    if (fa) {
      e.regions = fa.regions || null;
      e.mouthCurve = fa.mouthCurve ?? null;
      e.features = { ...(e.features || {}), face: fa.face ?? 0 };
    } else if (!e.regions) {
      e.regions = null;
    }
    // Runde 28: riggen vinner over MediaPipe/Haar – regionene er de som faktisk ble skåret ut. En håndlaget rigg i
    // override.rig (filer i public/life/_hand/, f.eks. Beeftacular fra designpakken) vinner over den automatiske.
    const rg = e.override?.rig ? { rig: true, source: "hånd", ...e.override.rig } : rigs[it.hashname];
    if (rg && rg.rig) {
      e.regions = { eyes: rg.eyes && rg.eyes.length ? (rg.eyes.length === 1 ? rg.eyes[0] : unionBox(rg.eyes)) : null, mouth: rg.mouth || null, ears: null };
      e.eyeBoxes = rg.eyes || [];
      e.mouthCurve = rg.mouthCurve ?? e.mouthCurve ?? null;
      e.features = { ...(e.features || {}), face: Math.max(e.features?.face || 0, 0.4) };
      e.rig = { files: rg.files, skin: rg.skin };
      delete e.rigReason; // en gammel begrunnelse («tomt bilde» fra før runde 33) skal ikke henge igjen
    } else if (rg) {
      e.rig = false;
      e.rigReason = rg.reason || null;
    } else {
      delete e.rig;
    }
    // Runde 29: delriggen (life_parts.py). parts = utskårne lag med dreiepunkt (hale, øre, vinge); pivot = punktet hele
    // figuren beveger seg om (sverdets håndtak, stilkens bunn, håndleddet); pbase = basen uten delene.
    const pt = parts[it.hashname];
    if (pt && pt.layers && pt.layers.length) {
      e.parts = pt.layers.filter((l) => l.file).map((l) => ({ kind: l.kind, file: l.file, pivot: l.pivot, side: l.side || undefined, cut: l.cut || "carved" }));
      const whole = pt.layers.find((l) => l.kind === "whole");
      e.pivot = whole ? whole.pivot : null;
      e.pivotAnchor = whole ? whole.anchor : null;
      e.pbase = pt.pbase || null;
    } else {
      delete e.parts;
      delete e.pivot;
      delete e.pivotAnchor;
      delete e.pbase;
    }
    e.x4 = !!hd[it.hashname];
    if (!e.status) e.status = "ok";
    if (it.type === "Emoticon") {
      const c = classes[it.hashname];
      const v3 = chooseClass(c);
      e.cls = e.override?.cls || v3.cls;
      if (v3.review && !e.override?.cls) e.review = true;
      else delete e.review;
      e.clsTop = c ? c.top : null;
      // Runde 31 (regel 4): ansikt er et tillegg; lagriggen legges oppå klassens egen bevegelse. «Finnes et ansikt» krever
      // for andre klasser enn ansikt og dyr at detektoren faktisk ser ett (OWLv2 face ≥ 0,15): ellers fikk kroner, sverd og
      // krystaller «øyne» på edelstener og «munn» på kanter (stikkprøve 9. okt). Håndrigg (override.rig) gjelder alltid.
      const faceScore = (boxes[it.hashname] && boxes[it.hashname].scores && boxes[it.hashname].scores.face) || 0;
      if (e.rig && e.rig.files && !e.override?.rig && !["ansikt", "dyr"].includes(e.cls) && rg && rg.source === "owl" && faceScore < 0.15) {
        e.rig = false;
        e.rigReason = `ingen tydelig ansikt i en ${e.cls} (OWL ${faceScore.toFixed(2)})`;
      }
      e.face = !!(e.rig && e.rig.files);
      // Runde 35 (v5, A): en «gjenstand» der ansiktsriggen virker (og detektoren så et ansikt, se over) er en figur →
      // klassen blir ansikt, og klassen er ikke lenger usikker. Hjerter, våpen osv. med ansikt beholder klassen sin.
      if (e.cls === "gjenstand" && e.face && !e.override?.cls) {
        e.cls = "ansikt";
        e.clsFrom = "ansiktsrigg";
        delete e.review;
      } else delete e.clsFrom;
      // Runde 35 (v5, B): figuren dekker under 3 % av flaten → manuell kø (ikke «tomt bilde»: det er innhold, bare lite)
      if ((e.coverage ?? 1) < THIN_COVERAGE && !e.override?.cls) e.thin = true; // manuelt satt klasse = sett og godkjent
      else delete e.thin;
      // Runde 32: håndmalt rigg (override.hand: ferdige lag i public/life/_hand/ + sekvens). Den erstatter den
      // automatiske lagriggen og klassens oppskrift på nettsiden, og jobben skriver aldri over den (override røres ikke).
      if (e.override?.hand) {
        e.hand = e.override.hand;
        e.face = true;
      } else delete e.hand;
    }
    // Runde 41–43: håndlagd heltebilde (public/life/<appid>/hero.json, item = hashname) – nettsiden henter lagene selv
    const heroApp = String(it.hashname).split("-")[0];
    if (heroSpecs.get(heroApp) === it.hashname) e.hero = heroApp;
    else delete e.hero;
    // Runde 33 (D): himmelen regnes på nytt fra de lagrede tallene, så regelendringer slår inn uten ny måling
    if (it.type !== "Emoticon" && e.features) e.features.sky = skyOf(e.features);
    // Runde 44 («Tomhet»): bilder som ble merket «sjekk kilde» fordi de er svarte, er i orden når de også er fargeløse
    if (it.type !== "Emoticon" && e.status === "sjekk kilde" && e.brightness < 0.03 && (e.saturation ?? 0) < 0.03) e.status = "ok";
    const auto = chooseRecipe(e, it.type);
    e.recipeAuto = auto;
    e.recipe = e.override?.recipe || auto;
    if (e.override?.regions) e.regions = e.override.regions;
    e.recipeVersion = RECIPE_VERSION;
    // Runde 30: bakgrunner får spillets signatur (override.bg vinner, override.bg = null slår den av)
    if (it.type !== "Emoticon") {
      // Runde 31 (regel 7): alle spill får signatur; «Ro» bare når status ikke er ok (eller redusert bevegelse på siden)
      const bg = e.status !== "ok" || e.recipe === "Tomhet" ? null : e.override && "bg" in e.override ? e.override.bg : bgOfTheme(String(it.hashname).split("-")[0]);
      if (bg) e.bg = bg;
      else delete e.bg;
    }
    counts[e.recipe] = (counts[e.recipe] || 0) + 1;
    rows.push({ ...it, life: e });
  }
  life.generated = new Date().toISOString();
  life.recipeVersion = RECIPE_VERSION;
  // Runde 37: tema per spill for alle spill i kjøringen (lib/data.ts og split-games.js leser life.games)
  life.games = {};
  for (const a of [...new Set(rows.map((r) => String(r.hashname).split("-")[0]))].sort()) life.games[a] = themeFor(a);
  if (!onlyReport) saveLife();
  await writeReport(rows);
  console.log(`Skrevet ${path.relative(root, LIFE)} (${Object.keys(life.items).length} gjenstander) og ${path.relative(root, REPORT)}.`);
  const byType = { Emoticon: {}, Bakgrunn: {} };
  for (const r of rows) byType[r.type][r.life.recipe] = (byType[r.type][r.life.recipe] || 0) + 1;
  const sigs = {};
  const sigGames = {};
  for (const r of rows) {
    if (r.type === "Emoticon") continue;
    const k = r.life.bg ? r.life.bg.sig : "ro";
    sigs[k] = (sigs[k] || 0) + 1;
    (sigGames[k] = sigGames[k] || new Set()).add(String(r.hashname).split("-")[0]);
  }
  console.log("\nBakgrunnssignatur (runde 30), bakgrunner / spill:");
  for (const [k, v] of Object.entries(sigs).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)} / ${String(sigGames[k].size).padStart(4)}  ${k}`);
  const tSrc = {};
  const tQ = [];
  for (const [a, th] of Object.entries(life.games || {})) {
    tSrc[th.src] = (tSrc[th.src] || 0) + 1;
    if (th.review) tQ.push(a);
  }
  const tV = {};
  for (const th of Object.values(life.games || {})) if (th.variant) tV[th.variant] = (tV[th.variant] || 0) + 1;
  console.log(`\nTema per spill (v${RECIPE_VERSION}): ${Object.keys(life.games || {}).length} spill · ${Object.entries(tSrc).map(([k, v]) => `${k} ${v}`).join(" · ")} · tema-kø ${tQ.length} · svake ${Object.values(life.games || {}).filter((t) => t.weak).length} · varianter ${JSON.stringify(tV)} · håndlagde rammer ${Object.values(life.games || {}).filter((t) => t.hand).length}`);
  for (const t of Object.keys(byType)) {
    console.log(`\n${t}:`);
    for (const [k, v] of Object.entries(byType[t]).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(4)}  ${k}`);
  }
})().catch((e) => {
  console.error("FEIL", e);
  process.exit(1);
});
