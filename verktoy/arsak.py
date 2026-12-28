"""Prøve 2: hvorfor ble noen emoticons annerledes enn på PC-en? Sammenligner to kjøringer på samme slags maskin:
del-pc (PC-ens egne bilder) og del-github (bildene laget her). Er del-pc lik PC-en, er det bildene som gir forskjellen;
er den ulik, er det programversjonene. Lager også ark/de-ni.jpg."""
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
DEL = {"pc": ROT / "deler" / "del-pc", "github": ROT / "deler" / "del-github"}
ut = []


def si(t=""):
    ut.append(t)
    print(t)
    (RES / "arsak.md").write_text("\n".join(ut) + "\n", encoding="utf-8")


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


FILER = ("life-class", "life-boxes", "life-parts", "life-rig")
F = {f: les(ROT / "fasit" / f"{f}.json") for f in FILER} | {"life": les(ROT / "fasit" / "life.json").get("items", {})}
N = {d: {f: les(m / "data" / f"{f}.json").get("items", {}) for f in FILER + ("life",)} for d, m in DEL.items()}
hd, p1 = les(ROT / "fasit" / "emoticons.json"), les(ROT / "fasit" / "prove1.json")
emo = sorted(k for k, v in F["life"].items() if v["type"] == "Emoticon")


def hva(d, felt, k):
    e = d[{"motiv": "life-class", "øyne og munn": "life-boxes", "deler": "life-parts", "ansiktslag": "life-rig", "klasse": "life", "oppskrift": "life"}[felt]].get(k)
    if not e:
        return None
    if felt == "øyne og munn":
        return len(e.get("eyes") or []), bool(e.get("mouth"))
    if felt == "deler":
        return e.get("cls"), tuple(sorted(x["kind"] for x in e.get("layers") or []))
    if felt == "ansiktslag":
        return e.get("rig"), e.get("reason")
    return e.get("recipe" if felt == "oppskrift" else "cls")


si("# Prøve 2: hvorfor ble noen annerledes?")
si()
si("| Like med PC-en, av 53 | PC-ens bilder, kjørt her | Bildene laget her |")
si("|---|---:|---:|")
for felt in ("motiv", "øyne og munn", "deler", "ansiktslag", "klasse", "oppskrift"):
    a = [sum(hva(F, felt, k) == hva(N[d], felt, k) for k in emo) for d in ("pc", "github")]
    si(f"| {felt} | {a[0]} | {a[1]} |")
si()
for d, navn in (("pc", "PC-ens bilder"), ("github", "bildene laget her")):
    v = [abs(F["life-class"][k]["score"] - N[d]["life-class"][k]["score"]) * 100 for k in emo if k in F["life-class"] and k in N[d]["life-class"]]
    if v:
        si(f"- Sikkerhet i motivet, {navn}: forskjell median {st.median(v):.2f}, verst {max(v):.2f} prosentpoeng ({len(v)} stk.)")
for felt, kilde in (("motiv", "motiv"), ("oppskrift", "oppskrift")):
    ulik = [k for k in emo if p1.get(kilde, {}).get(k, hva(F, felt, k)) != hva(N["github"], felt, k)]
    si(f"- Samme {felt} som i prøve 1 når bildene lages her: {len(emo) - len(ulik)} av {len(emo)}" + ("" if not ulik else ": ulik " + ", ".join(f"`{k}`" for k in ulik)))
si()

ni = sorted(set(p1.get("motiv", {})) | set(p1.get("oppskrift", {})))
ni += [k for k in emo if k not in ni and any(hva(F, "oppskrift", k) != hva(N[d], "oppskrift", k) for d in DEL)]


def topp(d, k):
    e = d["life-class"].get(k) or {}
    return ", ".join(f"{a} {b * 100:.0f}" for a, b in (e.get("top") or [])[:2]) or "–"


si("| Emoticon | PC-en | PC-ens bilde, kjørt her | Bildet laget her | Årsak |")
si("|---|---|---|---|---|")
telling = {}
for k in ni:
    lik = {d: hva(F, "oppskrift", k) == hva(N[d], "oppskrift", k) and hva(F, "motiv", k) == hva(N[d], "motiv", k) for d in DEL}
    arsak = "lik begge veier" if lik["pc"] and lik["github"] else "bildet" if lik["pc"] else "programversjon"
    telling[arsak] = telling.get(arsak, 0) + 1
    si(f"| `{k}` | " + " | ".join(f"{hva(d, 'oppskrift', k)} ({topp(d, k)}; øyne/munn {hva(d, 'øyne og munn', k)})" for d in (F, N["pc"], N["github"])) + f" | {arsak} |")
