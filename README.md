# badgekassen-priser

Henter priser fra Steam-markedet til [Badgekassen](https://steam-badges.vercel.app). Uoffisielt, og ikke tilknyttet Valve.

Akkurat nå går en test på tre netter. Nettsiden bruker ikke tallene herfra.

- **Prisnatt** (`.github/workflows/natt.yml`) henter prisene mellom 16:30 og 06:10 UTC, ett oppslag om gangen med minst 3 sekunders pause (7 sekunder for søk). Ber Steam oss vente, venter vi så lenge Steam sier, ellers 90 sekunder, 5 minutter og 15 minutter. Etter det stopper jobben.
  Starter GitHub så sent at natta ikke rekker alt, går resten av stegene først neste natt. Natta teller likevel, men ingen steg kan være borte to netter på rad.
- **Går prisjobben** (`stille.yml`) lager en sak når ingen natt er fullført på over 30 timer.
- **Prøve mot Steam** (`test-steam.yml`) er 25 oppslag, for hånd.

`main` har bare kode. Priser, resultater og rapporter ligger i grenen `testdata`. Nye priser tar bare over når fila er gyldig, minst 90 % av spillene er med og minst 95 % av de 1 500 beste har fersk pris.

Stoppe alt: Actions → Prisnatt → «Disable workflow».

Tester: `node --test tests/*.test.js`
