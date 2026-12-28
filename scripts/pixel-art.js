// Pikselkunst-regelen og alfasjekken for emoticons (111g, 2. des 2026; Designs svar på Code 02.12, runde 115 punkt 2).
//
// En emoticon er pikselkunst når Steams 54 px-original har høyst MAX_COLORS farger i de dekkende pikslene OG ingen
// halvgjennomsiktige piksler (alfa 1–254). Pikselkunst gjøres om til 4× nærmeste nabo (pikselidentisk, ingen modell).
// Malte emoticons beholder Real-ESRGAN-modellen: de står i MANUAL_EXCEPTIONS.
//
// Alle funksjoner er rene og tar rå RGBA (Buffer/Uint8Array, 4 byte per piksel, rad for rad).
// Brukes av scripts/rebuild-pixel-art.js, scripts/check-emoticon-alpha.js og scripts/compress-emoticons.js.

const MAX_COLORS = 48;

// Malte (ikke tegnet piksel for piksel), beholder modellen: «eyeofhera» og «hera» i 2008980, «iv_beer» i 1486630.
const MANUAL_EXCEPTIONS = ["2008980-eyeofhera", "2008980-hera", "1486630-iv_beer"];

/** Tall for én original: antall distinkte farger i dekkende piksler, antall halvgjennomsiktige og gjennomsiktige piksler. */
function analyze(rgba) {
  const colors = new Set();
  let partial = 0;
  let clear = 0;
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 0) clear++;
    else if (a < 255) partial++;
    else colors.add((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]);
  }
  return { colors: colors.size, partial, clear };
}

/** Regelen: høyst `max` farger i dekkende piksler og ingen halvgjennomsiktige piksler. */
function isPixelArt(rgba, max = MAX_COLORS) {
  const a = analyze(rgba);
  return a.partial === 0 && a.colors <= max;
}

/** Hvor langt fra grensen: farger − max (≤ 0 = pikselkunst på fargetallet) og halvgjennomsiktige piksler (> 0 = faller utenfor). */
function margin(rgba, max = MAX_COLORS) {
  const a = analyze(rgba);
  return { ...a, colorMargin: a.colors - max };
}

/** 4× (eller `k`×) nærmeste nabo: hver piksel blir k × k like piksler. Alfa følger med uendret. */
function nearestNeighbor(rgba, w, h, k = 4) {
  const W = w * k;
  const out = Buffer.alloc(W * h * k * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      for (let dy = 0; dy < k; dy++) {
        for (let dx = 0; dx < k; dx++) {
          const d = ((y * k + dy) * W + x * k + dx) * 4;
          out[d] = rgba[s];
          out[d + 1] = rgba[s + 1];
          out[d + 2] = rgba[s + 2];
          out[d + 3] = rgba[s + 3];
        }
      }
    }
  }
  return out;
}

/** Har bildet noen piksel som ikke er helt dekkende? */
function hasTransparency(rgba) {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] < 255) return true;
  return false;
}

/** Alfasjekken: HD-filen mangler all gjennomsiktighet der originalen har noe. Gir true = FEIL (filen skal ikke ut). */
function alphaLost(origRgba, hdRgba) {
  return hasTransparency(origRgba) && !hasTransparency(hdRgba);
}

module.exports = { MAX_COLORS, MANUAL_EXCEPTIONS, analyze, isPixelArt, margin, nearestNeighbor, hasTransparency, alphaLost };
