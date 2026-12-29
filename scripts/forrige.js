/** Resultatet av del 2 natta før `natt` (t/resultat/<natt>/del2.json), eller null når den ikke finnes. */
"use strict";
const fs = require("fs");
const path = require("path");
const T = path.join(__dirname, "..", "t");

function forrigeDel2(natt, rot = T) {
  try {
    const { netter = [] } = JSON.parse(fs.readFileSync(path.join(rot, "status.json"), "utf8"));
    const sist = netter.map((n) => n.natt).filter((n) => n < natt).sort().pop();
    return JSON.parse(fs.readFileSync(path.join(rot, "resultat", sist, "del2.json"), "utf8"));
  } catch {
    return null;
  }
}

module.exports = { forrigeDel2 };