si()
si(f"Årsak, antall: {telling}")
for f in ("versjoner.txt",):
    t = DEL["pc"] / "resultat" / f
    if t.exists():
        si("Versjoner: " + ", ".join(x for x in t.read_text().split() if x.split("==")[0] in ("torch", "torchvision", "transformers", "mediapipe", "opencv-python-headless", "opencv-contrib-python", "ncnn", "numpy", "pillow", "cv2")))

# Arket: hver rad er én emoticon. Det som beveger seg, vises i farge; resten er dempet.
S, LUFT, TEKST = 216, 14, 66
try:
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 19)
except OSError:
    font = ImageFont.load_default(size=19)


def rute(a):
    flate = Image.new("RGBA", (S, S), (24, 32, 44, 255))
    if a is not None:
        im = Image.fromarray(a.astype(np.uint8))
        flate.alpha_composite(im if im.size == (S, S) else im.resize((S, S), Image.NEAREST))
    return flate.convert("RGB")


def beveger(d, k, bilde, hent):
    """Lagene oppskriften bruker. Uten lag beveger hele figuren seg."""
    if bilde is None:
        return None, "mangler"
    opp = hva(d, "oppskrift", k) or ""
    rigg, deler = d["life-rig"].get(k) or {}, d["life-parts"].get(k) or {}
    filer = [v for n, v in (rigg.get("files") or {}).items() if n in ("eyes", "mouth-0")] if rigg.get("rig") and ("blunker" in opp or "snakker" in opp) else []
    if not filer and deler.get("layers"):
        filer = [x["file"] for x in deler["layers"] if x.get("file")]
    maske = np.zeros(bilde.shape[:2], bool)
    for sti in filer:
        l = hent(sti)
        if l is not None and l.shape == bilde.shape:
            maske |= l[:, :, 3] > 40
    if not maske.any():
        return bilde, "hele figuren"
    r = bilde.copy()
    r[~maske, :3] = r[~maske, :3] * 0.28 + 20
    return r, "delen i farge"


titler = ["Steam, 54 px", "PC-en", "GitHub", "PC: beveger seg", "GitHub: beveger seg"]
bredde, hoyde = LUFT + len(titler) * (S + LUFT), 44 + len(ni) * (S + TEKST)
flate = Image.new("RGB", (bredde, hoyde), (12, 16, 22))
t = ImageDraw.Draw(flate)
for i, x in enumerate(titler):
    t.text((LUFT + i * (S + LUFT), 12), x, fill=(255, 255, 255), font=font)
for j, k in enumerate(ni):
    y = 44 + j * (S + TEKST)
    navn = Path(hd[k]).stem
    a, b = nett(hd[k]), rgba(DEL["github"] / "public" / hd[k].lstrip("/"))
    ma, ta = beveger(F, k, a, nett)
    mb, tb = beveger(N["github"], k, b, lambda sti: rgba(DEL["github"] / "public" / sti.lstrip("/")))
    for i, x in enumerate([rgba(DEL["github"] / "kilder" / f"{navn}.png"), a, b, ma, mb]):
        flate.paste(rute(x), (LUFT + i * (S + LUFT), y))
    t.text((LUFT, y + S + 4), f"{j + 1}. {k.split('-', 1)[1]}", fill=(255, 255, 255), font=font)
    t.text((LUFT + S + LUFT, y + S + 4), f"PC: {hva(F, 'oppskrift', k)} ({ta})", fill=(150, 205, 245), font=font)
    t.text((LUFT + S + LUFT, y + S + 28), f"GitHub: {hva(N['github'], 'oppskrift', k)} ({tb})", fill=(245, 205, 130), font=font)
flate.save(RES / "de-ni.jpg", quality=86)
print(f"de-ni.jpg: {(RES / 'de-ni.jpg').stat().st_size // 1024} kB, {bredde} x {hoyde} px")
