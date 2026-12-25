#!/usr/bin/env python3
"""
Data-motoren for steam-badges.

Henter ferske Steam-priser og skriver:
  data/prices.json  - intern tilstand (alle gjenstander med ekte kjøpsordre + posisjon i universet)
  data/badges.json  - det nettsiden viser

Kilder:
  https://cdn.steam.tools/data/set_data.json  (alle spill med kortsett, kostnad normal/foil, poolstørrelse)
  https://cdn.steam.tools/data/bg.json        (alle bakgrunner)
  https://cdn.steam.tools/data/emote.json     (alle emoticons)
  https://steamcommunity.com/market/orderbook (ekte kjøpsordre per gjenstand)
  https://data.norges-bank.no                 (valutakurser til NOK)

Regler (se CLAUDE.md):
  - Reell verdi = høyeste ekte kjøpsordre, aldri utsalgspris.
  - Netto = net_usd(kjøpsordre) = min(pris / 1,15, pris - 0,02 $), aldri under 0 (runde 101): Steam legger 15 % oppå det
    selgeren får, minst 0,02 $ i gebyr. Samme formel som nettsiden (lib/fee.ts).
  - Margin = netto - kostnad per craft.
  - Hvert craft gir én tilfeldig bakgrunn OG én tilfeldig emoticon. Sjanse per craft for en
    bakgrunn = 1 / antall bakgrunner i spillet, for en emoticon = 1 / antall emoticons.
  - Sjanse for minst ett treff på 5 craft = 1 - (1 - 1/pool)^5, med samme pool per type.
  - Sjeldenhet (Common/Uncommon/Rare) leses fra steam.tools sitt "game"-felt, som har
    sjeldenheten som suffiks etter spillnavnet ("Undertale Uncommon"). Uten suffiks = Common, også
    når steam.tools bruker et annet navn på spillet enn set_data (parse_rarity).
  - Krever minst MIN_BUY_ORDERS ekte kjøpsordre for at noe skal telle som verdi.

Rate-limiting: strengt sekvensielt, én forespørsel om gangen, pause mellom hver,
realistisk User-Agent, og pen stopp ved 403/429 (det som er hentet lagres).

Kun standardbiblioteket brukes, ingen pip-pakker.
"""

from __future__ import annotations

import http.client
import json
import os
import random
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

# ---------------------------------------------------------------------------
# Innstillinger (kan overstyres med miljøvariabler i workflowen)
# ---------------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("DATA_DIR") or (ROOT / "data"))  # DATA_DIR=<mappe> for å teste mot en kopi
STATE_FILE = DATA_DIR / "prices.json"
OUT_FILE = DATA_DIR / "badges.json"
SEED_FILES = ["alle_funn.json", "foil.json", "nye_funn.json"]  # fra Excel-eksporten (fase 1)

BUDGET = int(os.environ.get("BUDGET", "2500"))            # maks orderbook-forespørsler per kjøring
VERIFY_CAP = int(os.environ.get("VERIFY_CAP", "1200"))    # maks gjenstander fra "gode listen" som verifiseres
SLEEP_SECONDS = float(os.environ.get("SLEEP", "0.35"))    # pause mellom forespørsler (minst 0.3)
MIN_BUY_ORDERS = int(os.environ.get("MIN_BUY_ORDERS", "2"))
MAX_OUTPUT = int(os.environ.get("MAX_OUTPUT", "3000"))    # maks rader i badges.json
MAX_SECONDS = int(os.environ.get("MAX_SECONDS", "3600"))  # stopp pent etter 60 min (private repo har 2 000 Actions-minutter/mnd)
VERIFY_TOP = int(os.environ.get("VERIFY_TOP", "600"))      # de beste på margin går alltid først; så alle andre med profitt og til slutt resten, eldst først (choose_verify)
RECHECK_CAP = int(os.environ.get("RECHECK_CAP", "300"))    # maks nullposter som sjekkes på nytt per natt (så de ikke spiser screeningen)
MAX_SCREEN_AGE_DAYS = int(os.environ.get("MAX_SCREEN_AGE_DAYS", "180"))  # et screenet spill screenes på nytt etter så mange dager (en full runde tar ~135 netter)
SCREEN_MIN_POTENTIAL = float(os.environ.get("SCREEN_MIN_POTENTIAL", "0"))  # grundig sjekk (9. nov 2026): gjenstander med tak (netto av utsalg − settpris) ≤ dette screenes aldri
MAX_MISSES = 3                                            # fulgt gjenstand uten data så mange netter på rad = borte fra markedet → pris 0
RANK_HISTORY_DAYS = 8                                     # 108D6 «Tidsreisen»: datoer med (rang, profitt) per rad i prices.json
RANK_HISTORY_ROWS = int(os.environ.get("RANK_HISTORY_ROWS", "1500"))  # rader per dato (lista viser ~950 med margin > 0)
HISTORY_DAYS = 8                                          # daglige kjøpsordrer som huskes per gjenstand (nettsiden viser 7)
BACKOFF_SECONDS = (90, 300, 900)                          # pauser ved struping, i rekkefølge
MAX_RATE_LIMIT_HITS = 3                                   # så mange strupinger tåler vi før natten gis opp
MIN_REQUESTS_TO_PUBLISH = int(os.environ.get("MIN_REQUESTS_TO_PUBLISH", "50"))  # under dette: behold forrige badges.json
MIN_ROWS_RATIO = float(os.environ.get("MIN_ROWS_RATIO", "0.5"))  # nye rader må være minst 50 % av forrige antall
MAX_NETWORK_FAILURES = 5                                  # sammenhengende nettverksfeil før vi gir opp
POOL_CAP = int(os.environ.get("POOL_CAP", "800"))         # maks pool-medlemmer (i fulgte spill) som sjekkes første gang per kjøring
TOP_POOL_GAMES = int(os.environ.get("TOP_POOL_GAMES", "50"))  # runde 66 (Design): hele poolen til de N beste spillene sjekkes …
TOP_POOL_DAYS = float(os.environ.get("TOP_POOL_DAYS", "3"))   # … minst hver 3. dag (forventet verdi og risikostripa bruker hele poolen)
TOP_POOL_CAP = int(os.environ.get("TOP_POOL_CAP", "300"))     # maks slike per kjøring (eldst først)
DEPTH_MIN = int(os.environ.get("DEPTH_MIN", "3"))             # 65c: profitten regnes fra høyeste bud der minst så mange kjøpere står til sammen
# Runde 148e: så mange av de øverste prisnivåene i ordreboka lagres per gjenstand (5 før 22. des 2026)
BOOK_LEVELS = 8
RECHECK_DAYS = int(os.environ.get("RECHECK_DAYS", "14"))  # pool-medlemmer uten kjøpere sjekkes på nytt etter så mange dager
ICON_BUDGET = int(os.environ.get("ICON_BUDGET", "5"))     # maks søkesider (10 gjenstander per side) per natt = maks 50 nye ikoner; cachen fylles lokalt med npm run icons
ICONS_FILE = DATA_DIR / "icons.json"                      # permanent cache: icon_url endrer seg aldri
POOL_STATUS_FILE = DATA_DIR / "pool-status.json"          # «i poolen»-sjekken (lages lokalt av npm run pool-check)
SCE_FILE = DATA_DIR / "sce.json"                          # SteamCardExchange (npm run sce): her brukes bare «Cards: N» per spill

FEE_RATE = 0.15      # Steam legger 15 % oppå det selgeren får (5 % Steam + 10 % spillet) …
FEE_MIN_USD = 0.02   # … og tar minst 0,02 $ (0,01 $ hver)
FEE_VERSION = 2      # skrives i badges.json («fee»); MÅ være lik FEE_VERSION i lib/fee.ts (sjekkes i tests/rerank.test.ts)
CRAFTS_NORMAL = 5


def net_usd(price) -> float:
    """Runde 101: det selgeren får for en kjøpsordre/salgspris i USD – ÉN formel, den samme som nettsiden (lib/fee.ts):
    min(pris / 1,15, pris − 0,02 $), aldri under 0. Erstatter × 0,85 (som ga 8,50 av 10 i stedet for 8,70)."""
    try:
        p = float(price or 0)
    except (TypeError, ValueError):
        return 0.0
    if not p > 0:
        return 0.0
    return max(0.0, min(p / (1 + FEE_RATE), p - FEE_MIN_USD))

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
)
CDN_BASE = "https://cdn.steam.tools/data/"
ORDERBOOK_URL = "https://steamcommunity.com/market/orderbook?q=Load&qp="
# Markedssøk per spill. Steam gir maks 10 treff per side uansett count, så vi blar med start=.
# Svaret har results[].hash_name og results[].asset_description.icon_url / .type.
# Markedssøket etter Steams ombygging i november 2026 (samme spørring som scripts/steam-search.js): alle gjenstandene til
# spillet, sortert på navn så sidene ligger stille, høyst 100 per svar.
SEARCH_URL = "https://steamcommunity.com/market/actions?q=Search&qp="


def search_url(appid: str, start: int) -> str:
    query = {"appid": 753, "filters": {"Game": [f"app_{appid}"]}, "sort": 1, "direction": 1, "start": start, "count": 100}
    return SEARCH_URL + urllib.parse.quote(json.dumps([query], separators=(",", ":")), safe="")


# Bilde-URL for nettsiden: IMAGE_BASE + icon_url + "/360fx360f"
IMAGE_BASE = "https://community.fastly.steamstatic.com/economy/image/"
RATES_URL = (
    "https://data.norges-bank.no/api/data/EXR/B.USD+EUR+GBP.NOK.SP"
    "?format=sdmx-json&lastNObservations=1"
)
# Brukes bare hvis Norges Bank ikke svarer. Verdier fra 17.09.2026.
FALLBACK_RATES = {"USD": 9.43, "EUR": 10.83, "GBP": 12.61}

# Steams valutakoder (eCurrency i orderbook-svaret). Svaret kommer i valutaen
# til landet forespørselen sendes fra, så vi må alltid regne om.
STEAM_CURRENCIES = {1: "USD", 2: "GBP", 3: "EUR", 9: "NOK"}


