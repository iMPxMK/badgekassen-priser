/** Har jobben ikke fullført en natt på over 30 timer? Skriver varselteksten til GITHUB_OUTPUT (tom = alt i orden). */
"use strict";
const fs = require("fs");
const { stille } = require("./natt-lib.js");
const tekst = stille(Date.now(), JSON.parse(fs.readFileSync("t/status.json", "utf8"))) ?? "";
console.log(tekst || "Alt i orden.");
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `tekst=${tekst}\n`);
