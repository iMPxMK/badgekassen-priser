"""
Bildeliv, steg 3: finn ansikt, øyne og munn (designrunde 26, BILDELIV-PIPELINE.md).

    python scripts/life_faces.py             # alle gjenstander i data/life.json som mangler ansiktsdata
    python scripts/life_faces.py --all       # mål alle på nytt
    python scripts/life_faces.py --limit 30  # test

Hva skjer:
  1) Leser data/life.json (fra `npm run life`) og tar hver gjenstand.
  2) Emoticons: bruker 4×-bildet (public/emoticons/<fil>.webp, 216 px) når det finnes, ellers Steams 54 px
     oppskalert ×4 med bikubisk interpolasjon. Bakgrunner: Steams 360 px-miniatyr (cachet i tmp/life_src/).
  3) MediaPipe Face Landmarker (tasks-API, modell tools/mediapipe/face_landmarker.task) finner 478 landemerker.
     Øyne/munn = rammer rundt landemerkegruppene, i brøk 0–1 av bildet. mouthCurve = fortegnet på andregradsleddet
     i en parabel tilpasset ytre leppekontur (x og y normalisert til munnens bredde/høyde, y oppover): positivt = smil.
  4) Finner Face Landmarker ingenting (tegnet stil): OpenCV Haar-cascade (frontalface → eye + smile i ansiktet),
     mouthCurve = 0 («Ansikt» hvis munn ble funnet). Finner heller ikke den noe: ingen regioner.
  5) Skriver data/life-faces.json (hashname → regions, mouthCurve, face, method). Kjør så `npm run life:recipes`.

Oppsett: python -m pip install mediapipe opencv-python-headless numpy, og modellene i tools/mediapipe/
(face_landmarker.task fra storage.googleapis.com/mediapipe-models, haarcascade_*.xml fra opencv/opencv på GitHub).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
LIFE = ROOT / "data" / "life.json"
OUT = ROOT / "data" / "life-faces.json"
HD = ROOT / "data" / "emoticons.json"
# LIFE_TOOLS: nattjobben peker hit når den kjører i en egen arbeidskopi (modellene ligger bare i hovedmappen)
TOOLS = Path(os.environ["LIFE_TOOLS"]) / "mediapipe" if os.environ.get("LIFE_TOOLS") else ROOT / "tools" / "mediapipe"
CACHE = ROOT / "tmp" / "life_src"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Badgekassen/1.0"
IMAGE_BASE = "https://community.fastly.steamstatic.com/economy/image/"
EMOTE_BASE = "https://community.steamstatic.com/economy/emoticonlarge/"

# Landemerker (MediaPipe Face Mesh-indekser)
LEFT_EYE = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246]
RIGHT_EYE = [362, 382, 381, 380, 374, 373, 390, 249, 263, 466, 388, 387, 386, 385, 384, 398]
LIPS_OUTER = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185]
LIPS_ALL = LIPS_OUTER + [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191]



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


def fetch(url: str) -> bytes | None:
    CACHE.mkdir(parents=True, exist_ok=True)
    name = urllib.parse.quote(url, safe="")[-120:]
    cp = CACHE / name
    if cp.exists():
        return cp.read_bytes()
    for i in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = r.read()
            cp.write_bytes(data)
            time.sleep(0.25)
            return data
        except Exception as e:  # noqa: BLE001
            if i == 2:
                print(f"  nedlasting feilet: {url}: {e}", file=sys.stderr)
                return None
            time.sleep(3 * (i + 1))
    return None


def emote_name(hashname: str) -> str | None:
    parts = hashname.split(":")
    return parts[1] if len(parts) >= 3 else None


def load_image(hashname: str, entry: dict, hd: dict) -> np.ndarray | None:
    """BGR-bilde (uint8). Emoticons: 216 px (4×), med gjennomsiktighet lagt på mørk flate."""
    if entry.get("type") == "Emoticon":
        f = hd.get(hashname)
        data = None
        if f:
            p = ROOT / "public" / f.lstrip("/")
            if p.exists():
                data = p.read_bytes()
        if data is None:
            n = emote_name(hashname)
            if not n:
                return None
            data = fetch(EMOTE_BASE + urllib.parse.quote(n))
        if not data:
            return None
        img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_UNCHANGED)
        if img is None:
            return None
        if img.ndim == 2:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGRA)
        if img.shape[2] == 3:
            img = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
        if img.shape[0] < 200:
            img = cv2.resize(img, (img.shape[1] * 4, img.shape[0] * 4), interpolation=cv2.INTER_CUBIC)
        a = img[:, :, 3:4].astype(np.float32) / 255.0
        bg = np.full_like(img[:, :, :3], 24)  # mørk flate bak (som nettsiden)
        rgb = (img[:, :, :3].astype(np.float32) * a + bg.astype(np.float32) * (1 - a)).astype(np.uint8)
        return rgb
    icon = entry.get("icon")
    if not icon:
        return None
    data = fetch(f"{IMAGE_BASE}{icon}/360fx360f")
    if not data:
        return None
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    return img


def box_of(pts: np.ndarray, w: int, h: int, pad: float = 0.12) -> dict:
    x0, y0 = pts.min(axis=0)
    x1, y1 = pts.max(axis=0)
    bw, bh = x1 - x0, y1 - y0
    x0 -= bw * pad
    x1 += bw * pad
    y0 -= bh * pad
    y1 += bh * pad
    x0, y0 = max(0.0, x0), max(0.0, y0)
    x1, y1 = min(float(w), x1), min(float(h), y1)
    # float(): numpy-tall kan ikke skrives som JSON
    return {"x": round(float(x0) / w, 3), "y": round(float(y0) / h, 3), "w": round(float(x1 - x0) / w, 3), "h": round(float(y1 - y0) / h, 3)}


def mouth_curve(pts: np.ndarray) -> float:
    """Parabel y = a·x² + b·x + c gjennom ytre leppekontur, x/y normalisert til munnens bredde/høyde, y OPPOVER.
    Positivt a = munnvikene høyere enn midten = smil."""
    x = pts[:, 0]
    y = -pts[:, 1]
    bw = max(1e-6, x.max() - x.min())
    bh = max(1e-6, (-y).max() - (-y).min())
    xn = (x - x.mean()) / bw
    yn = (y - y.mean()) / bh
    a, _b, _c = np.polyfit(xn, yn, 2)
    return round(float(a), 3)


class Landmarker:
    def __init__(self) -> None:
        from mediapipe.tasks.python import BaseOptions, vision

        self.vision = vision
        model = TOOLS / "face_landmarker.task"
        if not model.exists():
            raise SystemExit(f"Mangler modell: {model} (se docstring)")
        opts = vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(model)),
            running_mode=vision.RunningMode.IMAGE,
            num_faces=1,
            min_face_detection_confidence=0.3,
            min_face_presence_confidence=0.3,
        )
        self.lm = vision.FaceLandmarker.create_from_options(opts)

    def detect(self, bgr: np.ndarray):
        import mediapipe as mp

        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        img = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb))
        res = self.lm.detect(img)
        if not res.face_landmarks:
            return None
        h, w = bgr.shape[:2]
        pts = np.array([[p.x * w, p.y * h] for p in res.face_landmarks[0]], dtype=np.float32)
        return pts


def haar_detect(bgr: np.ndarray):
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    gray = cv2.equalizeHist(gray)
    h, w = gray.shape
    face_c = cv2.CascadeClassifier(str(TOOLS / "haarcascade_frontalface_default.xml"))
    eye_c = cv2.CascadeClassifier(str(TOOLS / "haarcascade_eye.xml"))
    smile_c = cv2.CascadeClassifier(str(TOOLS / "haarcascade_smile.xml"))
    faces = face_c.detectMultiScale(gray, 1.1, 3, minSize=(max(24, w // 6), max(24, h // 6)))
    if len(faces) == 0:
        return None
    fx, fy, fw, fh = max(faces, key=lambda f: f[2] * f[3])
    roi = gray[fy : fy + fh, fx : fx + fw]
    eyes = eye_c.detectMultiScale(roi, 1.1, 4, minSize=(max(8, fw // 8), max(8, fh // 8)))
    eyes = [e for e in eyes if e[1] + e[3] / 2 < fh * 0.6]
    smiles = smile_c.detectMultiScale(roi[fh // 2 :, :], 1.5, 12, minSize=(max(10, fw // 4), max(6, fh // 8)))
    out = {"face": round(fw * fh / (w * h), 3), "regions": {"eyes": None, "mouth": None, "ears": None}, "mouthCurve": 0.0 if len(smiles) else None, "method": "haar"}
    if len(eyes):
        pts = np.array([[fx + e[0], fy + e[1]] for e in eyes] + [[fx + e[0] + e[2], fy + e[1] + e[3]] for e in eyes], dtype=np.float32)
        out["regions"]["eyes"] = box_of(pts, w, h, 0.05)
    if len(smiles):
        s = max(smiles, key=lambda s: s[2] * s[3])
        pts = np.array([[fx + s[0], fy + fh // 2 + s[1]], [fx + s[0] + s[2], fy + fh // 2 + s[1] + s[3]]], dtype=np.float32)
        out["regions"]["mouth"] = box_of(pts, w, h, 0.05)
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    a = ap.parse_args()
    life = load(LIFE, {"items": {}})
    hd = load(HD, {"files": {}}).get("files", {})
    out = load(OUT, {"generated": None, "items": {}})
    out.setdefault("items", {})
    todo = [k for k, v in life["items"].items() if a.all or k not in out["items"] or out["items"][k].get("source") != v.get("measured")]
    if a.limit:
        todo = todo[: a.limit]
    print(f"Gjenstander i life.json: {len(life['items'])}. Å analysere: {len(todo)}.")
    if not todo:
        return 0
    lm = Landmarker()
    n = 0
    stats = {"mesh": 0, "haar": 0, "none": 0, "noimg": 0}
    for k in todo:
        e = life["items"][k]
        img = load_image(k, e, hd)
        if img is None:
            stats["noimg"] += 1
            out["items"][k] = {"source": e.get("measured"), "face": 0, "regions": None, "mouthCurve": None, "method": "noimg"}
            continue
        h, w = img.shape[:2]
        pts = lm.detect(img)
        if pts is not None:
            face_box = box_of(pts, w, h, 0.0)
            res = {
                "source": e.get("measured"),
                "face": round(face_box["w"] * face_box["h"], 3),
                "regions": {"eyes": box_of(pts[LEFT_EYE + RIGHT_EYE], w, h, 0.15), "mouth": box_of(pts[LIPS_ALL], w, h, 0.15), "ears": None},
                "mouthCurve": mouth_curve(pts[LIPS_OUTER]),
                "method": "mesh",
            }
            stats["mesh"] += 1
        else:
            hr = haar_detect(img)
            if hr:
                res = {"source": e.get("measured"), **hr}
                stats["haar"] += 1
            else:
                res = {"source": e.get("measured"), "face": 0, "regions": None, "mouthCurve": None, "method": "none"}
                stats["none"] += 1
        out["items"][k] = res
        n += 1
        if n % 50 == 0:
            write_json(OUT, out)
            print(f"  {n}/{len(todo)} {stats}")
    out["generated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(OUT, out)
    print(f"Ferdig: {stats}. Skrevet {OUT.relative_to(ROOT)}. Kjør nå: npm run life:recipes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
