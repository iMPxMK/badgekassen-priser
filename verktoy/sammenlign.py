"""Sammenligner prøvens bilder og data med dem nettsiden alt bruker (fasit/ og det åpne bilde-repoet)."""
import io
import json
import statistics as st
import time
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROT = Path(__file__).resolve().parent.parent
RES = ROT / "resultat"
SIDE = "https://impxmk.github.io/badgekassen-assets"
ut = []


def si(t=""):
    ut.append(t)
    print(t)


def les(p, reserve=None):
    try:
        return json.loads((ROT / p).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {} if reserve is None else reserve


def rgba(kilde):
    try:
        return np.asarray(Image.open(kilde).convert("RGBA")).astype(np.float32)
    except Exception:
        return None


lager = {}


def fasitbilde(sti):
    """Bildet nettsiden bruker nå. Hentes ett om gangen fra vårt eget åpne bilde-repo."""
    if sti not in lager:
        lager[sti] = None
        for i in range(3):
            try:
                req = urllib.request.Request(SIDE + sti, headers={"User-Agent": "badgekassen-prove"})
                with urllib.request.urlopen(req, timeout=30) as r:
                    lager[sti] = rgba(io.BytesIO(r.read()))
                break
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    break
                time.sleep(2 * (i + 1))
            except OSError:
                time.sleep(2 * (i + 1))
        time.sleep(0.05)
    return lager[sti]


def avvik(a, b):
    """Snittforskjell 0-255 der minst ett av bildene er synlig, med fargen vektet av gjennomsiktigheten."""
    if a is None or b is None or a.shape != b.shape:
        return None
    pa, pb = a[:, :, :3] * a[:, :, 3:] / 255, b[:, :, :3] * b[:, :, 3:] / 255
    synlig = np.maximum(a[:, :, 3], b[:, :, 3]) > 8
    if not synlig.any():
        return 0.0
    d = np.dstack([np.abs(pa - pb), np.abs(a[:, :, 3:] - b[:, :, 3:])])
    return float(d[synlig].mean())


def overlapp(a, b):
    ma, mb = a[:, :, 3] > 40, b[:, :, 3] > 40
    u = (ma | mb).sum()
    return float((ma & mb).sum() / u) if u else 1.0


def tall(navn, v):
    s = sorted(x for x in v if x is not None)
    if not s:
        si(f"- {navn}: ingen tall")
        return
    p95 = s[min(len(s) - 1, int(len(s) * 0.95))]
    si(f"- {navn}: median {st.median(s):.2f}, 95 % under {p95:.2f}, verst {s[-1]:.2f} ({len(s)} stk.)")


def likt(navn, a, b, nokler, f):
    ulik = [k for k in nokler if f(a.get(k)) != f(b.get(k))]
    si(f"- {navn}: {len(nokler) - len(ulik)} av {len(nokler)} like")
    for k in ulik[:12]:
        si(f"  - `{k}`: PC {f(a.get(k))} · GitHub {f(b.get(k))}")


def felt(*navn):
    return lambda e: None if not e else (tuple(e.get(x) for x in navn) if len(navn) > 1 else e.get(navn[0]))


si("# Bildeprøven")
si()
si("| Steg | Sekunder | Resultat | Minne (MB, høyeste til nå) |")
si("|---|---:|---|---:|")
tider = les("resultat/tider.json", [])
for t in tider:
    si(f"| {t['steg']} | {t['sekunder']} | {'ok' if t['kode'] == 0 else 'feil: ' + str(t['kode'])} | {t['minne_mb']} |")
si(f"| **Sum** | **{sum(t['sekunder'] for t in tider):.0f}** | | |")
si()

# 1. skarpe emoticons
rader = []
for h, sti in les("fasit/emoticons.json").items():
    navn = Path(sti).stem
    f = fasitbilde(sti)
    c = rgba(ROT / "public" / sti.lstrip("/"))
    vk = rgba(ROT / "vulkan" / f"{navn}.webp")
    kilde = rgba(ROT / "kilder" / f"{navn}.png")
    enkel = None
    if kilde is not None:
        enkel = np.asarray(Image.fromarray(kilde.astype(np.uint8)).resize((216, 216), Image.LANCZOS)).astype(np.float32)
    rader.append({"navn": navn, "f": f, "c": c, "kilde": kilde, "cpu": avvik(f, c), "vk": avvik(f, vk), "enkel": avvik(f, enkel), "cpu_vk": avvik(c, vk)})
si("## Skarpe emoticons (forskjell fra PC-ens bilde, 0–255)")
si(f"- Laget: {sum(r['c'] is not None for r in rader)} av {len(rader)}. PC-ens bilde funnet: {sum(r['f'] is not None for r in rader)}.")
tall("Prosessor mot PC", [r["cpu"] for r in rader])
tall("Vulkan uten skjermkort mot PC (før komprimering)", [r["vk"] for r in rader])
tall("Prosessor mot Vulkan", [r["cpu_vk"] for r in rader])
tall("Til sammenligning: vanlig forstørring mot PC", [r["enkel"] for r in rader])
si()

# 2. dataene
fl, nl = les("fasit/life.json"), les("data/life.json")
fi, ni = fl.get("items", {}), nl.get("items", {})
alle = list(fi)
emo = [k for k in alle if fi[k]["type"] == "Emoticon"]
bg = [k for k in alle if fi[k]["type"] != "Emoticon"]
FILER = ("life-class", "life-boxes", "life-parts", "life-rig", "life-faces")
n = {f: les(f"data/{f}.json").get("items", {}) for f in FILER}
p = {f: les(f"fasit/{f}.json") for f in FILER}
si("## Data")
si(f"- Målt: {len(ni)} av {len(alle)}")
for navn in ("brightness", "saturation"):
    tall(f"{navn}, forskjell × 100", [abs((fi[k].get(navn) or 0) - (ni[k].get(navn) or 0)) * 100 for k in alle if k in ni])
likt("Motiv (CLIP)", p["life-class"], n["life-class"], emo, felt("cls"))
begge = [k for k in emo if k in p["life-class"] and k in n["life-class"]]
tall("Motiv, forskjell i sikkerhet × 100", [abs(p["life-class"][k]["score"] - n["life-class"][k]["score"]) * 100 for k in begge])
likt("Øyne og munn funnet", p["life-boxes"], n["life-boxes"], emo, lambda e: None if not e else (len(e.get("eyes") or []), bool(e.get("mouth"))))
med_deler = [k for k in emo if k in p["life-parts"] or k in n["life-parts"]]
likt("Deler", p["life-parts"], n["life-parts"], med_deler, lambda e: None if not e else (e.get("cls"), tuple(sorted(x["kind"] for x in e.get("layers") or []))))
likt("Ansiktslag", p["life-rig"], n["life-rig"], emo, felt("rig", "reason"))
likt("Ansikt (MediaPipe/Haar)", p["life-faces"], n["life-faces"], alle, felt("method"))
likt("Endelig klasse", fi, ni, emo, felt("cls"))
likt("Endelig oppskrift, emoticons", fi, ni, emo, felt("recipe"))
likt("Endelig oppskrift, bakgrunner", fi, ni, bg, felt("recipe"))
tc, tn = les("fasit/life-theme-clip.json"), les("data/life-theme-clip.json").get("games", {})
likt("Tema fra bildene", tc, tn, list(tc), lambda e: e["top"][0][0] if e and e.get("top") else None)
likt("Endelig tema", fl.get("games", {}), nl.get("games", {}), list(fl.get("games", {})), felt("sig", "variant"))
si()

# 3. utklippene
si("## Utklippene (lagene som beveger seg)")


def lagfiler(kilde, k):
    filer = (kilde["life-rig"].get(k) or {}).get("files") or {}
    verdier = filer.values() if isinstance(filer, dict) else filer
    r = {x for x in verdier if isinstance(x, str)}
    d = kilde["life-parts"].get(k) or {}
    r |= {x["file"] for x in d.get("layers") or [] if x.get("file")}
    if d.get("pbase"):
        r.add(d["pbase"])
    return r


par, mangler, ekstra = [], [], []
for k in emo:
    fra_pc, fra_github = lagfiler(p, k), lagfiler(n, k)
    for sti in sorted(fra_pc | fra_github):
        if sti not in fra_github:
            mangler.append(sti)
            continue
        if sti not in fra_pc:
            ekstra.append(sti)
            continue
        a, b = fasitbilde(sti), rgba(ROT / "public" / sti.lstrip("/"))
        if a is not None and b is not None and a.shape == b.shape:
            par.append((overlapp(a, b), avvik(a, b), sti, a, b))
si(f"- Begge har laget: {len(par)}. Bare PC-en: {len(mangler)}. Bare GitHub: {len(ekstra)}.")
if par:
    o = sorted(x[0] for x in par)
    si(f"- Overlapp i form: median {st.median(o) * 100:.1f} %, {sum(x >= 0.95 for x in o)} av {len(o)} har minst 95 %, lavest {o[0] * 100:.1f} %")
    tall("Forskjell i farge", [x[1] for x in par])
    for x in sorted(par, key=lambda x: x[0])[:10]:
        si(f"  - `{x[2]}`: {x[0] * 100:.1f} % overlapp")
for navn, liste in (("Bare PC-en", mangler), ("Bare GitHub", ekstra)):
    if liste:
        si(f"- {navn}: " + ", ".join(f"`{x}`" for x in liste[:20]))
(RES / "rapport.md").write_text("\n".join(ut) + "\n", encoding="utf-8")


# 4. to ark å se på
def rute(a, s=216):
    flate = Image.new("RGBA", (s, s), (24, 32, 44, 255))
    if a is not None:
        im = Image.fromarray(a.astype(np.uint8))
        flate.alpha_composite(im if im.size == (s, s) else im.resize((s, s), Image.NEAREST))
    return flate


def ark(innhold, titler, fil):
    if not innhold:
        return
    b, h = 226, 246
    flate = Image.new("RGB", (b * len(titler) + 10, h * len(innhold) + 24), (12, 16, 22))
    t = ImageDraw.Draw(flate)
    for i, x in enumerate(titler):
        t.text((10 + i * b, 6), x, fill=(255, 255, 255))
    for j, (tekst, bilder) in enumerate(innhold):
        for i, a in enumerate(bilder):
            flate.paste(rute(a).convert("RGB"), (10 + i * b, 24 + j * h))
        t.text((10, 24 + j * h + 220), tekst, fill=(180, 200, 220))
    flate.save(RES / fil, quality=88)


def forskjell(a, b):
    if a is None or b is None or a.shape != b.shape:
        return None
    d = np.clip(np.abs(a[:, :, :3] * a[:, :, 3:] / 255 - b[:, :, :3] * b[:, :, 3:] / 255) * 8, 0, 255)
    return np.dstack([d, np.full(d.shape[:2], 255, np.float32)])


sortert = sorted([r for r in rader if r["cpu"] is not None], key=lambda r: -r["cpu"])
midt = len(sortert) // 2
utvalg = sortert[:6] + sortert[midt : midt + 3]
ark([(f"{r['navn']}  {r['cpu']:.2f}", [r["kilde"], r["f"], r["c"], forskjell(r["f"], r["c"])]) for r in utvalg], ["Steam 54 px", "PC-en", "GitHub", "Forskjell x 8"], "emoticons.jpg")
sortert = sorted(par, key=lambda x: x[0])
midt = len(sortert) // 2
utvalg = sortert[:7] + sortert[midt : midt + 2]
ark([(f"{x[2].replace('/life/', '')}  {x[0] * 100:.0f} %", [x[3], x[4], forskjell(x[3], x[4])]) for x in utvalg], ["PC-en", "GitHub", "Forskjell x 8"], "utklipp.jpg")
