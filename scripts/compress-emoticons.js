// Komprimerer oppskalerte emoticons (WebP) på nytt med sharp, som Next.js allerede har installert.
// Real-ESRGAN skriver nesten tapsfri WebP (~27 KB per 216 × 216); med kvalitet 85 blir de ~5 KB uten synlig
// forskjell. Kalles av scripts/upscale_emoticons.py på de nye filene før de flyttes inn i public/emoticons/.
//
//   node scripts/compress-emoticons.js <mappe> [<mappe med originalene som <navn>.png>]
// Med andre argument kjøres alfasjekken (scripts/check-emoticon-alpha.js) til slutt: feil = kode 1.
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

const dir = process.argv[2];
if (!dir || !fs.existsSync(dir)) {
  console.error("bruk: node scripts/compress-emoticons.js <mappe med .webp>");
  process.exit(1);
}
(async () => {
  let n = 0;
  let before = 0;
  let after = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".webp")) continue;
    const p = path.join(dir, f);
    const src = fs.readFileSync(p);
    const out = await sharp(src).webp({ quality: 85, alphaQuality: 90, effort: 6 }).toBuffer();
    if (out.length < src.length) {
      fs.writeFileSync(p, out);
      after += out.length;
    } else {
      after += src.length;
    }
    before += src.length;
    n++;
  }
  console.log(`compress-emoticons: ${n} filer, ${Math.round(before / 1024)} KB → ${Math.round(after / 1024)} KB`);
  // 111g: alfasjekken når originalene er oppgitt – en HD-fil uten gjennomsiktighet der originalen har det, går ikke ut (kode 1).
  const origDir = process.argv[3];
  if (origDir) {
    const r = await require("./check-emoticon-alpha.js").checkDir(dir, origDir);
    console.log(`compress-emoticons: alfasjekk ${r.checked} sjekket, ${r.skipped} uten original, ${r.failures.length} feil`);
    if (r.failures.length) {
      for (const b of r.failures) console.error(`  FEIL: ${b}.webp har ingen gjennomsiktighet, men originalen har det`);
      process.exit(1);
    }
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
