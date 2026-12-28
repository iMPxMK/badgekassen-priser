#!/usr/bin/env python
"""
Tema per spill, bildedelen (designrunde 37, TEMA-PER-SPILL.md): CLIP zero-shot på spillets EGNE bilder mot én setning
per tema. Taggene alene valgte feil der de var generelle («Casual» → bobler for et horror-spill); bildene avgjør når
de er tydelige. Resultatet slås sammen med taggene i scripts/life.js (themeFor).

    python scripts/life_theme.py            # spill i data/life.json uten bilde-tema (eller gammel versjon)
    python scripts/life_theme.py --all      # alle på nytt
    python scripts/life_theme.py --limit 20

Bilder per spill: butikkens header.jpg (vekt 2), inntil tre bakgrunner (384fx216f) og inntil tre samlekort (128fx128f).
Alt lastes ned én gang til tools/theme-cache/ (ignorert av git), sekvensielt med pause (Steam struper).
Ut: data/life-theme-clip.json {games: {appid: {p: {tema: sannsynlighet}, top: [[tema, p]…], n: antall bilder, v: 1}}}.
Modell: samme CLIP som life_classify.py (ViT-L/14, offline fra tools/hf-cache).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
TOOLS = Path(os.environ.get("LIFE_TOOLS") or (ROOT / "tools"))
LIFE = ROOT / "data" / "life.json"
BADGES = ROOT / "data" / "badges.json"
ICONS = ROOT / "data" / "icons.json"
OUT = ROOT / "data" / "life-theme-clip.json"
CACHE = TOOLS / "theme-cache"
MODEL = "openai/clip-vit-large-patch14"
VERSION = 1
IMG = "https://community.fastly.steamstatic.com/economy/image/"
HEADER = "https://cdn.akamai.steamstatic.com/steam/apps/{appid}/header.jpg"
SLEEP = 0.35

# Én setning per tema (samme navn som bakgrunnssignaturene i scripts/life.js). «ro» finnes ikke som tema: den er reserve.
THEMES: dict[str, str] = {
    "fog": "a horror game with fog, graves and darkness",
    "snow": "a game set in snow, ice and winter, or a war game with ash",
    "neon": "a neon-lit rhythm or cyberpunk game with glowing colors",
    "petal": "a romantic anime visual novel with cherry blossoms",
    "rays": "a fantasy or strategy game with golden light rays and ancient halls",
    "rain": "a noir detective story in the rain at night",
    "ember": "a dark fantasy game with fire, embers and ruins",
    "heat": "a desert, western or racing game in the heat",
    "water": "an underwater or ocean game with waves and fish",
    "stars": "a space game with a starry sky and planets",
    "glitch": "a hacking game with glitchy screens and digital noise",
    "energy": "an action game with lightning, energy and explosions",
    "leaf": "a peaceful nature or farming game with trees and leaves",
    "pixel": "a retro pixel art game",
    "bubble": "a cute casual puzzle game with bright colors and bubbles",
}


def load(p: Path, fb):
    try:
        return json.loads(p.read_text("utf-8"))
    except Exception:
        return fb


def write_json(path: Path, data) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False), "utf-8")
    for i in range(20):
        try:
            os.replace(tmp, path)
            return
        except OSError:
            time.sleep(0.25 * (i + 1))
    raise OSError(f"Fikk ikke skrevet {path} (låst)")


def fetch(url: str, dest: Path) -> Path | None:
    """Laster ned én gang; tom fil = kjent 404 (prøves ikke igjen før den slettes)."""
    if dest.exists():
        return dest if dest.stat().st_size > 0 else None
    dest.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Badgekassen/1.0 (tema per spill)"})
            with urllib.request.urlopen(req, timeout=20) as r:
                data = r.read()
            dest.write_bytes(data)
            time.sleep(SLEEP)
            return dest
        except urllib.error.HTTPError as e:  # type: ignore[attr-defined]
            if e.code == 404:
                dest.write_bytes(b"")
                return None
            if e.code in (429, 403):
                time.sleep(30 * (attempt + 1))
                continue
            time.sleep(2)
        except Exception:
            time.sleep(2)
    return None


def images_for(appid: str, life_items: dict, cards: list) -> list[tuple[Path, float]]:
    out: list[tuple[Path, float]] = []
    h = fetch(HEADER.format(appid=appid), CACHE / appid / "header.jpg")
    if h:
        out.append((h, 2.0))
    bgs = [e for k, e in life_items.items() if k.startswith(appid + "-") and e.get("type") != "Emoticon" and e.get("icon") and (e.get("status") or "ok") == "ok"]
    for i, e in enumerate(bgs[:3]):
        p = fetch(f"{IMG}{e['icon']}/384fx216f", CACHE / appid / f"bg{i}.jpg")
        if p:
            out.append((p, 1.0))
    for i, c in enumerate([c for c in cards if not c.get("foil")][:3]):
        p = fetch(f"{IMG}{c['icon']}/128fx128f", CACHE / appid / f"card{i}.png")
        if p:
            out.append((p, 1.0))
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    a = ap.parse_args()
    life = load(LIFE, {"items": {}}).get("items", {})
    badges = load(BADGES, {"items": [], "games": {}})
    icons = load(ICONS, {"cards": {}})
    out = load(OUT, {"generated": None, "games": {}})
    out.setdefault("games", {})
    # Spill med funn + poolene deres (samme utvalg som life.js)
    apps: list[str] = []
    for it in badges.get("items", []):
        if (it.get("margin_usd") or 0) > 0 and it.get("appid") and it["appid"] not in apps:
            apps.append(it["appid"])
    todo = [x for x in apps if a.all or (out["games"].get(x) or {}).get("v") != VERSION]
    if a.limit:
        todo = todo[: a.limit]
    print(f"Spill: {len(apps)}, tema fra bilder aa regne: {len(todo)}")
    if not todo:
        return 0
    import torch
    from PIL import Image
    from transformers import CLIPModel, CLIPProcessor

    model = CLIPModel.from_pretrained(MODEL).eval()
    proc = CLIPProcessor.from_pretrained(MODEL)
    names = list(THEMES.keys())
    text_inputs = proc(text=[f"a screenshot or artwork from {THEMES[n]}" for n in names], return_tensors="pt", padding=True)
    t0 = time.time()
    done = 0
    counts: dict[str, int] = {}
    for n, appid in enumerate(todo, 1):
        g = badges.get("games", {}).get(appid) or {}
        cards = g.get("cards_art") or icons.get("cards", {}).get(appid) or []
        imgs = images_for(appid, life, cards)
        if not imgs:
            out["games"][appid] = {"p": {}, "top": [], "n": 0, "v": VERSION}
            continue
        acc = np.zeros(len(names))
        wsum = 0.0
        for p, w in imgs:
            try:
                im = Image.open(p).convert("RGB")
            except Exception:
                continue
            with torch.no_grad():
                px = proc(images=im, return_tensors="pt")
                res = model(input_ids=text_inputs["input_ids"], attention_mask=text_inputs["attention_mask"], pixel_values=px["pixel_values"])
                acc += w * res.logits_per_image[0].softmax(dim=-1).numpy()
            wsum += w
        if wsum == 0:
            out["games"][appid] = {"p": {}, "top": [], "n": 0, "v": VERSION}
            continue
        pr = acc / wsum
        per = {names[i]: round(float(pr[i]), 3) for i in range(len(names))}
        top = sorted(per.items(), key=lambda x: -x[1])[:3]
        out["games"][appid] = {"p": per, "top": [[k, v] for k, v in top], "n": len(imgs), "v": VERSION}
        counts[top[0][0]] = counts.get(top[0][0], 0) + 1
        done += 1
        if n % 20 == 0:
            write_json(OUT, out)
            print(f"  {n}/{len(todo)} ({(time.time() - t0) / n:.1f} s/spill)")
    out["generated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(OUT, out)
    print("Ferdig:", done, "spill;", json.dumps(dict(sorted(counts.items(), key=lambda x: -x[1])), ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