class RateLimited(Exception):
    """Steam svarte 403/429 (eller HTML). Bærer Retry-After-sekunder når Steam oppgir det."""

    def __init__(self, code: object, retry_after: object = None) -> None:
        super().__init__(code)
        self.code = code
        try:
            self.retry_after: int | None = int(float(str(retry_after))) if retry_after is not None else None
        except (TypeError, ValueError):
            # Retry-After kan også være et klokkeslett (HTTP-dato)
            try:
                when = parsedate_to_datetime(str(retry_after))
                self.retry_after = max(1, int((when - datetime.now(timezone.utc)).total_seconds()) + 1)
            except (TypeError, ValueError):
                self.retry_after = None


def log(msg: str) -> None:
    print(msg, flush=True)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


# ---------------------------------------------------------------------------
# HTTP-hjelpere
# ---------------------------------------------------------------------------


def http_get(url: str, timeout: int = 60) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json,text/plain,*/*",
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", "replace")


def fetch_json(url: str, retries: int = 3) -> object:
    """Henter JSON med noen få forsøk. Brukes for CDN og Norges Bank (ikke Steam)."""
    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            return json.loads(http_get(url))
        except Exception as err:  # noqa: BLE001 - vi vil prøve igjen på alt
            last_err = err
            log(f"  forsøk {attempt}/{retries} feilet for {url}: {err}")
            time.sleep(2 * attempt)
    raise RuntimeError(f"Klarte ikke hente {url}: {last_err}")


# ---------------------------------------------------------------------------
# Valutakurser
# ---------------------------------------------------------------------------


def fetch_rates(state: dict | None = None) -> tuple[dict[str, float], str]:
    """Returnerer {valuta: NOK per 1 enhet} og hvor kursene kom fra: norges-bank, cached:<dato> eller fallback.
    Siste gode kurs lagres i tilstanden (rates_cache), så en dag uten Norges Bank ikke gir gamle konstanter."""
    try:
        j = fetch_json(RATES_URL)
        data = j["data"]
        series = data["dataSets"][0]["series"]
        dims = data["structure"]["dimensions"]["series"]
        pos = next(i for i, d in enumerate(dims) if d.get("id") == "BASE_CUR")
        values = dims[pos]["values"]
        rates: dict[str, float] = {}
        for key, ser in series.items():
            idx = int(key.split(":")[pos])
            cur = values[idx]["id"]
            obs = ser["observations"]
            first = obs[sorted(obs.keys(), key=int)[-1]]
            rates[cur] = float(first[0])
        if "USD" not in rates:
            raise ValueError("USD mangler i svaret")
        rates["NOK"] = 1.0
        if state is not None:
            state["rates_cache"] = {"date": now_iso(), **{k: v for k, v in rates.items() if k != "NOK"}}
        return rates, "norges-bank"
    except Exception as err:  # noqa: BLE001
        cache = (state or {}).get("rates_cache") if isinstance(state, dict) else None
        if isinstance(cache, dict) and isinstance(cache.get("USD"), (int, float)):
            log(f"Norges Bank feilet ({err}), bruker siste gode kurs fra {cache.get('date')}.")
            rates = {k: float(v) for k, v in cache.items() if k != "date" and isinstance(v, (int, float))}
            rates["NOK"] = 1.0
            return rates, f"cached:{str(cache.get('date'))[:10]}"
        log(f"Norges Bank feilet ({err}), bruker reservekurser.")
        rates = dict(FALLBACK_RATES)
        rates["NOK"] = 1.0
        return rates, "fallback"


def rates_out(rates: dict[str, float], source: str) -> dict:
    """Kursene slik de skrives i badges.json: USDNOK (alltid) og EURNOK (116v, valgfri valuta på nettsiden; mangler den i
    svaret, utelates feltet og nettsidens byggesteg henter EUR/NOK selv)."""
    out: dict = {"USDNOK": round(rates["USD"], 4)}
    eur = rates.get("EUR")
    if isinstance(eur, (int, float)) and eur > 0:
        out["EURNOK"] = round(float(eur), 4)
    out["source"] = source
    return out


def to_usd(amount: float, currency: str, rates: dict[str, float]) -> float | None:
    if currency == "USD":
        return amount
    nok_per_unit = rates.get(currency)
    if nok_per_unit is None:
        return None
    return amount * nok_per_unit / rates["USD"]


# ---------------------------------------------------------------------------
# Universet: alle spill og gjenstander fra steam.tools
# ---------------------------------------------------------------------------


def parse_price(value: object) -> float | None:
    try:
        f = float(str(value))
    except (TypeError, ValueError):
        return None
    return f if f > 0 else None


def to_int(value: object) -> int:
    try:
        return int(float(str(value)))
    except (TypeError, ValueError):
        return 0


def hashname_from_url(url: str) -> str | None:
    """'753\\/278460-Vengeful%20Skyborn' -> '278460-Vengeful Skyborn'."""
    if not url:
        return None
    url = url.replace("\\/", "/")
    marker = "753/"
    i = url.find(marker)
    if i < 0:
        return None
    return urllib.parse.unquote(url[i + len(marker):]).strip()


RARITIES = ("Rare", "Uncommon", "Common")
_RARITY_BY_KEY = {r.casefold(): r for r in RARITIES}
_MARKS = str.maketrans("", "", "™®©")  # fjernes FØR NFKC (NFKC gjør ™ om til «TM»)


def norm_game(name: str) -> str:
    """Spillnavn til sammenligning: uten ™/®/©, NFKC (fullbredde «：» → «:», U+3000 → mellomrom), ett mellomrom, casefold."""
    s = unicodedata.normalize("NFKC", (name or "").translate(_MARKS))
    return " ".join(s.split()).casefold()


def parse_rarity(item_game: str, set_game: str) -> str | None:
    """
    steam.tools skriver sjeldenheten etter spillnavnet: "Undertale Uncommon", "Bionic Heart Rare".
    Ingen suffiks betyr Common. Vi sammenligner med spillnavnet fra set_data (normalisert: store/små
    bokstaver, ™/®, fullbreddetegn og doble mellomrom teller ikke), ellers avgjør suffikset alene.

    steam.tools' game-felt er ofte et eldre eller regionalt navn ("Control" mot set_data "Control Ultimate
    Edition", "Resident Evil 5 / Biohazard 5" mot "Resident Evil 5"). Står det ingen sjeldenhet bak, er
    gjenstanden Common: kontrollert 18. nov 2026 mot Steams type-felt (645 av 645 slike) og SteamCardExchange
    (622 av 622). Før ga disse None (2 968 gjenstander i universet, 77 i badges.json-poolene).
    """
    g = norm_game(item_game)
    if not g:
        return None
    sg = norm_game(set_game)
    if sg and g.startswith(sg):
        rest = g[len(sg):].strip()
        if rest == "":
            return "Common"
        if rest in _RARITY_BY_KEY:
            return _RARITY_BY_KEY[rest]
    for r in RARITIES:
        if g.endswith(" " + r.casefold()):
            return r
    return "Common"


def load_universe() -> tuple[dict[str, dict], dict[str, dict]]:
    log("Henter set_data.json ...")
    set_data = fetch_json(CDN_BASE + "set_data.json")
    sets: dict[str, dict] = {}
    for s in set_data.get("sets", []):
        appid = str(s.get("appid", "")).strip()
        if not appid:
            continue
        normal = s.get("normal") or {}
        foil = s.get("foil") or {}
        sets[appid] = {
            "game": str(s.get("game", "")).strip(),
            "cost": parse_price(normal.get("price")),
            "cards": normal.get("count"),
            "cost_foil": parse_price(foil.get("price")),
            "cards_foil": foil.get("count"),
            "bgs_count": to_int(s.get("bgs_count")),
            "emotes_count": to_int(s.get("emotes_count")),
        }
    log(f"  {len(sets)} spill med kortsett")

    items: dict[str, dict] = {}
    counted: dict[tuple[str, str], int] = {}  # (appid, type) -> antall vi selv telte
    for typ, fname in (("Bakgrunn", "bg.json"), ("Emoticon", "emote.json")):
        log(f"Henter {fname} ...")
        entries = fetch_json(CDN_BASE + fname)
        n = 0
        for e in entries:
            hashname = hashname_from_url(str(e.get("url", "")))
            if not hashname or "-" not in hashname:
                continue
            appid = hashname.split("-", 1)[0]
            if appid not in sets:
                continue
            items[hashname] = {
                "appid": appid,
                "name": str(e.get("name", "")).strip() or hashname.split("-", 1)[1],
                "type": typ,
                "cdn_price": parse_price(e.get("price")),
                "rarity": parse_rarity(str(e.get("game", "")), sets[appid]["game"]),
            }
            counted[(appid, typ)] = counted.get((appid, typ), 0) + 1
            n += 1
        log(f"  {n} {typ.lower()}er knyttet til spill med kortsett")

    # Poolstørrelse per type: bruk steam.tools sine tall, ellers det vi selv telte.
    for appid, s in sets.items():
        s["pool_bg"] = s["bgs_count"] if s["bgs_count"] > 0 else counted.get((appid, "Bakgrunn"), 0)
        s["pool_emote"] = s["emotes_count"] if s["emotes_count"] > 0 else counted.get((appid, "Emoticon"), 0)

    return sets, items


def pool_for(item: dict, s: dict) -> int:
    """Poolen gjenstanden trekkes fra: bakgrunner for bakgrunner, emoticons for emoticons."""
    return s["pool_bg"] if item["type"] == "Bakgrunn" else s["pool_emote"]


# ---------------------------------------------------------------------------
# Tilstand
# ---------------------------------------------------------------------------


def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            state = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            if isinstance(state, dict) and isinstance(state.get("items"), dict):
                return state
        except Exception as err:  # noqa: BLE001
            log(f"Kunne ikke lese {STATE_FILE.name} ({err}), starter på nytt.")
    return {"cursor": 0, "cursor_hashname": None, "items": {}}


def save_json(path: Path, obj: object) -> None:
    tmp = path.parent / (path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def load_seeds(items: dict[str, dict]) -> list[str]:
    """Hashnames fra Excel-eksporten, brukt som startliste første gang."""
    seeds: list[str] = []
    seen: set[str] = set()
    for fname in SEED_FILES:
        path = DATA_DIR / fname
        if not path.exists():
            continue
        try:
            rows = json.loads(path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            continue
        for row in rows:
            hashname = row.get("Hashname") or hashname_from_url(str(row.get("Gjenstand_url", "")))
            if hashname and hashname in items and hashname not in seen:
                seen.add(hashname)
                seeds.append(hashname)
    return seeds


def load_icons() -> dict:
    """Permanent ikon-cache: games = appid -> tidspunkt ferdig hentet, icons = hashname -> icon_url,
    rarity = hashname -> sjeldenhet fra Steams type-felt (reserve når steam.tools mangler den)."""
    empty = {"games": {}, "icons": {}, "rarity": {}, "cards": {}}
    if ICONS_FILE.exists():
        try:
            data = json.loads(ICONS_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("icons"), dict):
                for key in empty:
                    data.setdefault(key, {})
                return data
        except Exception as err:  # noqa: BLE001
            log(f"Kunne ikke lese {ICONS_FILE.name} ({err}), starter med tom ikon-cache.")
    return empty


def load_pool_status() -> dict:
    """hashname -> {"in_pool": bool, "reason": str} fra npm run pool-check. Tom dict = alt regnes som i poolen."""
    if POOL_STATUS_FILE.exists():
        try:
            data = json.loads(POOL_STATUS_FILE.read_text(encoding="utf-8"))
            st = data.get("status") if isinstance(data, dict) else None
            if isinstance(st, dict):
                return st
        except Exception as err:  # noqa: BLE001
            log(f"Kunne ikke lese {POOL_STATUS_FILE.name} ({err}).")
    return {}


def load_sce_cards() -> dict[str, int]:
    """Kortantallet per spill hos SteamCardExchange («Cards: N» i nyeste serie). Mangler fila, gjelder kortbildene som før."""
    if not SCE_FILE.exists():
        return {}
    try:
        data = json.loads(SCE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError) as err:
        log(f"Kunne ikke lese {SCE_FILE.name} ({err}).")
        return {}
    out: dict[str, int] = {}
    for appid, g in data.items() if isinstance(data, dict) else []:
        counts = g.get("counts") if isinstance(g, dict) else None
        n = counts.get("cards") if isinstance(counts, dict) else None
        if isinstance(n, int) and not isinstance(n, bool) and n > 0:
            out[appid] = n
    return out


def load_pools() -> dict:
    """appid -> {"bg": N, "emote": N} fra npm run pool-check (SCE-tellingen). Tom dict = bruk steam.tools."""
    if POOL_STATUS_FILE.exists():
        try:
            data = json.loads(POOL_STATUS_FILE.read_text(encoding="utf-8"))
            pools = data.get("pools") if isinstance(data, dict) else None
            if isinstance(pools, dict):
                return pools
        except Exception as err:  # noqa: BLE001
            log(f"Kunne ikke lese pools fra {POOL_STATUS_FILE.name} ({err}).")
    return {}


def previous_file() -> tuple[list[dict], str | None]:
    """Radene i forrige badges.json (til forrige rang og valideringen) og filas updated_at, eller (tom liste, None)."""
    if not OUT_FILE.exists():
        return [], None
    try:
        prev = json.loads(OUT_FILE.read_text(encoding="utf-8"))
        rows = prev.get("items", []) if isinstance(prev, dict) else []
        at = prev.get("updated_at") if isinstance(prev, dict) else None
        return [r for r in rows if isinstance(r, dict)], at if isinstance(at, str) else None
    except Exception:  # noqa: BLE001
        return [], None


def previous_rows_list() -> list[dict]:
    """Radene i forrige badges.json, eller tom liste."""
    return previous_file()[0]


def rarity_from_type(type_str: str) -> str | None:
    """
    Steams type-felt: "<spill> [Rare|Uncommon] Emoticon" eller "<spill> [Rare|Uncommon] Profile Background".
    Mangler sjeldenhetsordet, er den Common. Kort gir None.
    """
    t = (type_str or "").strip()
    if not t or "Trading Card" in t:
        return None
    for kind in ("Profile Background", "Emoticon"):
        if t.endswith(kind):
            head = t[: -len(kind)].strip()
            if head.endswith(" Rare") or head == "Rare":
                return "Rare"
            if head.endswith(" Uncommon") or head == "Uncommon":
                return "Uncommon"
            return "Common"
    return None


# ---------------------------------------------------------------------------
# Steam orderbook og markedssøk
# ---------------------------------------------------------------------------


def fetch_search_page(appid: str, start: int) -> dict | None:
    """
    Én side (høyst 100 treff) fra markedssøket for et spill.
    Returnerer {"total": int, "results": [(hashname, icon_url, type_str), ...]},
    {} hvis Steam svarte uten brukbare data, None ved nettverks-/serverfeil. Kaster RateLimited ved 403/429.
    """
    req = urllib.request.Request(
        search_url(appid, start),
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/javascript, */*; q=0.01",
            "Accept-Language": "en-US,en;q=0.9",
            "Referer": "https://steamcommunity.com/market/search?appid=753",
            "X-Requested-With": "XMLHttpRequest",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        if err.code in (403, 429):
            raise RateLimited(err.code, err.headers.get("Retry-After") if err.headers else None) from err
        log(f"  HTTP {err.code} for søk appid {appid}")
        return None if err.code >= 500 else {}
    except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as err:
        log(f"  nettverksfeil for søk appid {appid}: {err}")
        return None
    try:
        j = json.loads(body)
    except ValueError:
        if "<html" in body.lower():
            raise RateLimited(200)
        return None
    return parse_search(j)


