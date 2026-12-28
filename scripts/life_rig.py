"""
Bildeliv, steg 5 (designrunde 28, «Skjær ut lagene»): emoticons skilles i lag av EKTE piksler.

    python scripts/life_rig.py             # alle emoticons med regioner som ikke er rigget ennå
    python scripts/life_rig.py --all       # alle på nytt
    python scripts/life_rig.py --limit 20  # test
    python scripts/life_rig.py --only 1004770-mnsarcanist

Inndata: regioner (øyne, munn) i brøk 0–1 fra data/life-boxes.json (scripts/life_detect.py, OWLv2) eller, som reserve,
data/life-faces.json (MediaPipe/Haar). Bildet er 4×-versjonen i public/emoticons/<slug>.webp (216 px).

Algoritmen er designerens håndrigg fra runde 28 (life/beeftacular-rip), automatisert:
  1. hud  = medianfargen i en ring rett utenfor hver region (bare ugjennomsiktige piksler).
  2. lag  = pikslene i regionen som IKKE er hud (fargeavstand > terskel), lukket morfologisk, små flekker fjernet,
            1 px fjær (55 % alfa i kanten). eyes.png = øyeregionene, mouth-2.png = munnen (åpen/original).
  3. base = originalen med hullene malt inn (OpenCV Telea-inpainting fra kantpikslene), 12 % skygge mot midten av
            hullet, en mørk spalte per øye (lukket lokk) og en strek over munnen (lukket munn), begge i mørk hudtone.
  4. mouth-1.png = munnlaget skalert 60 % i høyden om munnens midte (halvåpen). mouth-0.png = gjennomsiktig (lukket =
            streken i base).
  5. kontroll: øynene over munnen, begge inne i figuren, laget dekker 15–100 % av regionen (runde 31: en stram ramme
     rundt øynene SKAL gi høy dekning), og basen avviker fra originalen i regionen med snitt ΔE ≥ 6 (ellers avslører
     blunket ingenting). Ellers rig: false.
Ut: public/life/<slug>/{base,eyes,mouth-0,mouth-1,mouth-2}.webp, data/life-rig.json (rig, grunn, hud, regioner),
    tmp/life_sheets/<slug>.png (original | base | eyes | mouth-1 | mouth-2 | sammensatt) til rapporten.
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
BOXES = ROOT / "data" / "life-boxes.json"
FACES = ROOT / "data" / "life-faces.json"
HD = ROOT / "data" / "emoticons.json"
OUT = ROOT / "data" / "life-rig.json"
PARTS = ROOT / "data" / "life-parts.json"
LAYERS = ROOT / "public" / "life"
SHEETS = ROOT / "tmp" / "life_sheets"
SIZE = 216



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
    """«465510-:rose4u:» → «465510-rose4u» (samme som filnavnet i public/emoticons)."""
    parts = hashname.split(":")
    if len(parts) < 3:
        return None
    appid = hashname.split("-")[0]
    return f"{appid}-{parts[1]}"


def to_px(b: dict, w: int, h: int) -> tuple[int, int, int, int]:
    x0 = int(round(b["x"] * w))
    y0 = int(round(b["y"] * h))
    x1 = int(round((b["x"] + b["w"]) * w))
    y1 = int(round((b["y"] + b["h"]) * h))
    return max(0, x0), max(0, y0), min(w, x1), min(h, y1)


def skin_color(rgb: np.ndarray, alpha: np.ndarray, box: tuple[int, int, int, int]) -> np.ndarray | None:
    """Median av ugjennomsiktige piksler i en ring 3–9 px utenfor regionen."""
    x0, y0, x1, y1 = box
    h, w = alpha.shape
    ring = np.zeros((h, w), np.uint8)
    cv2.rectangle(ring, (max(0, x0 - 9), max(0, y0 - 9)), (min(w - 1, x1 + 9), min(h - 1, y1 + 9)), 1, -1)
    cv2.rectangle(ring, (max(0, x0 - 3), max(0, y0 - 3)), (min(w - 1, x1 + 3), min(h - 1, y1 + 3)), 0, -1)
    sel = (ring == 1) & (alpha > 200)
    if sel.sum() < 20:
        return None
    return np.median(rgb[sel], axis=0)


def region_mask(rgb: np.ndarray, alpha: np.ndarray, box: tuple[int, int, int, int], skin: np.ndarray) -> np.ndarray:
    """Ikke-hud-piksler i regionen: fargeavstand til huden over terskel, lukket, små flekker vekk."""
    x0, y0, x1, y1 = box
    h, w = alpha.shape
    m = np.zeros((h, w), np.uint8)
    if x1 <= x0 or y1 <= y0:
        return m
    sub = rgb[y0:y1, x0:x1].astype(np.float32)
    dist = np.sqrt(((sub - skin.astype(np.float32)) ** 2).sum(axis=2))
    # terskel: tilpasset hudens egen variasjon (flat hud → lav terskel)
    thr = 38.0
    sel = (dist > thr) & (alpha[y0:y1, x0:x1] > 100)
    m[y0:y1, x0:x1] = sel.astype(np.uint8)
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, k)
    # fyll hull (hvite øyne med mørk pupill: pupillen er alt med, men fyll uansett)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(m, 8)
    area_box = max(1, (x1 - x0) * (y1 - y0))
    keep = np.zeros_like(m)
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] >= area_box * 0.015:
            keep[lab == i] = 1
    return keep


def feather(mask: np.ndarray) -> np.ndarray:
    """1 px fjær: kantpiksler får ~55 % alfa."""
    f = cv2.GaussianBlur(mask.astype(np.float32), (3, 3), 0.8)
    return np.clip(f, 0, 1)


def darken(c: np.ndarray, f: float) -> tuple[int, int, int]:
    return tuple(int(v) for v in np.clip(c * f, 0, 255))


def make_layers(rgba: np.ndarray, eyes: list[dict], mouth: dict | None, curve: float | None):
    h, w = rgba.shape[:2]
    rgb = rgba[:, :, :3].copy()
    alpha = rgba[:, :, 3].copy()
    eye_boxes = [to_px(b, w, h) for b in eyes]
    mouth_box = to_px(mouth, w, h) if mouth else None
    # hud per region
    skins = [skin_color(rgb, alpha, b) for b in eye_boxes]
    skin_m = skin_color(rgb, alpha, mouth_box) if mouth_box else None
    cands = [s for s in skins + [skin_m] if s is not None]
    if not cands:
        return None, "ingen hud rundt regionene"
    skin_all = np.median(np.stack(cands), axis=0)
    skins = [s if s is not None else skin_all for s in skins]
    if mouth_box and skin_m is None:
        skin_m = skin_all
    # masker
    m_eyes = np.zeros((h, w), np.uint8)
    for b, s in zip(eye_boxes, skins):
        m_eyes |= region_mask(rgb, alpha, b, s)
    m_mouth = region_mask(rgb, alpha, mouth_box, skin_m) if mouth_box else np.zeros((h, w), np.uint8)
    # kontroll av dekning
    def cov(m, b):
        x0, y0, x1, y1 = b
        a = max(1, (x1 - x0) * (y1 - y0))
        return float(m[y0:y1, x0:x1].sum()) / a

    for b in eye_boxes:
        c = cov(m_eyes, b)
        if c < 0.15:
            return None, f"øyelaget dekker bare {c:.0%} av regionen"
    if mouth_box:
        c = cov(m_mouth, mouth_box)
        if c < 0.15:
            return None, f"munnlaget dekker bare {c:.0%} av regionen"
    # mouthCurve fra munnlaget når detektoren ikke ga noen: kolonnevis tyngdepunkt, parabel; i bildekoordinater (y ned)
    # er et smil ∩-formet i tyngdepunktene (midten lavest) → a < 0 → curve = −a > 0
    if curve is None and mouth_box:
        x0, y0, x1, y1 = mouth_box
        cols = []
        for x in range(x0, x1):
            ys = np.where(m_mouth[y0:y1, x] > 0)[0]
            if len(ys):
                cols.append((x, ys.mean() + y0))
        if len(cols) >= 8:
            xs = np.array([c[0] for c in cols], np.float64)
            ys = np.array([c[1] for c in cols], np.float64)
            bw = max(1.0, xs.max() - xs.min())
            bh = max(1.0, (y1 - y0))
            a_, _, _ = np.polyfit((xs - xs.mean()) / bw, (ys - ys.mean()) / bh, 2)
            curve = round(float(-a_), 3)
    # lag med fjær
    fe = feather(m_eyes)
    fm = feather(m_mouth)
    eyes_png = np.dstack([rgb, (fe * alpha).astype(np.uint8)])
    mouth2_png = np.dstack([rgb, (fm * alpha).astype(np.uint8)])
    # base: inpaint hullene (utvidet 1 px), i BGR for OpenCV
    hole = cv2.dilate(((m_eyes | m_mouth) > 0).astype(np.uint8), np.ones((3, 3), np.uint8))
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    base_bgr = cv2.inpaint(bgr, hole, 5, cv2.INPAINT_TELEA)
    base = cv2.cvtColor(base_bgr, cv2.COLOR_BGR2RGB).astype(np.float32)
    # 12 % skygge mot midten av hvert hull
    dist = cv2.distanceTransform((hole > 0).astype(np.uint8), cv2.DIST_L2, 3)
    if dist.max() > 0:
        shade = 1.0 - 0.12 * np.clip(dist / dist.max(), 0, 1)
        base *= shade[:, :, None]
    base = np.clip(base, 0, 255).astype(np.uint8)
    # lukkede lokk: en mørk spalte per øye, litt under midten, svakt buet nedover
    for b, s in zip(eye_boxes, skins):
        x0, y0, x1, y1 = b
        bw, bh = x1 - x0, y1 - y0
        if bw < 4 or bh < 4:
            continue
        cx, cy = (x0 + x1) // 2, y0 + int(bh * 0.55)
        t = max(1, int(round(bh * 0.07)))
        cv2.ellipse(base, (cx, cy - int(bh * 0.25)), (int(bw * 0.38), int(bh * 0.3)), 0, 20, 160, darken(s, 0.5), t, cv2.LINE_AA)
    # lukket munn: strek over munnens midte, buet etter mouthCurve
    if mouth_box:
        x0, y0, x1, y1 = mouth_box
        bw, bh = x1 - x0, y1 - y0
        if bw >= 4 and bh >= 3:
            cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
            t = max(1, int(round(bh * 0.08)))
            smile = 1 if (curve is None or curve >= 0) else -1
            ry = max(2, int(bh * 0.35))
            if smile > 0:
                cv2.ellipse(base, (cx, cy - ry // 2), (int(bw * 0.4), ry), 0, 20, 160, darken(skin_m, 0.45), t, cv2.LINE_AA)
            else:
                cv2.ellipse(base, (cx, cy + ry // 2), (int(bw * 0.4), ry), 0, 200, 340, darken(skin_m, 0.45), t, cv2.LINE_AA)
    # Runde 31 (regel 5): basen må avvike synlig fra originalen der øynene og munnen er, ellers avslører blunk og snakk
    # ingenting (snitt ΔE76 i Lab, bare ugjennomsiktige piksler, minst 6)
    lab_o = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    lab_b = cv2.cvtColor(base, cv2.COLOR_RGB2LAB).astype(np.float32)
    # OpenCV skalerer L til 0–255 for 8-bit; tilbake til CIE-skala (L 0–100, a/b sentrert) før avstanden
    for lab in (lab_o, lab_b):
        lab[:, :, 0] *= 100.0 / 255.0
        lab[:, :, 1:] -= 128.0
    de = np.sqrt(((lab_o - lab_b) ** 2).sum(axis=2))

    def mean_de(boxes: list) -> float:
        vals = []
        for (bx0, by0, bx1, by1) in boxes:
            sel = alpha[by0:by1, bx0:bx1] > 100
            if sel.any():
                vals.append(de[by0:by1, bx0:bx1][sel])
        return float(np.concatenate(vals).mean()) if vals else 0.0

    de_eyes = mean_de(eye_boxes)
    if de_eyes < 6:
        return None, f"ingenting å avsløre i øynene (ΔE {de_eyes:.1f})"
    if mouth_box:
        de_mouth = mean_de([mouth_box])
        if de_mouth < 6:
            return None, f"ingenting å avsløre i munnen (ΔE {de_mouth:.1f})"
    base_png = np.dstack([base, alpha])
    # mouth-1: munnlaget skalert 60 % i høyden (90 % i bredden) om munnens midte
    mouth1_png = np.zeros_like(mouth2_png)
    if mouth_box:
        x0, y0, x1, y1 = mouth_box
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        M = np.array([[0.9, 0, cx * (1 - 0.9)], [0, 0.6, cy * (1 - 0.6)]], np.float32)
        mouth1_png = cv2.warpAffine(mouth2_png, M, (w, h), flags=cv2.INTER_LINEAR, borderValue=(0, 0, 0, 0))
    mouth0_png = np.zeros_like(mouth2_png)
    return {"base": base_png, "eyes": eyes_png, "mouth-0": mouth0_png, "mouth-1": mouth1_png, "mouth-2": mouth2_png, "skin": skin_all, "curve": curve, "eye_boxes": eye_boxes, "mouth_box": mouth_box, "cov_eyes": [cov(m_eyes, b) for b in eye_boxes], "cov_mouth": cov(m_mouth, mouth_box) if mouth_box else None}, None


def composite(base: np.ndarray, *layers: np.ndarray) -> np.ndarray:
    out = base.astype(np.float32)
    for l in layers:
        a = l[:, :, 3:4].astype(np.float32) / 255.0
        out[:, :, :3] = l[:, :, :3] * a + out[:, :, :3] * (1 - a)
        out[:, :, 3:4] = np.maximum(out[:, :, 3:4], l[:, :, 3:4])
    return np.clip(out, 0, 255).astype(np.uint8)


def sheet(orig: np.ndarray, L: dict, label: str) -> np.ndarray:
    tiles = [("original", orig), ("base", L["base"]), ("eyes", L["eyes"]), ("mouth-1", L["mouth-1"]), ("mouth-2", L["mouth-2"]), ("blunk", composite(L["base"], L["mouth-2"])), ("halv", composite(L["base"], L["eyes"], L["mouth-1"]))]
    S = 160
    pad = 8
    W = len(tiles) * (S + pad) + pad
    H = S + pad * 2 + 18
    canvas = np.full((H, W, 3), (14, 20, 28), np.uint8)
    # sjakkmønster for alfa
    for i, (name, im) in enumerate(tiles):
        x = pad + i * (S + pad)
        tile = cv2.resize(im, (S, S), interpolation=cv2.INTER_AREA)
        chk = np.full((S, S, 3), (22, 30, 40), np.uint8)
        chk[(np.add.outer(np.arange(S) // 10, np.arange(S) // 10) % 2) == 1] = (30, 40, 52)
        a = tile[:, :, 3:4].astype(np.float32) / 255.0
        rgb = tile[:, :, :3].astype(np.float32) * a + chk.astype(np.float32) * (1 - a)
        canvas[pad : pad + S, x : x + S] = rgb.astype(np.uint8)
        cv2.putText(canvas, name, (x, pad + S + 13), cv2.FONT_HERSHEY_SIMPLEX, 0.38, (143, 171, 194), 1, cv2.LINE_AA)
    cv2.putText(canvas, label, (W - 8 - int(len(label) * 7.2), pad + S + 13), cv2.FONT_HERSHEY_SIMPLEX, 0.38, (255, 210, 138), 1, cv2.LINE_AA)
    return cv2.cvtColor(canvas, cv2.COLOR_RGB2BGR)


def mirror_eye(eyes: list[dict], mouth: dict | None, face: dict | None, rgba: np.ndarray) -> list[dict]:
    """Detektoren finner ofte bare ett øye på tegnede fjes. Tegnede øyne er nesten alltid speilbilder av hverandre, så
    vi vender det funne øyet og leter etter det i samme høyde (mønstersøk, normalisert korrelasjon). Treffet må ligge
    helt ved siden av det første øyet, ha korrelasjon >= 0,55 og ha omtrent samme ikke-hud-dekning. Ellers står ett
    øye (et blunk med ett øye er bedre enn et falskt øye)."""
    if len(eyes) != 1:
        return eyes
    h, w = rgba.shape[:2]
    e = eyes[0]
    x0, y0, x1, y1 = to_px(e, w, h)
    ew, eh = x1 - x0, y1 - y0
    if ew < 6 or eh < 6:
        return eyes
    a = rgba[:, :, 3:4].astype(np.float32) / 255.0
    rgb = (rgba[:, :, :3].astype(np.float32) * a + 128 * (1 - a)).astype(np.uint8)
    tpl = cv2.flip(rgb[y0:y1, x0:x1], 1)
    by0, by1 = max(0, y0 - eh // 2), min(h, y1 + eh // 2)
    band = rgb[by0:by1]
    if band.shape[0] < eh or band.shape[1] < ew:
        return eyes
    res = cv2.matchTemplate(band, tpl, cv2.TM_CCOEFF_NORMED)
    # Det andre øyet sitter 1,1–2,4 øyebredder unna (senter til senter) i samme høyde; alt annet maskeres bort, så
    # hår og kinn ikke kan vinne. Innenfor vinduet holder korrelasjon >= 0,4 (anime-øyne har refleksene på samme side).
    allowed = np.zeros(res.shape[1], bool)
    cx = x0 + ew / 2
    for sgn in (-1, 1):
        c_lo, c_hi = cx + sgn * 1.1 * ew, cx + sgn * 2.4 * ew
        lo, hi = sorted((c_lo, c_hi))
        allowed[max(0, int(lo - ew / 2)) : max(0, min(res.shape[1], int(hi - ew / 2) + 1))] = True
    res[:, ~allowed] = -1
    _, best, _, loc = cv2.minMaxLoc(res)
    if best < 0.4:
        return eyes
    mx, my = loc[0], by0 + loc[1]
    m = {"x": round(mx / w, 4), "y": round(my / h, 4), "w": e["w"], "h": e["h"]}
    alpha = rgba[:, :, 3]
    be, bm = to_px(e, w, h), to_px(m, w, h)
    s_e, s_m = skin_color(rgba[:, :, :3], alpha, be), skin_color(rgba[:, :, :3], alpha, bm)
    if s_e is None or s_m is None:
        return eyes

    def cov(box, skin):
        bx0, by0_, bx1, by1_ = box
        mk = region_mask(rgba[:, :, :3], alpha, box, skin)
        return float(mk[by0_:by1_, bx0:bx1].sum()) / max(1, (bx1 - bx0) * (by1_ - by0_))

    ce, cm = cov(be, s_e), cov(bm, s_m)
    if ce <= 0 or cm < ce * 0.5 or cm > min(0.92, ce * 1.5):
        return eyes
    return sorted([e, m], key=lambda b: b["x"])


def visible_frac(img: np.ndarray) -> float:
    """Andel synlige piksler (alfa > 16), samme regel som looksEmpty i scripts/life.js. Uten alfakanal: alt synlig."""
    if img.ndim < 3 or img.shape[2] < 4:
        return 1.0
    return float((img[:, :, 3] > 16).mean())


def qa(eyes: list[dict], mouth: dict | None, alpha: np.ndarray) -> str | None:
    h, w = alpha.shape
    ys, xs = np.where(alpha > 100)
    if len(xs) < 50:
        return "for få dekkende piksler"
    bx0, bx1, by0, by1 = xs.min() / w, xs.max() / w, ys.min() / h, ys.max() / h
    bw, bh = bx1 - bx0, by1 - by0
    if not eyes:
        return "ingen øyne"
    for e in eyes:
        if e["x"] < bx0 - 0.05 or e["x"] + e["w"] > bx1 + 0.05 or e["y"] < by0 - 0.05 or e["y"] + e["h"] > by1 + 0.05:
            return "øyne utenfor figuren"
        if e["w"] < bw * 0.035 or e["h"] < bh * 0.025:  # små anime-øyne i en stor figur er fortsatt øyne
            return "øyeregion for liten"
        if e["w"] > bw * 0.95 or e["h"] > bh * 0.6:
            return "øyeregion for stor"
    ecy = sum(e["y"] + e["h"] / 2 for e in eyes) / len(eyes)
    if mouth:
        mcy = mouth["y"] + mouth["h"] / 2
        if mcy <= ecy:
            return "munnen over øynene"
        if mouth["w"] > bw * 0.95 or mouth["h"] > bh * 0.6:
            return "munnregion for stor"
        if mouth["w"] < bw * 0.08:
            return "munnregion for liten"
        for e in eyes:
            ox = min(e["x"] + e["w"], mouth["x"] + mouth["w"]) - max(e["x"], mouth["x"])
            oy = min(e["y"] + e["h"], mouth["y"] + mouth["h"]) - max(e["y"], mouth["y"])
            if ox > 0 and oy > 0 and ox * oy > 0.35 * e["w"] * e["h"]:
                return "munn og øye overlapper"
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--only", default=None)
    a = ap.parse_args()
    life = load(LIFE, {"items": {}})["items"]
    boxes = load(BOXES, {"items": {}}).get("items", {})
    faces = load(FACES, {"items": {}}).get("items", {})
    # Delriggen (life_parts.py) har kanskje skåret ut hale/ører/vinger: da bygges ansiktet på basen UTEN delene
    parts = load(PARTS, {"items": {}}).get("items", {})
    hd = load(HD, {"files": {}}).get("files", {})
    out = load(OUT, {"generated": None, "items": {}})
    out.setdefault("items", {})
    LAYERS.mkdir(parents=True, exist_ok=True)
    SHEETS.mkdir(parents=True, exist_ok=True)
    todo = []
    for k, e in life.items():
        if e.get("type") != "Emoticon":
            continue
        slug = slug_of(k)
        if not slug or not hd.get(k):
            continue
        if a.only and slug != a.only:
            continue
        src = boxes.get(k) or None
        if not src:
            f = faces.get(k)
            if f and f.get("regions") and f["regions"].get("eyes"):
                src = {"eyes": [f["regions"]["eyes"]], "mouth": f["regions"].get("mouth"), "mouthCurve": f.get("mouthCurve"), "source": f.get("method")}
        if not src:
            continue
        pbase = (parts.get(k) or {}).get("pbase")
        sig = json.dumps({**src, "pbase": pbase}, sort_keys=True)
        # Runde 33 (C): «tomt bilde» fra før ble målt på basen uten deler; de tas på nytt med den nye sjekken
        if not a.all and k in out["items"] and out["items"][k].get("sig") == sig and out["items"][k].get("reason") != "tomt bilde":
            continue
        todo.append((k, slug, src, sig))
    if a.limit:
        todo = todo[: a.limit]
    print(f"Emoticons med regioner å rigge: {len(todo)}")
    stats = {"rig": 0, "nei": 0}
    for n, (k, slug, src, sig) in enumerate(todo, 1):
        pbase = (parts.get(k) or {}).get("pbase")
        # Runde 33 (C): tomhetssjekken går på SAMME fil som klassifisereren (4×-fila), med samme regel som life.js
        # (tomt = under 0,5 % synlige piksler, alfa > 16). Basen uten deler kan være tom uten at bildet er det: et flagg
        # er bare striper, en stjernesky bare øyer. Da er det delene som lever, og ansiktsriggen hoppes over.
        whole = cv2.imread(str(ROOT / "public" / hd[k].lstrip("/")), cv2.IMREAD_UNCHANGED)
        if whole is None:
            out["items"][k] = {"sig": sig, "rig": False, "reason": "fant ikke 4x-bildet"}
            stats["nei"] += 1
            continue
        if visible_frac(whole) < 0.005:
            # egen ordlyd: «tomt bilde» alene betyr den gamle sjekken og tas på nytt (se todo-lista over)
            out["items"][k] = {"sig": sig, "rig": False, "reason": "tomt bilde (4×-fila)"}
            stats["nei"] += 1
            continue
        img = cv2.imread(str(ROOT / "public" / pbase.lstrip("/")), cv2.IMREAD_UNCHANGED) if pbase else whole
        if img is None:
            out["items"][k] = {"sig": sig, "rig": False, "reason": "fant ikke basen uten deler"}
            stats["nei"] += 1
            continue
        if pbase and visible_frac(img) < 0.005:
            out["items"][k] = {"sig": sig, "rig": False, "reason": "delene dekker hele figuren"}
            stats["nei"] += 1
            continue
        if img.ndim == 2:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
        if img.shape[2] == 3:
            img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
        if img.shape[0] != SIZE or img.shape[1] != SIZE:
            img = cv2.resize(img, (SIZE, SIZE), interpolation=cv2.INTER_AREA)
        rgba = cv2.cvtColor(img, cv2.COLOR_BGRA2RGBA)
        mouth = src.get("mouth")
        eyes = mirror_eye(src.get("eyes") or [], mouth, src.get("face"), rgba)
        reason = qa(eyes, mouth, rgba[:, :, 3])
        L = None
        if reason is None:
            L, reason = make_layers(rgba, eyes, mouth, src.get("mouthCurve"))
        rec = {"sig": sig, "source": src.get("source"), "eyes": eyes, "mirrored": len(eyes) > len(src.get("eyes") or []), "mouth": mouth, "mouthCurve": src.get("mouthCurve")}
        if L is None:
            rec.update({"rig": False, "reason": reason})
            stats["nei"] += 1
            # ark også for de som feilet, så man ser hvorfor
            dummy = {"base": rgba, "eyes": np.zeros_like(rgba), "mouth-1": np.zeros_like(rgba), "mouth-2": np.zeros_like(rgba)}
            cv2.imwrite(str(SHEETS / f"{slug}.png"), sheet(rgba, dummy, f"NEI: {reason}"))
        else:
            d = LAYERS / slug
            d.mkdir(parents=True, exist_ok=True)
            files = {}
            for name in ("base", "eyes", "mouth-0", "mouth-1", "mouth-2"):
                fp = d / f"{name}.webp"
                cv2.imwrite(str(fp), cv2.cvtColor(L[name], cv2.COLOR_RGBA2BGRA), [cv2.IMWRITE_WEBP_QUALITY, 92])
                files[name] = f"/life/{slug}/{name}.webp"
            rec["mouthCurve"] = L["curve"]
            rec.update({"rig": True, "files": files, "skin": "#%02x%02x%02x" % tuple(int(v) for v in L["skin"]), "cov": {"eyes": [round(c, 3) for c in L["cov_eyes"]], "mouth": round(L["cov_mouth"], 3) if L["cov_mouth"] is not None else None}})
            cv2.imwrite(str(SHEETS / f"{slug}.png"), sheet(rgba, L, f"{src.get('source')}"))
            stats["rig"] += 1
        out["items"][k] = rec
        if n % 25 == 0:
            write_json(OUT, out)
            print(f"  {n}/{len(todo)} {stats}")
    out["generated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(OUT, out)
    print(f"Ferdig: {stats}. Lag i public/life/, ark i tmp/life_sheets/, data/life-rig.json.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
