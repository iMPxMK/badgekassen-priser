// Alfasjekken (111g, Designs runde 115): en HD-fil uten gjennomsiktighet der Steams original har det, er en feil og går ikke ut.
// Avslutter med kode 1 og lister filene som feiler. Originalen er <base>.png i origmappen (som upscale_emoticons.py legger i
// tmp/emoticons_in), HD-filen <base>.webp i HD-mappen. Filer uten original hoppes over (og telles).
//
//   node scripts/check-emoticon-alpha.js [--hd <mappe, standard public/emoticons>] [--orig <mappe, standard tmp/emoticons_in>]
//
// Kalles også av scripts/compress-emoticons.js når den får origmappe som andre argument.
const fs = require("fs");
const path = require("path");
const { alphaLost } = require("./pixel-art.js");

async function rgbaOf(file) {
  const sharp = require("sharp");
  return (await sharp(file).ensureAlpha().raw().toBuffer()).valueOf();
}

/** Sjekker alle .webp i hdDir mot <base>.png i origDir. Returnerer { checked, skipped, failures: [base] }. */
async function checkDir(hdDir, origDir) {
  const failures = [];
  let checked = 0;
  let skipped = 0;
  for (const f of fs.readdirSync(hdDir)) {
    if (!f.endsWith(".webp")) continue;
    const base = f.slice(0, -5);
    const png = path.join(origDir, `${base}.png`);
    if (!fs.existsSync(png)) {
      skipped++;
      continue;
    }
    checked++;
    if (alphaLost(await rgbaOf(png), await rgbaOf(path.join(hdDir, f)))) failures.push(base);
  }
  return { checked, skipped, failures };
}

module.exports = { checkDir };

if (require.main === module) {
  const arg = (n, d) => {
    const i = process.argv.indexOf(n);
    return i >= 0 ? process.argv[i + 1] : d;
  };
  const root = path.resolve(__dirname, "..");
  const hd = path.resolve(arg("--hd", path.join(root, "public/emoticons")));
  const orig = path.resolve(arg("--orig", path.join(root, "tmp/emoticons_in")));
  if (!fs.existsSync(hd) || !fs.existsSync(orig)) {
    console.error(`check-emoticon-alpha: finner ikke mappene (${hd}, ${orig})`);
    process.exit(1);
  }
  checkDir(hd, orig)
    .then((r) => {
      console.log(`check-emoticon-alpha: ${r.checked} sjekket, ${r.skipped} uten original, ${r.failures.length} feil`);
      if (r.failures.length) {
        for (const b of r.failures) console.error(`  FEIL: ${b}.webp har ingen gjennomsiktighet, men originalen har det`);
        process.exit(1);
      }
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
