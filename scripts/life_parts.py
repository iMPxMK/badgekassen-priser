"""
Bildeliv, delrigg (runde 29): bevegelige deler for emoticons som ikke (bare) er ansikter.

    python scripts/life_parts.py             # alle emoticons i data/life.json som ikke er behandlet
    python scripts/life_parts.py --all       # alle på nytt
    python scripts/life_parts.py --only 1004770-mnsarcanist
    python scripts/life_parts.py --idx 18,47,100   # etter nummer i tmp/life_overview.json

Per klasse (fra data/life-class.json, CLIP):
  dyr      → hale / øre / vinge skjæres ut som egne lag (kan bevege seg), dreiepunkt der delen møter kroppen
  vinger   → hver vinge blir et lag, dreiepunkt mot kroppen (eller midtlinjen)
  våpen    → hele figuren svinges om håndtaket (dreiepunkt = håndtaket)
  blomst   → hele figuren svaier om stilkens bunn
  hånd     → hele figuren vinker om håndleddet
  resten   → ingen deler (helkroppsbevegelse i nettleseren)

Verktøy: OWLv2 (finn delen med ord) + SAM (Meta, Apache 2.0: presis maske fra boksen). Hullet etter en utskåret del
males inn (OpenCV Telea) der det ligger inne i kroppen; det som stakk ut, blir gjennomsiktig i basen.
Ut: public/life/<slug>/pbase.webp + part-<kind>-<n>.webp, data/life-parts.json
    { items: { hashname: { cls, pbase, layers: [{ kind, file|null, pivot: [x, y], box }], reason } } }
scripts/life_rig.py bruker pbase (når den finnes) som utgangspunkt for ansiktsriggen, så en hund med hale kan både
logre og blunke uten dobbel hale.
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
CLASSES = ROOT / "data" / "life-class.json"
OUT = ROOT / "data" / "life-parts.json"
LAYERS = ROOT / "public" / "life"
SHEETS = ROOT / "tmp" / "life_sheets"
OVERVIEW = ROOT / "tmp" / "life_overview.json"
OWL = "google/owlv2-base-patch16-ensemble"
SAM = "facebook/sam-vit-base"
SIZE = 216

# Hva vi spør etter per klasse: (kind, formuleringer, modus). modus "cut" = skjær ut som eget lag, "pivot" = hele
# figuren beveger seg om dette punktet (ingen utskjæring).
PLAN: dict[str, list[tuple[str, list[str], str]]] = {
    "dyr": [("tail", ["a tail", "an animal tail"], "cut"), ("ear", ["an ear", "an animal ear"], "cut"), ("wing", ["a wing"], "cut")],
    "vinger": [("wing", ["a wing", "a butterfly wing", "an angel wing"], "cut")],
    "sommerfugl": [("wing", ["a butterfly wing", "a wing"], "cut")],
    "våpen": [("handle", ["the handle of a sword", "a hilt", "a weapon grip"], "pivot")],
    "blomst": [("stem", ["the stem of a flower", "a stem"], "pivot")],
    "hånd": [("wrist", ["a wrist", "the bottom of a hand"], "pivot")],
    # Runde 29: uten modeller – piksel-øyer (gnister), bokstaver (øyer eller kolonnegap), fire flaggstriper
    "stjerne": [("sparkle", [], "islands")],
    "tekst": [("letter", [], "letters")],
    "flagg": [("strip", [], "strips")],
}
PART_MIN = 0.08  # runde 29: utskårne deler under 8 % av bildet beveges ikke (de slås tilbake i basen)
ISLAND_MIN = 0.015  # løse piksel-øyer (gnister, bokstaver) trenger ingen innmaling og kan være mindre
MAX_LAYERS = 4  # runde 29: maks fire lag; flere → de minste slås sammen i basen
THR = 0.08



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


OVERRIDE: dict[str, str] = {}  # override.cls fra life.json (fylles i main)


def class_of(c: dict | None, key: str | None = None) -> str | None:
    """Samme klasse som chooseClass i scripts/life.js (v4, runde 33): override vinner; ellers klassifisererens topp,
    sommerfugl bare med «butterfly» ≥ 0,20 (ellers vinger). Usikker (topp < 0,25 OG under 8 pp foran nummer to) gir
    «gjenstand» (ingen deler)."""
    if key and key in OVERRIDE:
        return OVERRIDE[key]
    if not c or not c.get("top"):
        return None
    best, bp = c["top"][0]
    second = c["top"][1][1] if len(c["top"]) > 1 else 0.0
    if bp < 0.25 and bp - second < 0.08:
        return "gjenstand"
    if best in ("sommerfugl", "vinger"):
        p = c.get("p") or {k: v for k, v in c["top"]}
        return "sommerfugl" if p.get("sommerfugl", 0) >= 0.2 else "vinger"
    return best


class Models:
    def __init__(self) -> None:
        import torch
        from transformers import Owlv2ForObjectDetection, Owlv2Processor, SamModel, SamProcessor

        self.torch = torch
        self.owl_p = Owlv2Processor.from_pretrained(OWL)
        self.owl = Owlv2ForObjectDetection.from_pretrained(OWL).eval()
        self.sam_p = SamProcessor.from_pretrained(SAM)
        self.sam = SamModel.from_pretrained(SAM).eval()

    def find(self, rgb: np.ndarray, phrases: list[str]) -> list[dict]:
        from PIL import Image

        h, w = rgb.shape[:2]
        inputs = self.owl_p(text=[phrases], images=Image.fromarray(rgb), return_tensors="pt")
        with self.torch.no_grad():
            out = self.owl(**inputs)
        side = max(h, w)
        res = self.owl_p.post_process_grounded_object_detection(out, threshold=THR, target_sizes=self.torch.tensor([[side, side]]))[0]
        dets = []
        for score, box in zip(res["scores"].tolist(), res["boxes"].tolist()):
            x0, y0, x1, y1 = [float(v) for v in box]
            x0, y0, x1, y1 = max(0.0, x0), max(0.0, y0), min(float(w), x1), min(float(h), y1)
            if x1 - x0 < 4 or y1 - y0 < 4:
                continue
            dets.append({"score": float(score), "px": [x0, y0, x1, y1]})
        dets.sort(key=lambda d: -d["score"])
        return dets

    def mask(self, rgb: np.ndarray, px: list[float]) -> np.ndarray | None:
        from PIL import Image

        inputs = self.sam_p(Image.fromarray(rgb), input_boxes=[[px]], return_tensors="pt")
        with self.torch.no_grad():
            out = self.sam(**inputs, multimask_output=True)
        masks = self.sam_p.image_processor.post_process_masks(out.pred_masks, inputs["original_sizes"], inputs["reshaped_input_sizes"])[0]
        scores = out.iou_scores[0, 0].numpy()
        i = int(np.argmax(scores))
        if scores[i] < 0.6:
            return None
        return masks[0, i].numpy().astype(np.uint8)


def to_frac(px: list[float], w: int, h: int) -> dict:
    x0, y0, x1, y1 = px
    return {"x": round(x0 / w, 4), "y": round(y0 / h, 4), "w": round((x1 - x0) / w, 4), "h": round((y1 - y0) / h, 4)}


def iou_px(a, b) -> float:
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    return inter / max(1e-9, (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)


def cut_part(rgba: np.ndarray, m: np.ndarray, body_alpha: np.ndarray) -> tuple[np.ndarray, list[float]] | None:
    """Gir (maske for delen, dreiepunkt i brøk). Delen må være 2–45 % av figuren og henge sammen med kroppen."""
    h, w = body_alpha.shape
    fig = (rgba[:, :, 3] > 100).astype(np.uint8)
    part = (m > 0).astype(np.uint8) & fig
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    part = cv2.morphologyEx(part, cv2.MORPH_OPEN, k)
    # SAM tar fargeflaten, men ikke den mørke tegnestreken rundt; uten disse 2 px ble et «spøkelsesomriss» stående i
    # basen når delen beveget seg. Det lille ekstra av kroppen som følger med, males inn i basen.
    part = cv2.dilate(part, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))) & fig
    area, figarea = int(part.sum()), int(fig.sum())
    if figarea == 0 or area < figarea * 0.02 or area > figarea * 0.45:
        return None
    body = fig & (1 - part)
    contact = cv2.dilate(part, np.ones((5, 5), np.uint8)) & body
    if contact.sum() >= 4:
        ys, xs = np.where(contact > 0)
    else:
        # ingen kontakt (frittstående del): punktet på delen nærmest kroppens tyngdepunkt
        by, bx = np.where(body > 0)
        if not len(bx):
            return None
        cy, cx = by.mean(), bx.mean()
        ys, xs = np.where(part > 0)
        d = (ys - cy) ** 2 + (xs - cx) ** 2
        j = int(np.argmin(d))
        ys, xs = np.array([ys[j]]), np.array([xs[j]])
    pivot = [round(float(xs.mean()) / w, 4), round(float(ys.mean()) / h, 4)]
    return part, pivot


def make_pbase(rgba: np.ndarray, parts_mask: np.ndarray) -> np.ndarray:
    """Basen uten delene: hullet males inn der det ligger inne i kroppen, resten blir gjennomsiktig."""
    fig = (rgba[:, :, 3] > 100).astype(np.uint8)
    body = fig & (1 - parts_mask)
    ks = max(5, int(SIZE * 0.08) | 1)
    body_closed = cv2.morphologyEx(body, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ks, ks)))
    fill = parts_mask & body_closed
    bgr = cv2.cvtColor(rgba[:, :, :3], cv2.COLOR_RGB2BGR)
    painted = cv2.cvtColor(cv2.inpaint(bgr, cv2.dilate(fill, np.ones((3, 3), np.uint8)), 5, cv2.INPAINT_TELEA), cv2.COLOR_BGR2RGB)
    out = rgba.copy()
    sel = fill > 0
    out[sel, :3] = painted[sel]
    out[:, :, 3] = np.where((parts_mask > 0) & (fill == 0), 0, rgba[:, :, 3])
    return out


def layer_of(rgba: np.ndarray, part: np.ndarray) -> np.ndarray:
    f = cv2.GaussianBlur(part.astype(np.float32), (3, 3), 0.8)
    return np.dstack([rgba[:, :, :3], (np.clip(f, 0, 1) * rgba[:, :, 3]).astype(np.uint8)])


def sheet(rgba: np.ndarray, pbase: np.ndarray | None, layers: list[tuple[str, np.ndarray, list[float]]], label: str) -> np.ndarray:
    S, pad = 160, 8
    tiles = [("original", rgba)] + ([("pbase", pbase)] if pbase is not None else []) + [(k, l) for k, l, _ in layers]
    W = max(len(tiles), 2) * (S + pad) + pad
    canvas = np.full((S + pad * 2 + 18, W, 3), (14, 20, 28), np.uint8)
    for i, (name, im) in enumerate(tiles):
        x = pad + i * (S + pad)
        t = cv2.resize(im, (S, S), interpolation=cv2.INTER_AREA)
        chk = np.full((S, S, 3), (22, 30, 40), np.uint8)
        chk[(np.add.outer(np.arange(S) // 10, np.arange(S) // 10) % 2) == 1] = (30, 40, 52)
        a = t[:, :, 3:4].astype(np.float32) / 255.0
        canvas[pad : pad + S, x : x + S] = (t[:, :, :3].astype(np.float32) * a + chk * (1 - a)).astype(np.uint8)
        cv2.putText(canvas, name, (x, pad + S + 13), cv2.FONT_HERSHEY_SIMPLEX, 0.38, (143, 171, 194), 1, cv2.LINE_AA)
    # dreiepunktene som gule prikker på originalen
    for _, _, pv in layers:
        cv2.circle(canvas, (pad + int(pv[0] * S), pad + int(pv[1] * S)), 4, (255, 210, 138), -1, cv2.LINE_AA)
    cv2.putText(canvas, label, (W - 8 - int(len(label) * 7.2), pad + S + 13), cv2.FONT_HERSHEY_SIMPLEX, 0.38, (255, 210, 138), 1, cv2.LINE_AA)
    return cv2.cvtColor(canvas, cv2.COLOR_RGB2BGR)


def split_symmetric(rgba: np.ndarray) -> dict | None:
    """Sommerfugler og vingepar: er figuren speilsymmetrisk, deles den i venstre og høyre halvdel rundt en smal
    kroppsstripe på midtlinjen. Hver halvdel er en vinge med dreiepunkt på midtlinjen; basen er bare kroppen.
    Mer robust enn å lete etter enkeltvinger (sommerfugler har fire)."""
    h, w = rgba.shape[:2]
    fig = (rgba[:, :, 3] > 100).astype(np.uint8)
    ys, xs = np.where(fig > 0)
    if not len(xs):
        return None
    x0, x1 = xs.min(), xs.max()
    cx = (x0 + x1) / 2
    # speil om cx og mål overlapp
    shift = int(round(2 * cx - (w - 1)))
    flipped = np.roll(fig[:, ::-1], shift, axis=1)
    inter, union = int((fig & flipped).sum()), int((fig | flipped).sum())
    if union == 0 or inter / union < 0.62:
        return None
    half = max(3, int((x1 - x0) * 0.04))
    cols = np.arange(w)[None, :].repeat(h, 0)
    left = fig & (cols < cx - half).astype(np.uint8)
    right = fig & (cols > cx + half).astype(np.uint8)
    body = fig & (1 - left) & (1 - right)
    if left.sum() < fig.sum() * 0.2 or right.sum() < fig.sum() * 0.2:
        return None
    cy = float(ys.mean())
    pbase = rgba.copy()
    pbase[:, :, 3] = np.where(body > 0, rgba[:, :, 3], 0)
    return {
        "pbase_img": pbase,
        "cut_imgs": [("part-wing-0", layer_of(rgba, left), [round(cx / w, 4), round(cy / h, 4)]), ("part-wing-1", layer_of(rgba, right), [round(cx / w, 4), round(cy / h, 4)])],
        "layers": [
            {"kind": "wing", "file": "part-wing-0", "pivot": [round(cx / w, 4), round(cy / h, 4)], "box": None, "side": "L", "cut": "carved", "sym": round(inter / union, 3)},
            {"kind": "wing", "file": "part-wing-1", "pivot": [round(cx / w, 4), round(cy / h, 4)], "box": None, "side": "R", "cut": "carved", "sym": round(inter / union, 3)},
        ],
    }


def wings_to_body(rgba: np.ndarray, cuts: list, parts_mask: np.ndarray):
    """Vinger på skrå: det som er igjen etter utskjæringen er kroppen PLUSS tykke tegnestreker mellom vingene. Kjernen
    (det som overlever en åpning på 7 px) er kroppen; de tynne restene gis til nærmeste vinge, så ingen omrisslinje blir
    stående igjen når vingene slår. Dreiepunktet er vingens punkt nærmest kroppen (ikke midt på vingen)."""
    h, w = parts_mask.shape
    fig = (rgba[:, :, 3] > 100).astype(np.uint8)
    rest = fig & (1 - parts_mask)
    core = cv2.morphologyEx(rest, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(core, 8)
    keep = np.zeros_like(core)
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] >= fig.sum() * 0.01:
            keep[lab == i] = 1
    thin = rest & (1 - keep)
    if thin.sum() and len(cuts):
        dists = np.stack([cv2.distanceTransform((1 - c[1]).astype(np.uint8), cv2.DIST_L2, 3) for c in cuts])
        owner = np.argmin(dists, axis=0)
        new = []
        for i, (kind, part, pv, d) in enumerate(cuts):
            new.append((kind, (part | (thin & (owner == i).astype(np.uint8))).astype(np.uint8), pv, d))
        cuts = new
    ys, xs = np.where(keep > 0) if keep.sum() else np.where(fig > 0)
    cy, cx = float(ys.mean()), float(xs.mean())
    out = []
    pm = np.zeros_like(parts_mask)
    for kind, part, _, d in cuts:
        py, px = np.where(part > 0)
        j = int(np.argmin((py - cy) ** 2 + (px - cx) ** 2))
        out.append((kind, part, [round(float(px[j]) / w, 4), round(float(py[j]) / h, 4)], d))
        pm |= part
    return out, pm


def absorb_fringe(rgba: np.ndarray, cuts: list, parts_mask: np.ndarray):
    """De myke kantpikslene (alfa 1–100) rundt en utskåret del regnes ikke som figur, så de ble stående som en svak
    skygge av omrisset i basen. Alt slikt innen 3 px fra en del gis til nærmeste del (laget får den myke kanten sin)."""
    a = rgba[:, :, 3]
    fringe = ((a > 0) & (a <= 100)).astype(np.uint8)
    near = cv2.dilate(parts_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
    f = fringe & near & (1 - parts_mask)
    if not f.sum():
        return cuts, parts_mask
    dists = np.stack([cv2.distanceTransform((1 - c[1]).astype(np.uint8), cv2.DIST_L2, 3) for c in cuts])
    owner = np.argmin(dists, axis=0)
    out, pm = [], parts_mask.copy()
    for i, (kind, part, pv, d) in enumerate(cuts):
        p2 = (part | (f & (owner == i).astype(np.uint8))).astype(np.uint8)
        out.append((kind, p2, pv, d))
        pm |= p2
    return out, pm


def islands(rgba: np.ndarray, kind: str, min_frac: float, letters: bool = False) -> dict:
    """Løse piksel-øyer (gnister, bokstaver) som egne lag uten innmaling. Bokstaver som henger sammen deles på
    kolonnegap (kolonner uten en eneste synlig piksel). Dreiepunkt: øyas midte (gnist) eller bunnlinjen (bokstav)."""
    h, w = rgba.shape[:2]
    fig = (rgba[:, :, 3] > 100).astype(np.uint8)
    total = h * w
    n, lab, stats, cent = cv2.connectedComponentsWithStats(fig, 8)
    comps = [(i, int(stats[i, cv2.CC_STAT_AREA])) for i in range(1, n) if stats[i, cv2.CC_STAT_AREA] >= total * min_frac]
    masks: list[np.ndarray] = []
    if len(comps) >= 2:
        comps.sort(key=lambda c: -c[1])
        for i, _ in comps[:MAX_LAYERS]:
            masks.append((lab == i).astype(np.uint8))
    elif letters:
        cols = fig.sum(axis=0) > 0
        xs = np.where(cols)[0]
        if len(xs):
            segs, start = [], xs[0]
            for x0, x1 in zip(xs[:-1], xs[1:]):
                if x1 - x0 > 1:
                    segs.append((start, x0 + 1))
                    start = x1
            segs.append((start, xs[-1] + 1))
            segs = [sg for sg in segs if fig[:, sg[0]:sg[1]].sum() >= total * min_frac]
            if len(segs) >= 2:
                segs.sort(key=lambda sg: -int(fig[:, sg[0]:sg[1]].sum()))
                for x0, x1 in segs[:MAX_LAYERS]:
                    m = np.zeros_like(fig)
                    m[:, x0:x1] = fig[:, x0:x1]
                    masks.append(m)
    if len(masks) < 2:
        return {"layers": [], "reason": "fant ikke flere øyer"}
    # myke kantpiksler (alfa 1–100) til nærmeste øy
    a = rgba[:, :, 3]
    fringe = ((a > 0) & (a <= 100)).astype(np.uint8)
    if fringe.sum():
        dists = np.stack([cv2.distanceTransform((1 - m).astype(np.uint8), cv2.DIST_L2, 3) for m in masks])
        owner = np.argmin(dists, axis=0)
        near = np.min(dists, axis=0) <= 3
        masks = [(m | (fringe & near & (owner == i)).astype(np.uint8)).astype(np.uint8) for i, m in enumerate(masks)]
    order = sorted(range(len(masks)), key=lambda i: float(np.where(masks[i] > 0)[1].mean())) if letters else range(len(masks))
    union = np.zeros_like(fig)
    for m in masks:
        union |= m
    pbase = rgba.copy()
    pbase[:, :, 3] = np.where(union > 0, 0, rgba[:, :, 3])
    cut_imgs, layers = [], []
    for n_, i in enumerate(order):
        m = masks[i]
        ys, xs = np.where(m > 0)
        pv = [round(float(xs.mean()) / w, 4), round(float(ys.max() if letters else ys.mean()) / h, 4)]
        name = f"part-{kind}-{n_}"
        cut_imgs.append((name, np.dstack([rgba[:, :, :3], (m * rgba[:, :, 3]).astype(np.uint8)]), pv))
        layers.append({"kind": kind, "file": name, "pivot": pv, "box": {"x": round(xs.min() / w, 4), "y": round(ys.min() / h, 4), "w": round((xs.max() - xs.min() + 1) / w, 4), "h": round((ys.max() - ys.min() + 1) / h, 4)}, "cut": "island"})
    return {"layers": layers, "pbase_img": pbase, "cut_imgs": cut_imgs}


def strips(rgba: np.ndarray, n: int = 4, overlap: int = 2) -> dict:
    """Flagg (runde 29): fire loddrette striper med 2 px overlapp, ingen deteksjon. Bølgen går fra stangen (venstre)
    utover, så hver stripe har dreiepunkt i sin venstre kant. Basen er tom (stripene dekker hele flagget)."""
    h, w = rgba.shape[:2]
    fig = (rgba[:, :, 3] > 0).astype(np.uint8)
    xs = np.where(fig.sum(axis=0) > 0)[0]
    ys = np.where(fig.sum(axis=1) > 0)[0]
    if not len(xs):
        return {"layers": [], "reason": "tomt bilde"}
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    cy = (ys.min() + ys.max()) / 2 / h
    edges = np.linspace(x0, x1, n + 1).round().astype(int)
    cut_imgs, layers = [], []
    for i in range(n):
        a0 = max(0, edges[i] - (overlap if i else 0))
        a1 = min(w, edges[i + 1] + (overlap if i < n - 1 else 0))
        m = np.zeros((h, w), np.uint8)
        m[:, a0:a1] = 1
        name = f"part-strip-{i}"
        cut_imgs.append((name, np.dstack([rgba[:, :, :3], (m * rgba[:, :, 3]).astype(np.uint8)]), [round(edges[i] / w, 4), round(cy, 4)]))
        layers.append({"kind": "strip", "file": name, "pivot": [round(edges[i] / w, 4), round(cy, 4)], "box": {"x": round(a0 / w, 4), "y": 0, "w": round((a1 - a0) / w, 4), "h": 1}, "cut": "island"})
    pbase = rgba.copy()
    pbase[:, :, 3] = 0
    return {"layers": layers, "pbase_img": pbase, "cut_imgs": cut_imgs}


def finish_cuts(rgba: np.ndarray, cuts: list) -> list:
    """Runde 29: «cut» og «side» per lag, 8 %-regelen og maks fire lag. island = delen henger ikke sammen med resten
    (ingen innmaling, fritt utslag); carved = skåret ut av kroppen (maks ±12°/4 px i frontend). side = L/R for
    parvise deler (vinger, ører), etter delens tyngdepunkt mot figurens midtlinje."""
    h, w = rgba.shape[:2]
    total = h * w
    fig = (rgba[:, :, 3] > 100).astype(np.uint8)
    union = np.zeros_like(fig)
    for c in cuts:
        union |= c[1]
    body = fig & (1 - union)
    keep = []
    for kind, part, pv, d in cuts:
        area = int(part.sum())
        contact = int((cv2.dilate(part, np.ones((5, 5), np.uint8)) & body).sum())
        cut = "island" if contact < 6 else "carved"
        if cut == "carved" and area < total * PART_MIN:
            continue  # for liten til å bevege uten at kanten synes: blir i basen
        keep.append((kind, part, pv, d, cut, area))
    keep.sort(key=lambda c: -c[5])
    keep = keep[:MAX_LAYERS]
    ys, xs = np.where(fig > 0)
    cx = float(xs.mean()) if len(xs) else w / 2
    paired = {}
    for c in keep:
        paired[c[0]] = paired.get(c[0], 0) + 1
    out = []
    for kind, part, pv, d, cut, area in keep:
        side = None
        if paired[kind] >= 2 and kind in ("wing", "ear"):
            px_ = np.where(part > 0)[1]
            side = "L" if float(px_.mean()) < cx else "R"
        out.append((kind, part, pv, d, cut, side))
    return out


def process(models: "Models | None", rgba: np.ndarray, cls: str) -> dict:
    h, w = rgba.shape[:2]
    a = rgba[:, :, 3:4].astype(np.float32) / 255.0
    rgb = (rgba[:, :, :3].astype(np.float32) * a + 128 * (1 - a)).astype(np.uint8)
    fig = (rgba[:, :, 3] > 100).astype(np.uint8)
    ys, xs = np.where(fig > 0)
    if not len(xs):
        return {"layers": [], "reason": "tomt bilde"}
    mode0 = PLAN[cls][0][2]
    if mode0 == "islands":
        return islands(rgba, "sparkle", ISLAND_MIN)
    if mode0 == "letters":
        return islands(rgba, "letter", ISLAND_MIN, letters=True)
    if mode0 == "strips":
        return strips(rgba)
    if cls in ("vinger", "sommerfugl"):
        sym = split_symmetric(rgba)
        if sym:
            return sym
    if models is None:
        raise RuntimeError("modellene mangler")
    layers_out, cuts = [], []
    parts_mask = np.zeros((h, w), np.uint8)
    for kind, phrases, mode in PLAN[cls]:
        dets = models.find(rgb, phrases)
        if mode == "pivot":
            if dets:
                x0, y0, x1, y1 = dets[0]["px"]
                # håndtak/stilk/håndledd: punktet nærmest figurens nedre kant i boksen
                pv = [round((x0 + x1) / 2 / w, 4), round(min(y1, ys.max()) / h, 4)] if kind in ("stem", "wrist") else [round((x0 + x1) / 2 / w, 4), round((y0 + y1) / 2 / h, 4)]
                layers_out.append({"kind": "whole", "file": None, "pivot": pv, "box": to_frac(dets[0]["px"], w, h), "anchor": kind, "score": round(dets[0]["score"], 3)})
            else:
                # reserve: midt på figurens nedre kant (en blomst svaier fra bunnen, et sverd fra midten)
                pv = [round(float(xs.mean()) / w, 4), round(float(ys.max()) / h, 4)] if cls != "våpen" else [round(float(xs.mean()) / w, 4), round(float(ys.mean()) / h, 4)]
                layers_out.append({"kind": "whole", "file": None, "pivot": pv, "box": None, "anchor": "reserve"})
            break
        used = []
        for d in dets[:6]:
            if any(iou_px(d["px"], u) > 0.3 for u in used):
                continue
            m = models.mask(rgb, d["px"])
            if m is None:
                continue
            got = cut_part(rgba, m & (1 - parts_mask), fig & (1 - parts_mask))
            if not got:
                continue
            part, pv = got
            parts_mask |= part
            used.append(d["px"])
            cuts.append((kind, part, pv, d))
            if kind != "wing" and len(used) >= (2 if kind == "ear" else 1):
                break
            # sommerfugler på skrå har fire vinger; skjæres alle ut, blir bare kroppen igjen og dreiepunktene havner der
            if kind == "wing" and len(used) >= (4 if cls in ("vinger", "sommerfugl") else 2):
                break
        if cuts and cls == "dyr":
            break  # én type del per dyr holder (hale før ører før vinger)
    if not cuts and not layers_out:
        return {"layers": [], "reason": "fant ingen del"}
    if cuts and cls in ("vinger", "sommerfugl"):
        cuts, parts_mask = wings_to_body(rgba, cuts, parts_mask)
    if cuts:
        cuts, parts_mask = absorb_fringe(rgba, cuts, parts_mask)
        fin = finish_cuts(rgba, cuts)
        parts_mask = np.zeros_like(parts_mask)
        for c in fin:
            parts_mask |= c[1]
    else:
        fin = []
    res = {"layers": layers_out}
    if not fin and not layers_out:
        return {"layers": [], "reason": "delene var under 8 % av bildet"}
    if fin:
        res["pbase_img"] = make_pbase(rgba, parts_mask)
        res["cut_imgs"] = []
        for n, (kind, part, pv, d, cut, side) in enumerate(fin):
            res["cut_imgs"].append((f"part-{kind}-{n}", layer_of(rgba, part), pv))
            L = {"kind": kind, "file": f"part-{kind}-{n}", "pivot": pv, "box": to_frac(d["px"], w, h), "score": round(d["score"], 3), "cut": cut}
            if side:
                L["side"] = side
            res["layers"].append(L)
    return res


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", default=None)
    ap.add_argument("--idx", default=None)
    a = ap.parse_args()
    life = load(LIFE, {"items": {}})["items"]
    hd = load(HD, {"files": {}}).get("files", {})
    classes = load(CLASSES, {"items": {}}).get("items", {})
    for k, e in life.items():
        ov = (e.get("override") or {}).get("cls")
        if ov:
            OVERRIDE[k] = ov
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
        cls = class_of(classes.get(k), k)
        if cls not in PLAN or not slug:
            continue
        if a.only and slug != a.only:
            continue
        if wanted is not None and k not in wanted:
            continue
        if not a.all and wanted is None and not a.only and k in out["items"] and out["items"][k].get("cls") == cls:
            continue
        todo.append((k, slug, cls))
    # Opprydding: gjenstander som ikke lenger hører til en klasse med deler, mister delene sine (og filene)
    def drop_part_files(slug: str) -> None:
        d = LAYERS / slug
        if d.exists():
            for f in list(d.glob("part-*.webp")) + [d / "pbase.webp"]:
                if f.exists():
                    f.unlink()
    for k in list(out["items"].keys()):
        if class_of(classes.get(k), k) not in PLAN:
            sl = slug_of(k)
            if sl:
                drop_part_files(sl)
            del out["items"][k]
    print(f"Emoticons med deler aa finne: {len(todo)}")
    if not todo:
        return 0
    models: "Models | None" = None
    model_free = {"islands", "letters", "strips"}
    LAYERS.mkdir(parents=True, exist_ok=True)
    SHEETS.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    stats: dict[str, int] = {}
    for n, (k, slug, cls) in enumerate(todo, 1):
        img = cv2.imread(str(ROOT / "public" / hd[k].lstrip("/")), cv2.IMREAD_UNCHANGED)
        if img is None:
            continue
        if img.ndim == 2:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
        if img.shape[2] == 3:
            img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
        if img.shape[0] != SIZE or img.shape[1] != SIZE:
            img = cv2.resize(img, (SIZE, SIZE), interpolation=cv2.INTER_AREA)
        rgba = cv2.cvtColor(img, cv2.COLOR_BGRA2RGBA)
        if models is None and PLAN[cls][0][2] not in model_free and cls not in ("vinger", "sommerfugl"):
            models = Models()
        if models is None and cls in ("vinger", "sommerfugl") and split_symmetric(rgba) is None:
            models = Models()
        drop_part_files(slug)  # gamle delfiler fra en tidligere kjøring skal ikke bli liggende
        r = process(models, rgba, cls)
        rec = {"cls": cls, "layers": r["layers"], "reason": r.get("reason")}
        d = LAYERS / slug
        if r.get("pbase_img") is not None:
            d.mkdir(parents=True, exist_ok=True)
            cv2.imwrite(str(d / "pbase.webp"), cv2.cvtColor(r["pbase_img"], cv2.COLOR_RGBA2BGRA), [cv2.IMWRITE_WEBP_QUALITY, 92])
            rec["pbase"] = f"/life/{slug}/pbase.webp"
            for name, im, _ in r["cut_imgs"]:
                cv2.imwrite(str(d / f"{name}.webp"), cv2.cvtColor(im, cv2.COLOR_RGBA2BGRA), [cv2.IMWRITE_WEBP_QUALITY, 92])
            for L in rec["layers"]:
                if L.get("file"):
                    L["file"] = f"/life/{slug}/{L['file']}.webp"
            cv2.imwrite(str(SHEETS / f"{slug}--parts.png"), sheet(rgba, r["pbase_img"], [(nm, im, pv) for nm, im, pv in r["cut_imgs"]], cls))
        elif rec["layers"]:
            cv2.imwrite(str(SHEETS / f"{slug}--parts.png"), sheet(rgba, None, [("pivot", rgba, rec["layers"][0]["pivot"])], f"{cls}: {rec['layers'][0].get('anchor')}"))
        out["items"][k] = rec
        key = cls + (":" + ",".join(sorted({L["kind"] for L in rec["layers"]})) if rec["layers"] else ":ingen")
        stats[key] = stats.get(key, 0) + 1
        if n % 10 == 0:
            write_json(OUT, out)
            print(f"  {n}/{len(todo)} ({(time.time() - t0) / n:.1f} s/bilde)")
    out["generated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(OUT, out)
    print("Ferdig:", json.dumps(stats, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
