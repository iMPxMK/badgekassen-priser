/** Avgjør om kjøringen skal gjøre noe (reglene: natt-lib.js), og skriver svaret til de neste jobbene. */
"use strict";
const fs = require("fs");
const { avgjor } = require("./natt-lib.js");
const prove = process.env.PROVE === "true";
const r = avgjor({ now: Date.now(), status: JSON.parse(fs.readFileSync("t/status.json", "utf8")), prove });
console.log(r.kjor ? `Kjører: ${r.grunn}, ferdig før ${new Date(r.fristMs).toISOString()}` : `Gjør ingenting: ${r.grunn}`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `kjor=${r.kjor}\nnatt=${r.natt ?? ""}\nfrist=${r.fristMs ?? ""}\n`);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${r.kjor ? "Kjører" : "Gjør ingenting"}: ${r.grunn}\n`);
