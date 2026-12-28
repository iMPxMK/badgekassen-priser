"""
Bildeliv, steg 3 for emoticons (runde 28): finn øyne og munn på TEGNEDE figurer med OWLv2 (Google, Apache 2.0),
en «zero-shot»-detektor: vi beskriver det vi leter etter med ord («eye», «mouth»), og den finner det også på tegneserier
der MediaPipe gir opp.

    python scripts/life_detect.py             # alle emoticons i data/life.json som ikke er detektert ennå
    python scripts/life_detect.py --all       # alle på nytt
    python scripts/life_detect.py --limit 20  # test
    python scripts/life_detect.py --only 1004770-mnsarcanist
    python scripts/life_detect.py --idx 31,71,92   # etter nummer i tmp/life_overview.json (scripts/life_overview.py)

Modellen google/owlv2-base-patch16-ensemble (~600 MB) lastes ned første gang til Hugging Face-cachen. CPU holder
(~2 s per bilde). Ut: data/life-boxes.json → { items: { hashname: { eyes: [{x,y,w,h}…], mouth: {x,y,w,h}|null,
scores, source: "owl" } } } i brøk 0–1 av 216 px-bildet. scripts/life_rig.py skjærer så ut lagene.

Slik velges regionene (to pass):
  1. Hele bildet, flere formuleringer per ting (øye/øyne/munn/smil + ansikt/hode). Øyne = de to beste enkeltøynene på
     samme høyde som ikke overlapper, ellers én «øyne»-boks. Munn = beste munn UNDER øynene.
  2. Fant vi et ansikt/hode men ingen øyne: zoom inn på ansiktet (utsnitt med 15 % luft, skalert opp) og prøv igjen;
     treffene regnes tilbake til hele bildet. Små fjes i et stort bilde trenger det.
Alt under terskel → ingen regioner (rig: false → Objekt).
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np
import cv2

ROOT = Path(__file__).resolve().parent.parent
LIFE = ROOT / "data" / "life.json"
HD = ROOT / "data" / "emoticons.json"
OUT = ROOT / "data" / "life-boxes.json"
OVERVIEW = ROOT / "tmp" / "life_overview.json"
MODEL = "google/owlv2-base-patch16-ensemble"
# label-grupper: 0 = enkeltøye, 1 = øyepar, 2 = munn, 3 = ansikt/hode
QUERIES = [
    ("an eye", 0),
    ("a cartoon eye", 0),
    ("eyes", 1),
    ("a pair of eyes", 1),
    ("a mouth", 2),
    ("a smile", 2),
    ("an open mouth", 2),
    ("a face", 3),
    ("a cartoon face", 3),
    ("a head", 3),
]
THR = 0.04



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


def slug_of(hashname: str) -> str | None:
    parts = hashname.split(":")
    if len(parts) < 3:
        return None
    return f"{hashname.split('-')[0]}-{parts[1]}"


def load_rgb(p: Path) -> np.ndarray | None:
    img = cv2.imread(str(p), cv2.IMREAD_UNCHANGED)
    if img is None:
        return None
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
    if img.shape[2] == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
    a = img[:, :, 3:4].astype(np.float32) / 255.0
    bg = np.full_like(img[:, :, :3], 128)
    rgb = (img[:, :, :3].astype(np.float32) * a + bg.astype(np.float32) * (1 - a)).astype(np.uint8)
    return cv2.cvtColor(rgb, cv2.COLOR_BGR2RGB)


def iou(a, b) -> float:
    ax1, ay1 = a["x"] + a["w"], a["y"] + a["h"]
    bx1, by1 = b["x"] + b["w"], b["y"] + b["h"]
    ix = max(0.0, min(ax1, bx1) - max(a["x"], b["x"]))
    iy = max(0.0, min(ay1, by1) - max(a["y"], b["y"]))
    inter = ix * iy
    return inter / max(1e-9, a["w"] * a["h"] + b["w"] * b["h"] - inter)


def pick(dets: list[dict]) -> dict:
    """dets: [{group, score, box{x,y,w,h}}] → {eyes: [...], mouth, face, scores}"""
    eyes1 = sorted([d for d in dets if d["group"] == 0 and 0.03 < d["box"]["w"] < 0.6 and 0.02 < d["box"]["h"] < 0.5], key=lambda d: -d["score"])
    pair = sorted([d for d in dets if d["group"] == 1 and 0.12 < d["box"]["w"] < 0.95 and 0.04 < d["box"]["h"] < 0.5], key=lambda d: -d["score"])
    mouths = sorted([d for d in dets if d["group"] == 2 and 0.04 < d["box"]["w"] < 0.9 and 0.02 < d["box"]["h"] < 0.5], key=lambda d: -d["score"])
    faces = sorted([d for d in dets if d["group"] == 3 and 0.15 < d["box"]["w"] < 1.0 and 0.15 < d["box"]["h"] < 1.0], key=lambda d: -d["score"])
    eyes: list[dict] = []
    escore = 0.0
    for i, a in enumerate(eyes1[:8]):
        for b in eyes1[i + 1 : 8]:
            cy_a, cy_b = a["box"]["y"] + a["box"]["h"] / 2, b["box"]["y"] + b["box"]["h"] / 2
            if abs(cy_a - cy_b) < 0.12 and iou(a["box"], b["box"]) < 0.15 and abs(a["box"]["x"] - b["box"]["x"]) > 0.04:
                eyes = sorted([a["box"], b["box"]], key=lambda q: q["x"])
                escore = min(a["score"], b["score"])
                break
        if eyes:
            break
    if not eyes and pair:
        eyes = [pair[0]["box"]]
        escore = pair[0]["score"]
    if not eyes and eyes1:
        eyes = [eyes1[0]["box"]]
        escore = eyes1[0]["score"]
    mouth = None
    mscore = 0.0
    if eyes:
        ecy = sum(e["y"] + e["h"] / 2 for e in eyes) / len(eyes)
        for m in mouths:
            b = m["box"]
            if b["y"] + b["h"] / 2 > ecy + 0.03 and all(iou(b, e) < 0.3 for e in eyes):
                mouth = b
                mscore = m["score"]
                break
    return {"eyes": eyes, "mouth": mouth, "face": faces[0]["box"] if faces else None, "scores": {"eyes": round(escore, 3), "mouth": round(mscore, 3), "face": round(faces[0]["score"], 3) if faces else 0}}


class Detector:
    def __init__(self) -> None:
        import torch
        from transformers import Owlv2ForObjectDetection, Owlv2Processor

        self.torch = torch
        self.proc = Owlv2Processor.from_pretrained(MODEL)
        self.model = Owlv2ForObjectDetection.from_pretrained(MODEL).eval()
        self.texts = [q for q, _ in QUERIES]
        self.groups = [g for _, g in QUERIES]

    def run(self, rgb: np.ndarray) -> list[dict]:
        from PIL import Image

        h, w = rgb.shape[:2]
        inputs = self.proc(text=[self.texts], images=Image.fromarray(rgb), return_tensors="pt")
        with self.torch.no_grad():
            outputs = self.model(**inputs)
        side = max(h, w)
        res = self.proc.post_process_grounded_object_detection(outputs, threshold=THR, target_sizes=self.torch.tensor([[side, side]]))[0]
        dets = []
        for score, label, box in zip(res["scores"].tolist(), res["labels"].tolist(), res["boxes"].tolist()):
            x0, y0, x1, y1 = box
            x0, y0, x1, y1 = max(0.0, x0), max(0.0, y0), min(float(w), x1), min(float(h), y1)
            if x1 - x0 < 2 or y1 - y0 < 2:
                continue
            dets.append({"group": self.groups[int(label)], "score": float(score), "box": {"x": x0 / w, "y": y0 / h, "w": (x1 - x0) / w, "h": (y1 - y0) / h}})
        return dets


def rnd(b: dict) -> dict:
    return {k: round(float(v), 4) for k, v in b.items()}


def detect_one(det: Detector, rgb: np.ndarray) -> dict:
    dets = det.run(rgb)
    p = pick(dets)
    p["raw"] = len(dets)
    p["pass"] = 1
    if not p["eyes"] and p["face"]:
        # pass 2: zoom på ansiktet
        h, w = rgb.shape[:2]
        f = p["face"]
        pad = 0.15
        x0 = max(0, int((f["x"] - f["w"] * pad) * w))
        y0 = max(0, int((f["y"] - f["h"] * pad) * h))
        x1 = min(w, int((f["x"] + f["w"] * (1 + pad)) * w))
        y1 = min(h, int((f["y"] + f["h"] * (1 + pad)) * h))
        if x1 - x0 > 24 and y1 - y0 > 24:
            crop = rgb[y0:y1, x0:x1]
            cw, ch = x1 - x0, y1 - y0
            d2 = det.run(crop)
            p2 = pick(d2)
            if p2["eyes"]:
                back = lambda b: {"x": (x0 + b["x"] * cw) / w, "y": (y0 + b["y"] * ch) / h, "w": b["w"] * cw / w, "h": b["h"] * ch / h}
                p["eyes"] = [back(e) for e in p2["eyes"]]
                p["mouth"] = back(p2["mouth"]) if p2["mouth"] else None
                p["scores"] = {**p["scores"], "eyes": p2["scores"]["eyes"], "mouth": p2["scores"]["mouth"]}
                p["pass"] = 2
    p["eyes"] = [rnd(e) for e in p["eyes"]]
    p["mouth"] = rnd(p["mouth"]) if p["mouth"] else None
    p["face"] = rnd(p["face"]) if p["face"] else None
    return p


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--only", default=None)
    ap.add_argument("--idx", default=None, help="kommaseparerte numre fra tmp/life_overview.json")
    a = ap.parse_args()
    life = load(LIFE, {"items": {}})["items"]
    hd = load(HD, {"files": {}}).get("files", {})
    out = load(OUT, {"generated": None, "items": {}})
    out.setdefault("items", {})
    wanted = None
    if a.idx:
        keys = load(OVERVIEW, [])
        wanted = {keys[int(i)] for i in a.idx.split(",") if keys and int(i) < len(keys)}
    todo = []
    for k, e in life.items():
        if e.get("type") != "Emoticon" or not hd.get(k):
            continue
        slug = slug_of(k)
        if a.only and slug != a.only:
            continue
        if wanted is not None and k not in wanted:
            continue
        if not a.all and wanted is None and not a.only and k in out["items"]:
            continue
        todo.append((k, slug))
    if a.limit:
        todo = todo[: a.limit]
    print(f"Emoticons aa detektere: {len(todo)}")
    if not todo:
        return 0
    det = Detector()
    t0 = time.time()
    stats = {"eyes": 0, "mouth": 0, "pass2": 0, "none": 0}
    for n, (k, slug) in enumerate(todo, 1):
        rgb = load_rgb(ROOT / "public" / hd[k].lstrip("/"))
        if rgb is None:
            out["items"][k] = {"eyes": [], "mouth": None, "source": "owl", "error": "bilde"}
            stats["none"] += 1
            continue
        p = detect_one(det, rgb)
        p["source"] = "owl"
        out["items"][k] = p
        if p["eyes"]:
            stats["eyes"] += 1
        if p["mouth"]:
            stats["mouth"] += 1
        if p["pass"] == 2:
            stats["pass2"] += 1
        if not p["eyes"] and not p["mouth"]:
            stats["none"] += 1
        if n % 10 == 0:
            write_json(OUT, out)
            print(f"  {n}/{len(todo)} {stats} ({(time.time() - t0) / n:.1f} s/bilde)")
    out["generated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(OUT, out)
    print(f"Ferdig: {stats}, {(time.time() - t0) / max(1, len(todo)):.1f} s/bilde. Skrevet {OUT.relative_to(ROOT)}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