def parse_search(j: object) -> dict | None:
    """Søkesvaret → som fetch_search_page: {} når svaret ikke kan brukes, None ved «null» (myk struping)."""
    if not isinstance(j, dict):
        return None
    data = j.get("data")
    if not isinstance(data, dict) or to_int(data.get("eResult")) != 1 or not isinstance(data.get("results"), list):
        return {}
    total = to_int(data.get("total_count"))
    # tom side mens Steam sier at det finnes flere treff, og et spill uten noe til salgs, er ikke «ferdig»
    if not data["results"]:
        return {}
    results = []
    for r in data["results"]:
        if not isinstance(r, dict):
            continue
        asset = r.get("asset_description") or {}
        hashname = str(r.get("strHash") or asset.get("market_hash_name") or "").strip()
        icon = str(asset.get("icon_url") or "").strip()
        if hashname and icon:
            results.append((hashname, icon, str(asset.get("type") or "")))
    return {"total": total, "results": results, "pagesize": len(data["results"])}


def fetch_orderbook(hashname: str) -> dict | None:
    """
    Returnerer den indre 'data'-dicten fra Steam med prisinformasjon,
    {} hvis Steam svarte ordentlig men uten data for gjenstanden,
    eller None ved nettverksfeil/serverfeil/uforståelig svar. Kaster RateLimited ved 403/429.
    """
    qp = urllib.parse.quote(
        json.dumps([753, hashname], separators=(",", ":"), ensure_ascii=False), safe=""
    )
    url = ORDERBOOK_URL + qp
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/javascript, */*; q=0.01",
            "Accept-Language": "en-US,en;q=0.9",
            "Referer": "https://steamcommunity.com/market/",
            "X-Requested-With": "XMLHttpRequest",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        if err.code in (403, 429):
            raise RateLimited(err.code, err.headers.get("Retry-After") if err.headers else None) from err
        log(f"  HTTP {err.code} for {hashname}")
        # 5xx er Steams feil, ikke gjenstandens. Behandles som nettverksfeil.
        return None if err.code >= 500 else {}
    except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as err:
        log(f"  nettverksfeil for {hashname}: {err}")
        return None

    try:
        j = json.loads(body)
    except ValueError:
        # Steam sender av og til HTML når den begynner å strupe oss.
        if "<html" in body.lower():
            raise RateLimited(200)
        return None
    if not isinstance(j, dict):
        # Steam svarer "null" når den struper mykt. Ikke tolk det som "ingen kjøpere".
        return None
    outer = j.get("data")
    if not isinstance(outer, dict) or not outer.get("success"):
        return {}
    inner = outer.get("data")
    if not isinstance(inner, dict) or not inner:
        return {}
    return inner


def row_is_valid(r: dict) -> bool:
    """En rad må ha navn, spill, ekte kjøpsordre og minst én kostnad for å vises."""
    if not r.get("name") or not r.get("game"):
        return False
    if not isinstance(r.get("buy_usd"), (int, float)) or r["buy_usd"] <= 0:
        return False
    if r.get("cost_usd") is None and r.get("cost_foil_usd") is None:
        return False
    return True


def previous_row_count() -> int:
    """Antall rader i forrige badges.json, eller 0 hvis den mangler/er ødelagt."""
    if not OUT_FILE.exists():
        return 0
    try:
        prev = json.loads(OUT_FILE.read_text(encoding="utf-8"))
        return len(prev.get("items", [])) if isinstance(prev, dict) else 0
    except Exception:  # noqa: BLE001
        return 0


def margin_for(hashname: str, st: dict, sets: dict, items: dict) -> float:
    """Margin i USD for vanlig craft, brukt til å sortere den gode listen."""
    item = items.get(hashname)
    if not item:
        return -1e9
    cost = sets[item["appid"]]["cost"]
    if cost is None:
        return -1e9
    return net_usd(st.get("buy_usd", 0)) - cost


# ---------------------------------------------------------------------------
# Rene hjelpefunksjoner for fase D (testes i tests/test_fetch_prices.py)
# ---------------------------------------------------------------------------


def days_since(iso: str | None) -> float:
    """Dager siden et ISO-tidspunkt; veldig stort tall hvis det mangler eller er ugyldig."""
    try:
        when = datetime.fromisoformat(str(iso or "").replace("Z", "+00:00"))
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        return (datetime.now(timezone.utc) - when).total_seconds() / 86400.0
    except (ValueError, TypeError):
        return 1e9


def merge_history(history: list | None, day: str, buy_usd: float, keep: int = HISTORY_DAYS) -> list[list]:
    """Legger dagens kjøpsordre til historikken: én post per dag (siste måling vinner), eldst først, maks `keep`."""
    out: list[list] = [[str(d), float(v)] for d, v in (history or []) if isinstance(d, str)]
    out = [e for e in out if e[0] != day]
    out.append([day, round(float(buy_usd), 4)])
    out.sort(key=lambda e: e[0])
    return out[-keep:]


def history_values(history: list | None, days: int = 7) -> list[float] | None:
    """Kjøpsordrene fra de siste 'days' dagene (eldst først) til nettsidens sparkline, eller None hvis under to.
    Roterende gjenstander (sjekket hver ~17. natt) får dermed None – ikke en «sjudagers» linje over fire måneder."""
    vals = [float(v) for d, v in (history or []) if isinstance(v, (int, float)) and isinstance(d, str) and days_since(d + "T00:00:00Z") <= days]
    return vals if len(vals) >= 2 else None


def true_card_count(cards: int | None, cards_art: list | None, sce_n: int | None = None) -> int | None:
    """Antall vanlige kort i settet (runde 64/66, Designs regel): SteamCardExchange («Cards: N») vinner, ellers tell kortbildene
    med foil: false (markedssøket); mangler de, steam.tools' tall. steam.tools kjente færre kort enn settet har for 287 av
    1 073 spill (Beeftacular 4 av 5), og markedssøket mangler kort i 17 spill (22. des 2026: Blitzkrieg 4 av 6)."""
    if isinstance(sce_n, int) and not isinstance(sce_n, bool) and sce_n > 0:
        return sce_n
    art = sum(1 for c in (cards_art or []) if isinstance(c, dict) and not c.get("foil"))
    if art > 0:
        return art
    return cards if isinstance(cards, int) and cards > 0 else None


def scaled_cost(cost: float | None, cards: int | None, true_cards: int | None) -> tuple[float | None, bool]:
    """Avviker settets kortantall fra steam.tools', skaleres settprisen med snittprisen per kort (anslag, merket
    cost_scaled): opp når steam.tools kjente for få kort, ned når den kjente for mange. Ellers uendret."""
    if cost is None or not cards or not true_cards or true_cards == cards:
        return cost, False
    return round(cost * true_cards / cards, 4), True


def safe_buy(levels: list | None, top: float, depth_min: int = DEPTH_MIN) -> tuple[float, int | None]:
    """65c (runde 65, Design): den trygge kjøpsordren = høyeste bud der summen av kjøpere er minst depth_min. Står færre
    enn depth_min i hele boka (de fem øverste nivåene), brukes det laveste budet som finnes. Uten nivåer: toppbudet.
    Returnerer (trygg pris, antall på toppbudet). Samme regel som safeBuy i lib/wire.ts og scripts/split-games.js."""
    rows = sorted(((float(p), int(q)) for p, q in (levels or []) if isinstance(p, (int, float)) and isinstance(q, (int, float)) and p > 0 and q > 0), key=lambda x: -x[0])
    if not rows:
        return top, None
    cap = top if top > 0 else float("inf")
    cum = 0
    for price, qty in rows:
        cum += qty
        if cum >= depth_min:
            return min(price, cap), rows[0][1]
    return min(rows[-1][0], cap), rows[0][1]


def prev_ranks(previous_items: list) -> dict[str, int]:
    """Global rang i forrige publiserte fil (nettsidens «NY · fra N» og Dagens klatrer). Runde 101: marginen regnes på nytt
    med DAGENS gebyrformel (net_usd av forrige trygge kjøpsordre − forrige kostnad), så et bytte av formel ikke ser ut som
    flytt i markedet. Mangler feltene (eldre filer), brukes lagret margin_usd."""

    rows = [r for r in previous_items if isinstance(r, dict)]
    return {r["hashname"]: i + 1 for i, r in enumerate(sorted(rows, key=prev_margin, reverse=True)) if r.get("hashname")}


def prev_margin(r: dict) -> float:
    """Marginen til en rad i en eldre badges.json, regnet med DAGENS gebyrformel (se prev_ranks)."""
    buy = r.get("buy_safe_usd")
    if not isinstance(buy, (int, float)):
        buy = r.get("buy_usd")
    cost = r.get("cost_usd")
    if isinstance(buy, (int, float)) and isinstance(cost, (int, float)):
        return round(net_usd(buy) - cost, 4)
    m = r.get("margin_usd")
    return m if isinstance(m, (int, float)) else -1e9


# --- 108D6 «Tidsreisen» (runde 108): rang og profitt per rad, én post per dato ------------------------------------------
# Hukommelsen ligger i prices.json som `rank_history`:
#   { "<ÅÅÅÅ-MM-DD>": { "at": "<kjøringens tidspunkt, ISO>", "fee": FEE_VERSION, "est": true (bare for rekonstruerte dager),
#                       "rows": { "<hashname>": [rang, margin_usd] } } }
# `fee` = gebyrformelen marginene er regnet med: dataproduktet (lib/rank-history.ts) hopper over dager fra en annen formel.
# Én post per dato: siste kjøring på en dato overskriver HELE dagen (rangene fra én kjøring hører sammen; flettedriveren
# scripts/merge-prices.js tar også hele dagen fra kjøringen med nyeste `at`). Høyst RANK_HISTORY_DAYS datoer.
# Rang = plass i badges.json sortert på margin_usd (vanlig craft), samme som `prev_rank`. Ingen Steam-forespørsler.


def _is_day(d: object) -> bool:
    if not isinstance(d, str) or len(d) != 10:
        return False
    try:
        datetime.strptime(d, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _finite(v: object) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and abs(v) != float("inf")


def rank_day(rows_sorted: list[dict], limit: int = RANK_HISTORY_ROWS) -> dict[str, list]:
    """Dagens post: hashname → [rang, margin_usd] for de `limit` første radene (rows_sorted er sortert på margin, best først)."""
    out: dict[str, list] = {}
    for i, r in enumerate(rows_sorted[: max(0, limit)]):
        h, m = r.get("hashname"), r.get("margin_usd")
        if isinstance(h, str) and h and _finite(m):
            out[h] = [i + 1, round(float(m), 4)]
    return out


def clean_rank_history(hist: object) -> dict[str, dict]:
    """Bare gyldige dager og rader (det som ikke kan tolkes, kastes): prices.json kan være flettet eller håndredigert."""
    out: dict[str, dict] = {}
    if not isinstance(hist, dict):
        return out
    for day, entry in hist.items():
        if not _is_day(day) or not isinstance(entry, dict) or not isinstance(entry.get("rows"), dict):
            continue
        rows = {
            h: [int(v[0]), round(float(v[1]), 4)]
            for h, v in entry["rows"].items()
            if isinstance(h, str) and isinstance(v, list) and len(v) >= 2 and _finite(v[0]) and v[0] >= 1 and _finite(v[1])
        }
        if not rows:
            continue
        e: dict = {"at": entry["at"] if isinstance(entry.get("at"), str) else day + "T00:00:00Z", "fee": to_int(entry.get("fee")) or 1, "rows": rows}
        if entry.get("est"):
            e["est"] = True
        out[day] = e
    return out


def merge_rank_history(hist: object, day: str, at: str, rows: dict[str, list], keep: int = RANK_HISTORY_DAYS) -> dict[str, dict]:
    """Legger dagens post inn (siste kjøring på datoen overskriver den) og beholder de `keep` nyeste datoene, eldst først."""
    out = clean_rank_history(hist)
    if rows:
        out[day] = {"at": at, "fee": FEE_VERSION, "rows": rows}
    return {d: out[d] for d in sorted(out)[-keep:]}


def seed_rank_history(
    hist: object,
    today: str,
    rows_sorted: list[dict],
    tracked: dict[str, dict],
    previous_items: list[dict],
    previous_at: str | None,
    keep: int = RANK_HISTORY_DAYS,
    limit: int = RANK_HISTORY_ROWS,
) -> dict[str, dict]:
    """Første kjøring (ingen rank_history ennå): fyll inn det som finnes for de `keep` − 1 dagene før i dag.
    1) Forrige badges.json (når den er fra en tidligere dato): eksakt rang og margin den dagen, som `prev_rank`.
    2) Dagene ellers: ANSLAG fra de daterte kjøpsordrene (`history` per gjenstand): siste kjente kjøpsordre på eller før
       dagen, skalert med dagens forhold trygg pris / toppbud (history lagrer toppbudet), minus DAGENS kostnad, rangert
       blant dagens rader. Merket `est`. En rad uten kjøpsordre på eller før dagen står ikke i den dagen.
    Finnes det alt historikk, returneres den urørt (renset): ekte dager skal aldri blandes med nye anslag."""
    out = clean_rank_history(hist)
    if out:
        return out
    try:
        t0 = datetime.strptime(today, "%Y-%m-%d")
    except ValueError:
        return out
    days = [(t0 - timedelta(days=n)).strftime("%Y-%m-%d") for n in range(keep - 1, 0, -1)]
    prev_day = previous_at[:10] if isinstance(previous_at, str) and _is_day(previous_at[:10]) else None
    for day in days:
        if day == prev_day and previous_items:
            ordered = sorted((r for r in previous_items if isinstance(r, dict) and r.get("hashname")), key=prev_margin, reverse=True)
            rows = {r["hashname"]: [i + 1, prev_margin(r)] for i, r in enumerate(ordered[:limit]) if prev_margin(r) > -1e8}
            if rows:
                out[day] = {"at": previous_at, "fee": FEE_VERSION, "rows": rows}
            continue
        est: list[tuple[float, str]] = []
        for r in rows_sorted:
            h, cost = r.get("hashname"), r.get("cost_usd")
            if not isinstance(h, str) or not _finite(cost):
                continue
            known = [float(v) for d, v in ((tracked.get(h) or {}).get("history") or []) if isinstance(d, str) and d <= day and _finite(v)]
            if not known:
                continue
            buy = known[-1]  # history er sortert, eldst først
            top, safe = r.get("buy_usd"), r.get("buy_safe_usd")
            if _finite(top) and _finite(safe) and top > 0 and 0 < safe < top:
                buy = buy * safe / top
            est.append((round(net_usd(buy) - cost, 4), h))
        est.sort(key=lambda e: (-e[0], e[1]))
        rows = {h: [i + 1, m] for i, (m, h) in enumerate(est[:limit])}
        if rows:
            out[day] = {"at": day + "T00:00:00Z", "fee": FEE_VERSION, "est": True, "rows": rows}
    return {d: out[d] for d in sorted(out)[-keep:]}


def update_rank_history(
    hist: object,
    today: str,
    at: str,
    rows_sorted: list[dict],
    tracked: dict[str, dict],
    previous_items: list[dict],
    previous_at: str | None,
) -> tuple[dict[str, dict] | None, str | None]:
    """108D6: fyller inn (seed_rank_history) og legger dagens post oppå (merge_rank_history). Svarer (ny historikk, None), eller
    (None, advarsel) når noe feiler: historikken skal aldri velte en ellers god kjøring, men feilen står i sammendraget
    (kodegjennomgang 1. des 2026; før sto den bare som en logglinje)."""
    try:
        seeded = seed_rank_history(hist, today, rows_sorted, tracked, previous_items, previous_at)
        return merge_rank_history(seeded, today, at, rank_day(rows_sorted)), None
    except Exception as exc:  # noqa: BLE001 – historikken skal aldri velte en ellers god kjøring
        return None, f"rank_history (Tidsreisen) ble ikke oppdatert ({type(exc).__name__}: {exc})"


def potential_of(hashname: str, sets: dict[str, dict], items: dict[str, dict]) -> float | None:
    """Grundig sjekk (9. nov 2026): det MESTE en gjenstand kan være verdt før vi har spurt Steam. steam.tools' `price` er
    laveste utsalgspris; en kjøpsordre kan aldri stå over den (da hadde den blitt handlet), så netto av utsalg − settpris er
    et tak for marginen. None når prisen eller settprisen mangler. Målt 9. nov: 682 av 687 fulgte med ekte margin > 0
    hadde tak > 0 (99 %), og bare 19 667 av 141 585 gjenstander i universet har tak > 0."""
    it = items.get(hashname)
    s = sets.get(it["appid"]) if it else None
    if not it or not s or s.get("cost") is None or it.get("cdn_price") is None:
        return None
    return net_usd(it["cdn_price"]) - float(s["cost"])


def plan_screening(
    by_appid: dict[str, list[str]],
    sets: dict[str, dict],
    screened_games: dict[str, str],
    excluded: set[str],
    budget: int,
    max_age_days: int,
    items: dict[str, dict] | None = None,
    min_potential: float = 0.0,
    stats: dict | None = None,
    screened_items: dict[str, str] | None = None,
) -> tuple[list[str], dict[str, list[str]], list[str]]:
    """Screening-planen. Returnerer (gjenstander å hente, spill → alle kandidater (så vi vet om spillet ble ferdig),
    spill som er dekket uten forespørsler).

    Uten `items` (gamle tester): spill for spill, aldri-screenede FØR re-screening, så billigste sett først; et spill som
    ikke får plass hoppes over til fordel for et mindre; får ingen plass, tas det første delvis.

    Med `items` (grundig sjekk, 9. nov 2026): gjenstand for gjenstand etter TAKET for marginen (potential_of), høyest
    først, på tvers av spill. Gjenstander med tak ≤ `min_potential` hentes ALDRI (de kan ikke være lønnsomme) og teller
    som dekket. Lovende gjenstander som aldri er hentet tas med fra ALLE spill (også screenede: steam.tools' pris kan ha
    steget), gjenstander uten kjent tak bare fra spill som er «due» (aldri screenet eller eldre enn max_age_days), billigste
    sett først etter de lovende. Et due-spill merkes screenet først når alle kandidatene er hentet.
    `screened_items` (kodegjennomgang 9. nov): hashname → dato for lovende gjenstander som ble hentet UTEN kjøpere i spill
    utenfor interessen (de får ingen 0-post); de hoppes over til de er eldre enn max_age_days, ellers ble de samme topp-N
    hentet hver natt og resten av universet nådd aldri."""
    if items is None:
        order = sorted(by_appid.keys(), key=lambda a: (a in screened_games, sets[a]["cost"] or 1e9, a))
        due = [a for a in order if days_since(screened_games.get(a)) >= max_age_days]
        screen: list[str] = []
        screen_games: dict[str, list[str]] = {}
        covered: list[str] = []
        partial: tuple[str, list[str]] | None = None
        for appid in due:
            room = budget - len(screen)
            if room <= 0:
                break
            candidates = [h for h in sorted(by_appid[appid]) if h not in excluded]
            if not candidates:
                covered.append(appid)
                continue
            if len(candidates) > room:
                if partial is None:
                    partial = (appid, candidates)
                continue
            screen += candidates
            screen_games[appid] = candidates
        room = budget - len(screen)
        if partial and room > 0 and partial[0] not in screen_games:
            screen += partial[1][:room]
            screen_games[partial[0]] = partial[1]
        return screen, screen_games, covered

    promising: list[tuple[float, str, str]] = []  # (−tak, appid, hashname)
    unknown: list[tuple[float, str, str]] = []  # (settpris, appid, hashname)
    cand: dict[str, list[str]] = {}
    covered = []
    skipped = 0
    skipped_recent = 0
    for appid in sorted(by_appid.keys()):
        due = days_since(screened_games.get(appid)) >= max_age_days
        fetchable: list[str] = []
        for h in sorted(by_appid[appid]):
            if h in excluded:
                continue
            if screened_items and days_since(screened_items.get(h)) < max_age_days:
                skipped_recent += 1
                continue
            p = potential_of(h, sets, items)
            if p is None:
                if due:
                    unknown.append((float(sets.get(appid, {}).get("cost") or 1e9), appid, h))
                    fetchable.append(h)
            elif p > min_potential:
                promising.append((-p, appid, h))
                fetchable.append(h)
            else:
                skipped += 1
        if due:
            if fetchable:
                cand[appid] = fetchable
            else:
                covered.append(appid)
    promising.sort()
    unknown.sort()
    screen = [h for _, _, h in promising][:budget]
    screen += [h for _, _, h in unknown][: max(budget - len(screen), 0)]
    taken_games = {items[h]["appid"] for h in screen if h in items}
    screen_games = {a: cand[a] for a in cand if a in taken_games}
    if stats is not None:
        stats["screen_promising"] = len(promising)
        stats["screen_unknown"] = len(unknown)
        stats["screen_skipped"] = skipped
        stats["screen_recent"] = skipped_recent
    return screen, screen_games, covered


def choose_verify(
    followed: list[str], margin: dict[str, float], checked: dict[str, str], top: int, cap: int, shown: set[str] | None = None
) -> list[str]:
    """Roterende verifisering, til `cap`: (1) de `top` beste på margin, (2) alle andre med profitt, eldst sjekket først,
    (3) resten av de fulgte, eldst sjekket først. `shown` = gjenstandene som sto med profitt i forrige badges.json: der er
    settprisen rettet for kortantallet, så noen få har profitt i lista uten å ha det i `margin`. Er det flere med profitt enn
    det er plass til (GitHub-kjøringene), går de på omgang i stedet for at de nederste aldri får sin tur."""
    profit = shown or set()
    best = sorted(followed, key=lambda h: margin.get(h, -1e9), reverse=True)
    head = best[:top]
    rest = best[top:]
    rest.sort(key=lambda h: (not (margin.get(h, -1e9) > 0 or h in profit), -days_since(checked.get(h)), h))
    return (head + rest)[:cap]


def validate_run(
    *,
    requests: int,
    processed: int,
    budget: int,
    rows: int,
    previous_rows: int,
    rates_source: str,
    rates_age_days: float,
    drift: float | None,
    zeroed_share: float | None,
    rate_limited: bool,
    timed_out: bool,
    aborted: bool = False,
    no_data: int = 0,
) -> list[str]:
    """Målbare regler for «dårlige data». Tom liste = trygt å publisere."""
    problems: list[str] = []
    if requests < MIN_REQUESTS_TO_PUBLISH:
        problems.append(f"bare {requests} forespørsler ble gjort (minst {MIN_REQUESTS_TO_PUBLISH} kreves)")
    if requests and processed / requests < 0.8:
        problems.append(f"bare {processed} av {requests} svar var tolkbare (krever 80 %)")
    if rows == 0:
        problems.append("ingen gyldige rader")
    if previous_rows and rows < previous_rows * MIN_ROWS_RATIO:
        problems.append(f"{rows} rader er under {int(MIN_ROWS_RATIO * 100)} % av forrige ({previous_rows})")
    if rates_source == "fallback":
        problems.append("kursen er en gammel konstant (Norges Bank og cachen feilet)")
    elif rates_source.startswith("cached") and rates_age_days > 10:
        problems.append(f"kursen er {rates_age_days:.0f} dager gammel")
    if drift is not None and drift > 0.40:
        problems.append(f"medianprisen i toppen endret seg {drift * 100:.0f} % på én natt (grense 40 %)")
    if zeroed_share is not None and zeroed_share > 0.20:
        problems.append(f"{zeroed_share * 100:.0f} % av de verifiserte toppgjenstandene mistet kjøperne sine på én natt (grense 20 %)")
    if (rate_limited or timed_out or aborted) and requests < budget * 0.5:
        why = "struping" if rate_limited else "tid" if timed_out else "nettverksfeil"
        problems.append(f"kjøringen stoppet ({why}) før halve budsjettet ({requests}/{budget})")
    if requests and no_data / requests > 0.30:
        problems.append(f"{no_data} av {requests} svar var uten prisdata (krever under 30 %)")
    return problems


def median(values: list[float]) -> float | None:
    if not values:
        return None
    s = sorted(values)
    mid = len(s) // 2
    return s[mid] if len(s) % 2 else (s[mid - 1] + s[mid]) / 2.0


def step_summary(lines: list[str]) -> None:
    """Skriver til GitHub Actions sin jobbsammendrag når den finnes (ellers bare til loggen)."""
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    text = "\n".join(lines) + "\n"
    if path:
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(text)
        except OSError:
            pass
    for line in lines:
        log(line)


# ---------------------------------------------------------------------------
# Hovedløp
# ---------------------------------------------------------------------------


def main() -> int:
    started = time.time()
    # Windows-konsollen er ikke UTF-8: aldri la en utskrift velte kjøringen (det ga kode 1 i stedet for 3 i en test)
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
        except (AttributeError, ValueError):
            pass
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    state = load_state()
    tracked: dict[str, dict] = state["items"]

    rates, rates_source = fetch_rates(state)
    rates_age_days = days_since((state.get("rates_cache") or {}).get("date")) if rates_source != "norges-bank" else 0.0
    log(f"Kurser ({rates_source}): " + ", ".join(f"{k}={v:.4f}" for k, v in sorted(rates.items())))

    sets, items = load_universe()
    pools = load_pools()
    today = now_iso()[:10]

    # Forrige publiserte fil: rangering (til «nytt siden sist») og antall rader (til valideringen).
    previous_items, previous_at = previous_file()
    previous_rows = len(previous_items)
    prev_rank = prev_ranks(previous_items)

    def is_tracked(st: dict) -> bool:
        return float(st.get("buy_usd") or 0) > 0 and to_int(st.get("n_buy")) >= MIN_BUY_ORDERS

    def is_stale(st: dict) -> bool:
        return days_since(st.get("checked")) >= RECHECK_DAYS

    def pool_size(item: dict, s: dict) -> int:
        """Riktig N: SCE-tellingen fra pool-status når den finnes, ellers steam.tools (som nettsiden gjør)."""
        p = pools.get(item["appid"])
        key = "bg" if item["type"] == "Bakgrunn" else "emote"
        if isinstance(p, dict) and to_int(p.get(key)) > 0:
            return to_int(p.get(key))
        return pool_for(item, s)

    followed = [h for h, st in tracked.items() if h in items and is_tracked(st)]
    interest_games: set[str] = {items[h]["appid"] for h in followed}
    margins: dict[str, float] = {h: margin_for(h, tracked[h], sets, items) for h in followed}
    best_margin: dict[str, float] = {}
    for h in followed:
        appid = items[h]["appid"]
        if margins[h] > best_margin.get(appid, -1e9):
            best_margin[appid] = margins[h]

    # 1) Roterende verifisering: topp VERIFY_TOP, så alle andre med profitt, så de eldst sjekkede av resten, til VERIFY_CAP.
    verify: list[str] = []
    if followed:
        shown = {str(r.get("hashname")) for r in previous_items if isinstance(r.get("margin_usd"), (int, float)) and r["margin_usd"] > 0}
        verify = choose_verify(followed, margins, {h: tracked[h].get("checked") for h in followed}, VERIFY_TOP, min(VERIFY_CAP, BUDGET), shown)
        profit = {h for h in followed if margins[h] > 0 or h in shown}
        oldest = max((days_since(tracked[h].get("checked")) for h in followed), default=0.0)
        log(f"Verifiserer {len(verify)} av {len(followed)} fulgte ({len(interest_games)} spill): topp {min(VERIFY_TOP, len(verify))}, {len(profit.intersection(verify))} av {len(profit)} med profitt, så eldste. Eldste fulgte er {oldest:.0f} dager gammel.")

    # 1b) Startlisten fra Excel (bare første gang).
    seeds_pending: list[str] = []
    if not state.get("seeds_done"):
        seeds_checked = set(state.get("seeds_checked") or [])
        already = set(verify)
        seeds_pending = [h for h in load_seeds(items) if h not in tracked and h not in seeds_checked and h not in already]
        room = max(BUDGET - len(verify), 0)
        verify += seeds_pending[:room]
        log(f"Startlisten fra Excel: {len(seeds_pending[:room])} av {len(seeds_pending)} ugjennomgåtte gjenstander tas med.")
    verify_set = set(verify)
    processed: set[str] = set()

    # 1c) Pool-medlemmer uten kjøpere sjekkes på nytt etter RECHECK_DAYS, maks RECHECK_CAP per natt.
    for h in [h for h, st in tracked.items() if not is_tracked(st) and (h not in items or items[h]["appid"] not in interest_games)]:
        tracked.pop(h, None)
    recheck = [h for h, st in tracked.items() if h in items and not is_tracked(st) and is_stale(st) and h not in verify_set]
    recheck.sort(key=lambda h: (-best_margin.get(items[h]["appid"], -1e9), h))
    recheck = recheck[: max(min(RECHECK_CAP, BUDGET - len(verify)), 0)]
    taken = verify_set | set(recheck)

    # 1e) Runde 66 (Design): alle gjenstander i poolen til de TOP_POOL_GAMES beste spillene (på beste margin) sjekkes minst
    #     hver TOP_POOL_DAYS. dag, eldst først, maks TOP_POOL_CAP per kjøring – forventet verdi (65a) og risikostripa (65b)
    #     bruker hele poolen, så de blir ikke bedre enn den eldste prisen. Kjøres som «verify» (samme håndtering).
    pool_status_plan = load_pool_status()
    top_games = {a for a, _ in sorted(best_margin.items(), key=lambda kv: -kv[1])[:TOP_POOL_GAMES]}
    top_pool = [
        h
        for h, st in tracked.items()
        if h in items and items[h]["appid"] in top_games and h not in taken and days_since(st.get("checked")) >= TOP_POOL_DAYS and pool_status_plan.get(h, {}).get("in_pool") is not False
    ]
    top_pool.sort(key=lambda h: -days_since(tracked[h].get("checked")))
    top_pool = top_pool[: max(min(TOP_POOL_CAP, BUDGET - len(taken)), 0)]
    verify += top_pool
    verify_set |= set(top_pool)
    taken |= set(top_pool)
    log(f"Topp {TOP_POOL_GAMES} spill: {len(top_pool)} poolgjenstander eldre enn {TOP_POOL_DAYS:g} dager sjekkes på nytt.")

    # 1d) Pool-komplettering i fulgte spill.
    pool_queue = [h for h, it in items.items() if it["appid"] in interest_games and h not in tracked and h not in taken]
    pool_queue.sort(key=lambda h: (-best_margin.get(items[h]["appid"], -1e9), items[h]["appid"], h))
    pool_queue = pool_queue[: max(min(POOL_CAP, BUDGET - len(taken)), 0)]
    taken |= set(pool_queue)
    log(f"Pool: {len(recheck)} sjekkes på nytt, {len(pool_queue)} nye pool-medlemmer i fulgte spill.")

    # 2) Screening med hukommelse: spill for spill, billigste sett først. Et spill regnes som screenet når alle
    #    gjenstandene er hentet, og screenes på nytt etter MAX_SCREEN_AGE_DAYS. Ingen cursor som hopper.
    screened_games: dict[str, str] = state.setdefault("screened_games", {})
    # Kodegjennomgang 9. nov: lovende gjenstander hentet uten kjøpere utenfor interesse-spillene får ingen 0-post, så de
    # huskes her (hashname → dato) og hoppes over i MAX_SCREEN_AGE_DAYS; eldre poster ryddes ut
    screened_items: dict[str, str] = state.setdefault("screened_items", {})
    for h in [h for h, d in screened_items.items() if days_since(d) >= MAX_SCREEN_AGE_DAYS]:
        screened_items.pop(h, None)
    by_appid: dict[str, list[str]] = {}
    for h, it in items.items():
        by_appid.setdefault(it["appid"], []).append(h)
    screen_budget = max(BUDGET - len(taken), 0)
    # Alt som er tatt eller kjent fra før (fulgte + 0-poster i fulgte spill) holdes utenfor: de har sine egne køer og tak.
    # Grundig sjekk (9. nov 2026): lovende gjenstander først (taket netto av utsalg − settpris, potential_of), på tvers av
    # spill; gjenstander som ikke kan være lønnsomme hentes aldri.
    screen_stats: dict = {}
    screen, screen_games, covered = plan_screening(by_appid, sets, screened_games, taken | set(tracked.keys()), screen_budget, MAX_SCREEN_AGE_DAYS, items=items, min_potential=SCREEN_MIN_POTENTIAL, screened_items=screened_items, stats=screen_stats)
    for appid in covered:
        screened_games[appid] = today
    universe_size = len(items)
    never = sum(1 for a in by_appid if a not in screened_games)
    log(
        f"Screener {len(screen)} gjenstander i {len(screen_games)} spill: {screen_stats.get('screen_promising', 0)} lovende (tak > {SCREEN_MIN_POTENTIAL:g} $) og "
        f"{screen_stats.get('screen_unknown', 0)} uten kjent tak venter; {screen_stats.get('screen_skipped', 0)} kan ikke være lønnsomme og hoppes over. "
        f"{never} spill er aldri screenet av {len(by_appid)}; universet er {universe_size} gjenstander."
    )

    # 3) Hent, én om gangen, med backoff ved struping.
    queue = (
        [(h, "verify") for h in verify]
        + [(h, "recheck") for h in recheck]
        + [(h, "pool") for h in pool_queue]
        + [(h, "screen") for h in screen]
    )
    stats: dict = {
        "requests": 0, "verified": 0, "rechecked": 0, "pool_checked": 0, "screened": 0,
        "with_buyers": 0, "no_data": 0, "network_failures": 0, "rate_limit_hits": 0, "skipped_currency": 0,
        "rate_limited": False, "timed_out": False, "aborted": None,
    }
    network_failures = 0
    sleep_seconds = SLEEP_SECONDS
    checked_at = now_iso()
    before_buy: dict[str, float] = {h: float(tracked[h].get("buy_usd") or 0) for h in verify_set if h in tracked}
    state_new = STATE_FILE.with_suffix(".json.new")

    def save_progress() -> None:
        """Underveis-lagring til .new: prices.json byttes først når valideringen er grønn."""
        state["universe_size"] = universe_size
        save_json(state_new, state)

    def fetch_with_backoff(hashname: str) -> dict | None:
        """Ved 403/429/HTML: vent (Retry-After eller 90 s → 5 → 15 min), halver tempoet (høyst 24 s mellom oppslagene), prøv igjen. Gir opp etter tre."""
        nonlocal sleep_seconds
        while True:
            try:
                return fetch_orderbook(hashname)
            except RateLimited as err:
                stats["rate_limit_hits"] += 1
                if stats["rate_limit_hits"] > MAX_RATE_LIMIT_HITS:
                    raise
                wait = err.retry_after or BACKOFF_SECONDS[min(stats["rate_limit_hits"], len(BACKOFF_SECONDS)) - 1]
                if time.time() - started + wait > MAX_SECONDS:
                    raise
                sleep_seconds = min(sleep_seconds * 2, 24.0)
                log(f"Steam struper oss ({err}). Venter {wait} sek og senker tempoet til {sleep_seconds:.2f} s mellom forespørsler.")
                time.sleep(wait)

    for i, (hashname, kind) in enumerate(queue):
        if i and i % 100 == 0:
            log(f"  {i}/{len(queue)} ferdig, {sum(1 for st in tracked.values() if is_tracked(st))} fulgte gjenstander")
            save_progress()
        if time.time() - started > MAX_SECONDS:
            log(f"Tidsgrensen på {MAX_SECONDS} sek er nådd. Stopper pent etter {stats['requests']} forespørsler.")
            stats["timed_out"] = True
            break
        if stats["requests"] > 0:
            time.sleep(sleep_seconds + random.uniform(0.0, 0.15))
        try:
            result = fetch_with_backoff(hashname)
        except RateLimited as err:
            log(f"Steam struper oss fortsatt ({err}). Stopper pent etter {stats['requests']} forespørsler.")
            stats["rate_limited"] = True
            break
        except Exception as err:  # noqa: BLE001 - én rar gjenstand skal ikke stoppe hele kjøringen
            log(f"  uventet feil for {hashname}: {err!r}")
            result = None
        stats["requests"] += 1

        if result is None:
            network_failures += 1
            stats["network_failures"] += 1
            if network_failures >= MAX_NETWORK_FAILURES:
                log("For mange nettverksfeil på rad. Stopper.")
                stats["aborted"] = "nett"
                break
            time.sleep(10)  # gi nettet en pause før neste forsøk
            continue
        network_failures = 0
        processed.add(hashname)

        if kind == "verify":
            stats["verified"] += 1
        elif kind == "recheck":
            stats["rechecked"] += 1
        elif kind == "pool":
            stats["pool_checked"] += 1
        else:
            stats["screened"] += 1

        if not result:
            stats["no_data"] += 1
            st_prev = tracked.get(hashname)
            if st_prev is not None:
                st_prev["checked"] = checked_at
                if is_tracked(st_prev):
                    # Fulgt gjenstand uten prisdata: tell bom. Tre netter på rad = fjernet fra markedet → pris 0,
                    # så raden faller ut i stedet for å stå med en pris som ikke finnes (og hogge rotasjonsplass).
                    st_prev["misses"] = to_int(st_prev.get("misses")) + 1
                    if st_prev["misses"] >= MAX_MISSES:
                        st_prev["buy_usd"] = 0.0
                        st_prev["n_buy"] = 0
            continue

        try:
            buy_cents = to_int(result.get("amtMaxBuyOrder"))
            n_buy = to_int(result.get("cBuyOrders"))
            sell_cents = to_int(result.get("amtMinSellOrder"))
            compact = result.get("rgCompactBuyOrders") or []
            levels_raw: list[tuple[int, int]] = []
            if isinstance(compact, list):
                for k in range(0, min(len(compact) - 1, 2 * BOOK_LEVELS - 1), 2):
                    p_cents = to_int(compact[k])
                    qty = to_int(compact[k + 1])
                    if p_cents > 0 and qty > 0:
                        levels_raw.append((p_cents, qty))
            currency_code = to_int(result.get("eCurrency"))
            if currency_code <= 0:
                stats["skipped_currency"] += 1
                log(f"  mangler valuta i svaret for {hashname}, hopper over")
                continue
            currency = STEAM_CURRENCIES.get(currency_code, "?")
            buy_usd = to_usd(buy_cents / 100.0, currency, rates) if buy_cents > 0 else 0.0
            sell_usd = to_usd(sell_cents / 100.0, currency, rates) if sell_cents > 0 else None
            if buy_usd is None:
                stats["skipped_currency"] += 1
                log(f"  ukjent valuta {currency} for {hashname}, hopper over")
                continue

            levels: list[list[float | int]] = []
            for p_cents, qty in levels_raw:
                p_usd = to_usd(p_cents / 100.0, currency, rates)
                if p_usd is not None:
                    levels.append([round(p_usd, 4), qty])
            prev = tracked.get(hashname) or {}
            record = {
                "buy_usd": round(buy_usd, 4),
                "n_buy": n_buy,
                "sell_usd": round(sell_usd, 4) if sell_usd else None,
                "levels": levels,
                "checked": checked_at,
                "history": merge_history(prev.get("history"), today, buy_usd),
                "misses": 0,
            }
            item_appid = items[hashname]["appid"] if hashname in items else None
            if buy_usd > 0 and n_buy >= MIN_BUY_ORDERS:
                tracked[hashname] = record
                stats["with_buyers"] += 1
            elif item_appid in interest_games:
                tracked[hashname] = record
            else:
                tracked.pop(hashname, None)
                screened_items[hashname] = today  # husk at den er sjekket (kodegjennomgang 9. nov)
        except Exception as err:  # noqa: BLE001
            log(f"  kunne ikke tolke svaret for {hashname}: {err!r}")
            continue

    # Bokføring: startlisten, screenede spill.
    if seeds_pending:
        done_now = [h for h in seeds_pending if h in processed]
        remaining = [h for h in seeds_pending if h not in processed]
        if remaining:
            state["seeds_checked"] = sorted(set(state.get("seeds_checked") or []) | set(done_now))
        else:
            state["seeds_done"] = True
            state.pop("seeds_checked", None)
    elif not state.get("seeds_done"):
        state["seeds_done"] = True
    games_done = 0
    for appid, candidates in screen_games.items():
        if all(h in processed for h in candidates):
            screened_games[appid] = today
            games_done += 1
    stats["screened_games"] = games_done
    stats.update({k: v for k, v in screen_stats.items()})
    for legacy in ("cursor", "cursor_hashname"):
        state.pop(legacy, None)
    state["universe_size"] = universe_size
    state["updated_at"] = checked_at
    save_progress()

    # 3b) Ikoner fra markedssøket (bare for fulgte spill uten ikoner, og ikke rett etter at Steam sa nei).
    icons = load_icons()
    stats["icons_requests"] = 0
    stats["icons_games_done"] = 0
    stats["icons_rate_limited"] = False
    icon_todo = sorted((a for a in interest_games if a not in icons["games"]), key=lambda a: (-best_margin.get(a, -1e9), a))
    icons_blocked_recently = days_since(state.get("icons_rate_limited_at")) < 3
    if icon_todo and not stats["rate_limited"] and not stats["timed_out"] and ICON_BUDGET > 0 and not icons_blocked_recently:
        log(f"Ikoner: {len(icon_todo)} fulgte spill mangler ikoner, budsjett {ICON_BUDGET} sider.")
        icon_failures = 0
        for appid in icon_todo:
            if stats["icons_requests"] >= ICON_BUDGET or time.time() - started > MAX_SECONDS:
                break
            start = 0
            total = None
            complete = False
            try:
                while stats["icons_requests"] < ICON_BUDGET:
                    time.sleep(sleep_seconds + random.uniform(0.0, 0.15))
                    page = fetch_search_page(appid, start)
                    stats["icons_requests"] += 1
                    if page is None:
                        icon_failures += 1
                        break
                    icon_failures = 0
                    if not page:
                        break
                    for hashname, icon, type_str in page["results"]:
                        rarity = rarity_from_type(type_str)
                        if rarity is None and "Trading Card" in type_str:
                            continue
                        icons["icons"][hashname] = icon
                        if rarity:
                            icons["rarity"][hashname] = rarity
                    total = page["total"]
                    start += page["pagesize"]
                    if not page["results"] or start >= total:
                        complete = True
                        break
            except RateLimited as err:
                log(f"Steam struper oss på søk ({err}). Stopper ikon-henting etter {stats['icons_requests']} sider; prøver ikke igjen på tre dager.")
                stats["icons_rate_limited"] = True
                state["icons_rate_limited_at"] = checked_at
                break
            except Exception as err:  # noqa: BLE001
                log(f"  uventet feil for søk appid {appid}: {err!r}")
                icon_failures += 1
            if complete:
                icons["games"][appid] = checked_at
                stats["icons_games_done"] += 1
            if icon_failures >= MAX_NETWORK_FAILURES:
                log("For mange nettverksfeil på søk. Stopper ikon-henting.")
                break
        save_json(ICONS_FILE, icons)
        save_progress()
        log(f"Ikoner: {stats['icons_games_done']} spill ferdig, {stats['icons_requests']} sider, {len(icons['icons'])} ikoner i cache.")
    elif icon_todo and icons_blocked_recently:
        log("Ikoner: hopper over søket (Steam sa nei for under tre dager siden).")
    elif not ICONS_FILE.exists():
        save_json(ICONS_FILE, icons)

    def rarity_of(hashname: str, item: dict) -> str | None:
        return item.get("rarity") or icons["rarity"].get(hashname)

    def market_url(hashname: str) -> str:
        return "https://steamcommunity.com/market/listings/753/" + urllib.parse.quote(hashname, safe="")

    # 4) Radene nettsiden viser. Ekskluderte (dropper ikke lenger) tas ut av rangeringen.
    pool_status = load_pool_status()
    sce_cards = load_sce_cards()
    excluded_count = 0
    rows = []
    for hashname, st in tracked.items():
        item = items.get(hashname)
        if not item or not is_tracked(st):
            continue
        ps = pool_status.get(hashname)
        if ps and ps.get("in_pool") is False:
            excluded_count += 1
            continue
        s = sets[item["appid"]]
        pool = pool_size(item, s) or None
        buy_top = float(st["buy_usd"])
        buy, n_top = safe_buy(st.get("levels"), buy_top)  # 65c: profitten regnes fra den trygge prisen
        netto = net_usd(buy)  # runde 101: Steams gebyr, samme formel som nettsiden
        # Runde 64: kortantall = det høyeste av steam.tools og kortbildene; settprisen skaleres opp når steam.tools
        # kjente færre kort (anslag, cost_scaled). Nettsiden (lib/data.ts) og pool-filene gjør det samme når feltet mangler.
        cards_true = true_card_count(s["cards"], icons["cards"].get(item["appid"]), sce_cards.get(item["appid"]))
        cost, cost_scaled = scaled_cost(s["cost"], s["cards"], cards_true)
        cost_foil = s["cost_foil"]
        chance = (100.0 / pool) if pool else None
        chance5 = (100.0 * (1 - (1 - 1 / pool) ** CRAFTS_NORMAL)) if pool else None
        rows.append(
            {
                "appid": item["appid"],
                "game": s["game"],
                "game_url": f"https://www.steamcardexchange.net/index.php?gamepage-appid-{item['appid']}",
                "name": item["name"],
                "url": market_url(hashname),
                "type": item["type"],
                "rarity": rarity_of(hashname, item),
                "hashname": hashname,
                "icon_url": icons["icons"].get(hashname),
                "cards": cards_true or s["cards"],
                "cards_src": s["cards"],
                "cards_foil": s["cards_foil"],
                "cost_usd": cost,
                "cost_scaled": cost_scaled,
                "cost_foil_usd": cost_foil,
                "buy_usd": round(buy_top, 4),
                "buy_safe_usd": round(buy, 4),
                "n_top": n_top,
                "n_buy": st["n_buy"],
                "sell_usd": st.get("sell_usd"),
                "buy_levels": st.get("levels") or [],
                "netto_usd": round(netto, 4),
                "margin_usd": round(netto - cost, 4) if cost is not None else None,
                "margin_foil_usd": round(netto - cost_foil, 4) if cost_foil is not None else None,
                "pool": pool,
                "pool_bg": s["pool_bg"],
                "pool_emote": s["pool_emote"],
                "chance": round(chance, 4) if chance is not None else None,
                "chance5": round(chance5, 4) if chance5 is not None else None,
                "checked": st["checked"],
                "history": history_values(st.get("history")),
                "prev_rank": prev_rank.get(hashname),
            }
        )
    rows = [r for r in rows if row_is_valid(r)]
    rows.sort(key=lambda r: (r["margin_usd"] if r["margin_usd"] is not None else -1e9), reverse=True)
    rows = rows[:MAX_OUTPUT]

    # 108D6 «Tidsreisen»: dagens rang og profitt per rad inn i hukommelsen (prices.json byttes først når valideringen er
    # grønn, så en underkjent kjøring setter ingen spor). Første gang fylles dagene før i dag inn fra det som finnes.
    rank_history_new, history_warning = update_rank_history(state.get("rank_history"), today, checked_at, rows, tracked, previous_items, previous_at)
    if rank_history_new is not None:
        log(f"Tidsreisen: {len(rank_history_new)} datoer i rank_history ({sum(1 for e in rank_history_new.values() if e.get('est'))} anslag).")
    else:
        log(f"ADVARSEL: {history_warning}.")

    # 5) Validering med målbare regler. Dårlige data skal aldri overskrive gode — heller ingen prices.json.
    verified_top = [h for h in verify if h in before_buy and before_buy[h] > 0 and h in processed]
    changes = []
    zeroed = 0
    for h in sorted(verified_top, key=lambda h: margins.get(h, -1e9), reverse=True)[:200]:
        after = float((tracked.get(h) or {}).get("buy_usd") or 0)
        if after > 0:
            changes.append(abs(after - before_buy[h]) / before_buy[h])
    for h in verified_top:
        st = tracked.get(h)
        if not st or not is_tracked(st):
            zeroed += 1
    drift = median(changes)
    zeroed_share = (zeroed / len(verified_top)) if verified_top else None
    followed_now = [h for h, st in tracked.items() if h in items and is_tracked(st)]
    fresh = sum(1 for h in followed_now if days_since(tracked[h].get("checked")) <= 7)
    stats["verified_share"] = round(fresh / len(followed_now), 3) if followed_now else None
    stats["oldest_positive_check"] = round(max((days_since(tracked[h].get("checked")) for h in followed_now), default=0.0), 1)
    stats["price_drift_median"] = round(drift, 4) if drift is not None else None
    stats["zeroed_share"] = round(zeroed_share, 4) if zeroed_share is not None else None
    stats["rates_age_days"] = round(rates_age_days, 1)

    problems = validate_run(
        requests=stats["requests"],
        processed=len(processed),
        budget=BUDGET,
        rows=len(rows),
        previous_rows=previous_rows,
        rates_source=rates_source,
        rates_age_days=rates_age_days,
        drift=drift,
        zeroed_share=zeroed_share,
        rate_limited=stats["rate_limited"],
        timed_out=stats["timed_out"],
        aborted=bool(stats["aborted"]),
        no_data=stats["no_data"],
    )
    summary = [
        "## Datamotoren",
        f"- Forespørsler: {stats['requests']} av {BUDGET} (verifisert {stats['verified']}, sjekket på nytt {stats['rechecked']}, pool {stats['pool_checked']}, screenet {stats['screened']} i {stats['screened_games']} spill)",
        f"- Fulgte gjenstander: {len(followed_now)} ({stats['verified_share'] or 0:.0%} sjekket siste 7 dager, eldste {stats['oldest_positive_check']} dager)",
        f"- Prisdrift (median, topp 200): {f'{drift * 100:.1f} %' if drift is not None else 'n/a'} · mistet kjøpere: {f'{zeroed_share * 100:.1f} %' if zeroed_share is not None else 'n/a'}",
        f"- Nett: {stats['network_failures']} nettverksfeil, {stats['rate_limit_hits']} strupinger, {stats['skipped_currency']} uten valuta, kurs fra {rates_source}",
        f"- Tid: {int(time.time() - started)} sek",
    ]
    if history_warning:
        # synlig i jobbsammendraget og som merknad på kjøringen; publiseringen avgjøres fortsatt bare av valideringen
        summary.append(f"- ADVARSEL: {history_warning}")
        log(f"::warning::Datamotoren: {history_warning}")
    if problems:
        summary.append("")
        summary.append("### Ikke publisert")
        summary += [f"- ADVARSEL: {p}" for p in problems]
        step_summary(summary)
        for p in problems:
            log(f"::warning::Datamotoren publiserte ikke: {p}")
        try:
            state_new.unlink()
        except OSError:
            pass
        log("ADVARSEL: beholder forrige badges.json og prices.json.")
        return 3

    # 4b) games: hele poolen per spill i rangeringen.
    games_out: dict[str, dict] = {}
    for appid in sorted({r["appid"] for r in rows}):
        s = sets[appid]
        entries = []
        for h in sorted(by_appid.get(appid, []), key=lambda x: (items[x]["type"], items[x]["name"].lower())):
            it = items[h]
            st = tracked.get(h)
            pool = pool_size(it, s) or None
            buy = float(st["buy_usd"]) if st else None
            buy_safe, n_top = safe_buy(st.get("levels"), buy) if st and buy else (None, None)  # 65c
            netto = round(net_usd(buy_safe), 4) if buy_safe is not None else None
            entries.append(
                {
                    "hashname": h,
                    "name": it["name"],
                    "type": it["type"],
                    "rarity": rarity_of(h, it),
                    "url": market_url(h),
                    "icon_url": icons["icons"].get(h),
                    "buy_usd": round(buy, 4) if buy is not None else None,
                    "buy_safe_usd": round(buy_safe, 4) if buy_safe is not None else None,
                    "n_top": n_top,
                    "n_buy": to_int(st.get("n_buy")) if st else None,
                    "sell_usd": st.get("sell_usd") if st else None,
                    "buy_levels": (st.get("levels") or []) if st else [],
                    "netto_usd": netto,
                    "margin_usd": round(netto - s["cost"], 4) if netto is not None and s["cost"] is not None else None,
                    "margin_foil_usd": round(netto - s["cost_foil"], 4) if netto is not None and s["cost_foil"] is not None else None,
                    "chance": round(100.0 / pool, 4) if pool else None,
                    "chance5": round(100.0 * (1 - (1 - 1 / pool) ** CRAFTS_NORMAL), 4) if pool else None,
                    "checked": st.get("checked") if st else None,
                    "tracked": bool(st and is_tracked(st)),
                    "in_pool": not (pool_status.get(h, {}).get("in_pool") is False),
                    "pool_reason": pool_status.get(h, {}).get("reason"),
                }
            )
        g_cards = true_card_count(s["cards"], icons["cards"].get(appid), sce_cards.get(appid))
        g_cost, g_scaled = scaled_cost(s["cost"], s["cards"], g_cards)
        games_out[appid] = {
            "appid": appid,
            "game": s["game"],
            "game_url": f"https://www.steamcardexchange.net/index.php?gamepage-appid-{appid}",
            "cards": g_cards or s["cards"],
            "cards_src": s["cards"],
            "cards_foil": s["cards_foil"],
            "cost_usd": g_cost,
            "cost_scaled": g_scaled,
            "cost_foil_usd": s["cost_foil"],
            "pool_bg": s["pool_bg"],
            "pool_emote": s["pool_emote"],
            "icons_complete": appid in icons["games"],
            "cards_art": icons["cards"].get(appid, []),
            "checked_items": sum(1 for e in entries if e["checked"]),
            "items": entries,
        }

    # Stabil rekkefølge (hashname) så git-deltaene blir små; nettsiden sorterer selv etter margin.
    rows.sort(key=lambda r: r["hashname"])
    out = {
        "updated_at": checked_at,
        # Runde 101: formelen margin_usd og prev_rank er regnet med. Nettsiden viser «forrige rang» bare når den er lik sin egen.
        "fee": FEE_VERSION,
        "rates": rates_out(rates, rates_source),
        "image_base": IMAGE_BASE,
        "image_suffix": "/360fx360f",
        "stats": {
            **stats,
            "tracked": len(followed_now),
            "registered": len(tracked),
            "games": len(games_out),
            "icons_cached": len(icons["icons"]),
            "excluded_not_in_pool": excluded_count,
            "universe": universe_size,
            "screened_games_total": len(screened_games),
            "budget": BUDGET,
            "seconds": int(time.time() - started),
        },
        "items": rows,
        "games": games_out,
    }
    if rank_history_new is not None:
        # 108D6: skrives først nå (valideringen er grønn), i samme .new-fil som byttes under
        state["rank_history"] = rank_history_new
        save_progress()
    save_json(OUT_FILE, out)
    state_new.replace(STATE_FILE)  # først nå er tilstanden gyldig
    summary.append(f"- Publisert: {len(rows)} rader, {len(games_out)} spill")
    step_summary(summary)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log("Avbrutt.")
        sys.exit(130)
