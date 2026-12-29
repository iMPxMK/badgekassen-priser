"""Prøve 3: fire måter å lage kantene på de skarpe emoticonene. Måler hvor nær hver av dem er PC-ens bilde og hvor mange som får
samme bevegelse, og lager to ark å velge fra: ark/kanter.jpg (mørk flate, som på nettsiden) og ark/naer.jpg (lys flate, dobbel størrelse)."""
import io
import json
import statistics as st
import time
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROT = Path(__file__).resolve().parent.parent
RES = ROT / "ark"
RES.mkdir(exist_ok=True)
SIDE = "https://impxmk.github.io/badgekassen-assets"
MATER = {"uten": "A: som PC-en", "nabo": "B: som nå", "mork": "C: svart utenfor", "modell": "D: skarpt omriss"}
ut = []


def si(t=""):
    ut.append(t)
    print(t)
    (RES / "kanter.md").write_text("\n".join(ut) + "\n", encoding="utf-8")


def les(p):
    try:
        return json.loads(Path(p).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def rgba(kilde):
    try:
        return np.asarray(Image.open(kilde).convert("RGBA")).astype(np.float32)
    except Exception:
        return None


def nett(sti):
    for i in range(3):
        try:
            req = urllib.request.Request(SIDE + sti, headers={"User-Agent": "badgekassen-prove"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return rgba(io.BytesIO(r.read()))
        except OSError:
            time.sleep(2 * (i + 1))
    return None


def avvik(a, b):
    if a is None or b is None or a.shape != b.shape:
        return None
    pa, pb = a[:, :, :3] * a[:, :, 3:] / 255, b[:, :, :3] * b[:, :, 3:] / 255
    synlig = np.maximum(a[:, :, 3], b[:, :, 3]) > 8
    if not synlig.any():
        return 0.0
    return float(np.dstack([np.abs(pa - pb), np.abs(a[:, :, 3:] - b[:, :, 3:])])[synlig].mean())


FILER = ("life-class", "life-boxes", "life-parts", "life-rig")
PC = {f: les(ROT / "fasit" / f"{f}.json") for f in FILER}
PC["life"] = les(ROT / "fasit" / "life.json").get("items", {})
hd = les(ROT / "fasit" / "emoticons.json")
emo = sorted(k for k, v in PC["life"].items() if v["type"] == "Emoticon")
N = {}
for m in MATER:
    N[m] = {f: les(ROT / "deler" / f"del-{m}" / "data" / f"{f}.json").get("items", {}) for f in FILER + ("life",)}


def bevegelse(d, k):
    return (d["life"].get(k) or {}).get("recipe")


def motiv(d, k):
    return (d["life-class"].get(k) or {}).get("cls")


def ansikt(d, k):
    e = d["life-boxes"].get(k) or {}
    return len(e.get("eyes") or []), bool(e.get("mouth"))


bilder = {k: {"pc": nett(hd[k])} | {m: rgba(ROT / "deler" / f"del-{m}" / "public" / hd[k].lstrip("/")) for m in MATER} for k in emo}
si("# Prøve 3: fire måter å lage kantene på")
si()
si("| Måte | Laget | Forskjell fra PC-en (0–255): median | 95 % under | verst | Samme motiv | Samme øyne/munn | Samme bevegelse |")
si("|---|---:|---:|---:|---:|---:|---:|---:|")
for m, navn in MATER.items():
    v = sorted(x for x in (avvik(bilder[k]["pc"], bilder[k][m]) for k in emo) if x is not None)
    if not v:
        si(f"| {navn} | 0 | | | | | | |")
        continue
    like = [sum(f(PC, k) == f(N[m], k) for k in emo) for f in (motiv, ansikt, bevegelse)]
    si(f"| {navn} | {len(v)} | {st.median(v):.2f} | {v[int(len(v) * 0.95)]:.2f} | {v[-1]:.2f} | {like[0]} av {len(emo)} | {like[1]} | {like[2]} |")
si()
for m, navn in MATER.items():
    ulik = [k for k in emo if bevegelse(PC, k) != bevegelse(N[m], k)]
    si(f"- {navn}, annen bevegelse enn PC-en: " + (", ".join(f"`{k}` {bevegelse(PC, k)} → {bevegelse(N[m], k)}" for k in ulik) or "ingen"))
si()

# Radene: alle der bevegelsen er ulik for minst én måte, og de fem med størst forskjell mellom A og B ellers.
rader = [k for k in emo if any(bevegelse(PC, k) != bevegelse(N[m], k) for m in MATER)]
resten = sorted((k for k in emo if k not in rader), key=lambda k: -(avvik(bilder[k]["uten"], bilder[k]["nabo"]) or 0))
rader += resten[:5]


def skrift(s):
    try:
        return ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", s)
    except OSError:
        return ImageFont.load_default(size=s)


def rute(a, s, bunn):
    flate = Image.new("RGBA", (s, s), bunn)
    if a is not None:
        im = Image.fromarray(a.astype(np.uint8))
        flate.alpha_composite(im if im.size == (s, s) else im.resize((s, s), Image.NEAREST))
    return flate


def ark(nokler, s, bunn, fil, med_tekst):
    kolonner = ["steam", "pc", *MATER]
    titler = ["Steam, 54 px", "PC-en nå", *MATER.values()]
    luft, under, topp = 12, 48 if med_tekst else 12, 42
    flate = Image.new("RGB", (luft + len(kolonner) * (s + luft), topp + len(nokler) * (s + under)), (12, 16, 22))
    t = ImageDraw.Draw(flate)
    for i, x in enumerate(titler):
        t.text((luft + i * (s + luft), 10), x, fill=(255, 255, 255), font=skrift(19))
    for j, k in enumerate(nokler):
        y = topp + j * (s + under)
        for i, kol in enumerate(kolonner):
            x = luft + i * (s + luft)
            a = rgba(ROT / "deler" / "del-nabo" / "kilder" / f"{Path(hd[k]).stem}.png") if kol == "steam" else bilder[k][kol]
            r = rute(a, s, bunn)
            if med_tekst and kol != "steam":
                d = PC if kol == "pc" else N[kol]
                opp = bevegelse(d, k) or "mangler"
                if "blunker" in opp:  # gul ramme rundt det den tror er øyne
                    p = ImageDraw.Draw(r)
                    for e in (d["life-rig"].get(k) or {}).get("eyes") or []:
                        p.rectangle([e["x"] * s - 2, e["y"] * s - 2, (e["x"] + e["w"]) * s + 2, (e["y"] + e["h"]) * s + 2], outline=(255, 220, 60, 255))
                lik = opp == bevegelse(PC, k)
                t.text((x, y + s + 4), opp.replace(" og ", "/"), fill=(150, 205, 245) if lik else (245, 190, 110), font=skrift(14))
            flate.paste(r.convert("RGB"), (x, y))
        if med_tekst:
            t.text((luft, y + s + 4), f"{j + 1}. {k.split('-', 1)[1]}"[:26], fill=(255, 255, 255), font=skrift(14))
    flate.save(RES / fil, quality=88)
    print(f"{fil}: {(RES / fil).stat().st_size // 1024} kB, {flate.size[0]} x {flate.size[1]} px, {len(nokler)} rader")


ark(rader, 216, (24, 32, 44, 255), "kanter.jpg", True)
nar = [k for k in ("440660-:odinfighter:", "440660-:tyrfighter:", "425650-:hfwitch:", "1995880-:adminni:") if k in bilder]
ark(nar, 432, (132, 160, 184, 255), "naer.jpg", False)
