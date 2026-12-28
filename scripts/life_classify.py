"""
Bildeliv, klassifisering (runde 29): hva forestiller hver emoticon? Zero-shot med CLIP (OpenAI, MIT-lisens), så
oppskriften kan passe motivet (ansikt → øyne/munn, dyr → hale/ører, våpen → svinges, hjerte → slår …).

    python scripts/life_classify.py             # alle emoticons i data/life.json som ikke er klassifisert
    python scripts/life_classify.py --all       # alle på nytt (f.eks. etter endrede klasser/formuleringer)
    python scripts/life_classify.py --limit 20

Modellen openai/clip-vit-large-patch14 (~1,7 GB) lastes ned første gang. CPU holder (~1 s per bilde).
Ut: data/life-class.json → { items: { hashname: { cls, score, top: [[cls, p], …], p: { klasse: sannsynlighet } } } }.
scripts/life.js velger klassen (runde 31: toppen; sommerfugl krever ≥ 0,20; topp < 0,35 → gjenstand + manuell kø).
Overstyring: `override.cls` i life.json vinner alltid.

Runde 31: «sommerfugl» er egen klasse (før var «a butterfly» en formulering under «vinger»), og gjennomsiktige
bilder legges på mørk flate når innholdet er lyst. På hvit flate ble hvite figurer usynlige, og klassifisereren
gjettet på en tom flate («tekst», «flagg»).

Hver klasse har flere formuleringer; sannsynligheten per klasse er summen over formuleringene (softmax over alle).
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
LIFE = ROOT / "data" / "life.json"
HD = ROOT / "data" / "emoticons.json"
OUT = ROOT / "data" / "life-class.json"
MODEL = "openai/clip-vit-large-patch14"

CLASSES: dict[str, list[str]] = {
    "ansikt": ["a cartoon face with eyes and a mouth", "a smiley face emoji", "an anime character's face", "a person's face", "a chibi anime girl", "a meme face", "a cartoon character"],
    "dyr": ["a cartoon animal", "a cute animal mascot", "a monster creature", "a bird", "a pet dog or cat", "a unicorn", "a rabbit", "a fish", "a fox", "a pig"],
    "våpen": ["a sword", "a weapon", "an axe", "a gun", "a bow and arrow"],
    "hjerte": ["a heart symbol", "a red heart", "a pink heart icon", "a heart shape"],
    "blomst": ["a flower", "a rose", "a plant leaf", "a tree", "a blossom"],
    "stjerne": ["sparkles", "a star", "glitter and stars", "a shining twinkle", "a four-pointed sparkle", "a glowing star shape"],
    "sommerfugl": ["a butterfly", "a moth", "a butterfly with colorful wings"],
    "vinger": ["a pair of wings", "angel wings", "bird wings", "a feather"],
    "hånd": ["a hand gesture", "a thumbs up", "a waving hand", "a fist"],
    "mat": ["food", "a drink", "a cake", "fruit", "a bottle", "an egg", "a pie"],
    "flagg": ["a flag", "a national flag", "a striped banner"],
    "tekst": ["text letters", "a single capital letter", "a word written in bold letters", "a symbol or logo", "a pentagram", "a peace sign", "a checkmark"],
    "krystall": ["a gem", "a crystal", "a diamond", "a jewel", "a ring"],
    "gjenstand": ["an object", "a tool", "a toy", "a box", "a crown", "a cross", "a scroll", "a planet", "a vehicle"],
}



def write_json(path: Path, data) -> None:
    """Trygg skriving: midlertidig fil og så bytte, med nye forsøk hvis filen er låst (en annen prosess leser
    den). Uten dette kunne en kjøring krasje midt i, eller etterlate en halvskrevet fil."""
    import os
    import time as _t

    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False), "utf-8")
    for i in range(20):
        try:
            os.replace(tmp, path)
            return
        except OSError:
            _t.sleep(0.25 * (i + 1))
    raise OSError(f"Fikk ikke skrevet {path} (låst)")

def load(p: Path, fb):
    try:
        return json.loads(p.read_text("utf-8"))
    except Exception:
        return fb


def load_rgb(p: Path) -> np.ndarray | None:
    img = cv2.imread(str(p), cv2.IMREAD_UNCHANGED)
    if img is None:
        return None
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
    if img.shape[2] == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
    a = img[:, :, 3:4].astype(np.float32) / 255.0
    # hvit bak gjennomsiktig (slik CLIP har sett ikoner), men mørk når innholdet selv er lyst: ellers forsvinner hvite
    # figurer på hvitt (runde 31, regel 6)
    vis = img[:, :, 3] > 128
    lum = float(img[:, :, :3][vis].mean()) / 255.0 if vis.any() else 0.0
    bg = np.full_like(img[:, :, :3], 24 if lum > 0.6 else 255)
    rgb = (img[:, :, :3].astype(np.float32) * a + bg.astype(np.float32) * (1 - a)).astype(np.uint8)
    return cv2.cvtColor(rgb, cv2.COLOR_BGR2RGB)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    a = ap.parse_args()
    life = load(LIFE, {"items": {}})["items"]
    hd = load(HD, {"files": {}}).get("files", {})
    out = load(OUT, {"generated": None, "items": {}})
    out.setdefault("items", {})
    todo = [k for k, e in life.items() if e.get("type") == "Emoticon" and hd.get(k) and (a.all or (out["items"].get(k) or {}).get("v") != 3)]
    if a.limit:
        todo = todo[: a.limit]
    print(f"Emoticons aa klassifisere: {len(todo)}")
    if not todo:
        return 0
    import torch
    from PIL import Image
    from transformers import CLIPModel, CLIPProcessor

    model = CLIPModel.from_pretrained(MODEL).eval()
    proc = CLIPProcessor.from_pretrained(MODEL)
    names, owner = [], []
    for c, phrases in CLASSES.items():
        for ph in phrases:
            names.append(f"an emoticon of {ph}")
            owner.append(c)
    # Transformers 5 endret get_*_features; vanlig forward gir logits_per_image direkte (allerede skalert).
    text_inputs = proc(text=names, return_tensors="pt", padding=True)
    cls_list = list(CLASSES.keys())
    idx = {c: [i for i, o in enumerate(owner) if o == c] for c in cls_list}
    t0 = time.time()
    counts: dict[str, int] = {}
    for n, k in enumerate(todo, 1):
        rgb = load_rgb(ROOT / "public" / hd[k].lstrip("/"))
        if rgb is None:
            continue
        with torch.no_grad():
            im = proc(images=Image.fromarray(rgb), return_tensors="pt")
            res = model(input_ids=text_inputs["input_ids"], attention_mask=text_inputs["attention_mask"], pixel_values=im["pixel_values"])
            p = res.logits_per_image[0].softmax(dim=-1).numpy()
        per = {c: float(p[idx[c]].sum()) for c in cls_list}
        top = sorted(per.items(), key=lambda x: -x[1])[:3]
        out["items"][k] = {"cls": top[0][0], "score": round(top[0][1], 3), "top": [[c, round(v, 3)] for c, v in top], "p": {c: round(v, 3) for c, v in per.items()}, "v": 3}
        counts[top[0][0]] = counts.get(top[0][0], 0) + 1
        if n % 25 == 0:
            write_json(OUT, out)
            print(f"  {n}/{len(todo)} ({(time.time() - t0) / n:.1f} s/bilde)")
    out["generated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(OUT, out)
    print("Ferdig:", json.dumps(dict(sorted(counts.items(), key=lambda x: -x[1])), ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
