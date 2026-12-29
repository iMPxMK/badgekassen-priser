"""
Oppskalerer alle emoticons i poolene til 216 × 216 px med Real-ESRGAN (gratis, åpen kildekode),
så detaljvisningen kan vise dem stort uten at de blir uskarpe. Kjøres lokalt, én gang og deretter
når det har kommet nye emoticons (skriptet hopper over alt det allerede har gjort).

    python scripts/upscale_emoticons.py            # alle nye emoticons
    python scripts/upscale_emoticons.py --limit 50 # bare de 50 første (til å teste oppsettet)

Hva skjer:
  1) Leser data/badges.json → alle emoticons i poolene (games[*].items med type «Emoticon»).
  2) Hopper over dem som allerede står i data/emoticons.json og finnes i public/emoticons/.
  3) Laster ned Steams største versjon (54 × 54): https://community.steamstatic.com/economy/emoticonlarge/<navn>
     (navnet er teksten mellom kolonene i hashname, f.eks. «465510-:rose4u:» → rose4u).
  4) Kjører realesrgan-ncnn-vulkan på hele mappen (modell realesrgan-x4plus-anime, 4×) → 216 × 216 WebP.
  5) Flytter resultatene til public/emoticons/ og skriver data/emoticons.json (hashname → «/emoticons/<fil>»).
     Nettsiden bruker disse filene automatisk ved neste bygg (lib/data.ts og scripts/split-games.js).

Oppsett (én gang):
  - Python 3 fra https://www.python.org/downloads/ (huk av «Add python.exe to PATH» i installasjonen).
  - Real-ESRGAN (portabel, ingen installasjon): last ned
      https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip
    og pakk ut slik at filen  tools/realesrgan/realesrgan-ncnn-vulkan.exe  finnes i prosjektmappen
    (mappen tools/ er ignorert av git). Krever et skjermkort med Vulkan (alle vanlige PC-er de siste ti årene).
    Alternativt: sett miljøvariabelen REALESRGAN til stien til exe-filen.

Standardbiblioteket holder, men Pillow (pip install pillow) gjør kilden om til 8-bits RGBA med fargebløding før oppskaleringen.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BADGES = ROOT / "data" / "badges.json"
MANIFEST = ROOT / "data" / "emoticons.json"
OUT_DIR = ROOT / "public" / "emoticons"
TMP_IN = ROOT / "tmp" / "emoticons_in"
TMP_OUT = ROOT / "tmp" / "emoticons_out"
SOURCE = "https://community.steamstatic.com/economy/emoticonlarge/"
MODEL = "realesrgan-x4plus-anime"  # skarpest på tegnet grafikk
SCALE = 4  # 54 px × 4 = 216 px
SLEEP = 0.3  # sekunder mellom nedlastinger (CDN, ikke markeds-API-et)
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Badgekassen/1.0"


def find_tool() -> Path:
    env = os.environ.get("REALESRGAN")
    candidates = [Path(env)] if env else []
    candidates += [
        ROOT / "tools" / "realesrgan" / "realesrgan-ncnn-vulkan.exe",
        ROOT / "tools" / "realesrgan-ncnn-vulkan-20220424-windows" / "realesrgan-ncnn-vulkan.exe",
        ROOT / "tools" / "realesrgan" / "realesrgan-ncnn-vulkan",
    ]
    for c in candidates:
        if c.is_file():
            return c
    sys.exit(
        "Fant ikke realesrgan-ncnn-vulkan. Last ned zip-filen (se toppen av skriptet) og pakk ut til "
        "tools/realesrgan/ slik at tools/realesrgan/realesrgan-ncnn-vulkan.exe finnes, "
        "eller sett miljøvariabelen REALESRGAN til exe-filen."
    )


def emoticon_name(hashname: str) -> str | None:
    """«465510-:rose4u:» → «rose4u». None hvis hashname ikke ser ut som en emoticon."""
    m = re.match(r"^\d+-:(.+):$", hashname)
    return m.group(1) if m else None


def safe_filename(appid: str, hashname: str, name: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", name)
    if safe != name or len(safe) > 60:
        safe = safe[:60] + "-" + hashlib.sha1(hashname.encode("utf-8")).hexdigest()[:6]
    return f"{appid}-{safe}"


def load_json(path: Path, fallback):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return fallback


def download(url: str, dest: Path) -> bool | None:
    """True = lastet ned, False = finnes ikke (404, tomt bilde: huskes som «uten kilde»), None = midlertidig feil
    (502/503/429, nett): prøves igjen neste kjøring. En enkelt feil hos Steam skal aldri stoppe nattjobben."""
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    data = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                data = res.read()
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return False
            if attempt == 2:
                print(f"  hopper over (HTTP {e.code}, prøves neste gang): {url}")
                return None
            time.sleep(60 if e.code == 429 else 5 * (attempt + 1))
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if attempt == 2:
                print(f"  hopper over (nettverk: {e}, prøves neste gang): {url}")
                return None
            time.sleep(5 * (attempt + 1))
    if not data.startswith(b"\x89PNG"):
        return False
    if blank_png(data):
        # Steam leverer et helt gjennomsiktig 54 × 54-bilde for noen emoticons (f.eks. :ThinkingFrog:). Oppskalert ble
        # det en usynlig HD-fil som nettsiden brukte i stedet for markedsikonet. Regnes som «uten kildebilde».
        return False
    dest.write_bytes(data)
    return True


def blank_png(data: bytes) -> bool:
    """Sann hvis PNG-en ikke har en eneste synlig piksel. Bruker Pillow når den finnes (nattjobbens Python har den),
    ellers hoppes sjekken over."""
    try:
        import io

        from PIL import Image
    except ImportError:
        return False
    try:
        im = Image.open(io.BytesIO(data)).convert("RGBA")
        return im.getchannel("A").getextrema()[1] == 0
    except Exception:
        return False


def prepare_rgba8(im):
    """Pillow-bilde → 8-bits RGBA der helt gjennomsiktige piksler har fargen til nærmeste synlige nabo (alfa beholdes).
    16-bits kilder (RGBA, «I;16»-gråtone) og palett/gråtone med tRNS gir ellers tapt alfa i Real-ESRGAN, og paletten sin skjulte
    bakgrunnsfarge (magenta, grønn …) blør inn i kantene. Ren funksjon (tas inn og ut som Image)."""
    from PIL import Image

    if im.mode.startswith("I"):  # 16-bits gråtone («I;16», «I»): ned til 8 bit, tRNS-nøkkelen følger med
        tr = im.info.get("transparency")
        px = [min(255, int(v) // 257) for v in im.getdata()]
        rgba = [(v, v, v, 0 if tr is not None and int(raw) == int(tr) else 255) for v, raw in zip(px, im.getdata())]
        out = Image.new("RGBA", im.size)
        out.putdata(rgba)
    else:
        out = im.convert("RGBA")  # palett + transparency, L/LA, RGB + tRNS og 16-bits RGBA går alle til 8-bits RGBA
    w, h = out.size
    px = list(out.getdata())
    # Prøve 3: hva skal ligge skjult i de helt gjennomsiktige pikslene når modellen ser på bildet?
    kant = os.environ.get("KANT", "nabo")
    if kant == "uten":
        return out
    if kant == "mork":
        out.putdata([p if p[3] > 0 else (0, 0, 0, 0) for p in px])
        return out
    filled = [p[3] > 0 for p in px]
    for _ in range(w + h):
        nxt = filled[:]
        changed = False
        for y in range(h):
            for x in range(w):
                i = y * w + x
                if filled[i]:
                    continue
                r = g = b = n = 0
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        xx, yy = x + dx, y + dy
                        if 0 <= xx < w and 0 <= yy < h and filled[yy * w + xx]:
                            q = px[yy * w + xx]
                            r += q[0]
                            g += q[1]
                            b += q[2]
                            n += 1
                if n:
                    px[i] = (round(r / n), round(g / n), round(b / n), 0)
                    nxt[i] = True
                    changed = True
        filled = nxt
        if not changed:
            break
    res = Image.new("RGBA", (w, h))
    res.putdata(px)
    return res


def prepare_file(path: Path) -> None:
    """Skriver kildefila om som 8-bits RGBA med fargebløding. Hoppes over (med melding) uten Pillow."""
    try:
        from PIL import Image
    except ImportError:
        print("  (Pillow mangler: kilden gjøres ikke om til 8-bits RGBA – pip install pillow)")
        return
    with Image.open(path) as im:
        im.load()
        out = prepare_rgba8(im)
    out.save(path, "PNG")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0, help="maks antall nye emoticons denne kjøringen")
    args = ap.parse_args()

    tool = find_tool()
    badges = load_json(BADGES, None)
    if not badges or "games" not in badges:
        sys.exit("Fant ikke data/badges.json med games. Kjør fra prosjektmappen.")
    manifest = load_json(MANIFEST, {"generated": None, "files": {}, "missing": []})
    files: dict[str, str] = manifest.get("files", {})
    missing: set[str] = set(manifest.get("missing", []))

    # 1) Alle emoticons i poolene
    todo: list[tuple[str, str, str]] = []  # (appid, hashname, navn)
    for appid, game in badges["games"].items():
        for it in game.get("items", []):
            if it.get("type") != "Emoticon":
                continue
            h = it["hashname"]
            name = emoticon_name(h)
            if not name:
                continue
            existing = files.get(h)
            if existing and (ROOT / "public" / existing.lstrip("/")).is_file():
                continue
            if h in missing:
                continue
            todo.append((appid, h, name))
    if args.limit:
        todo = todo[: args.limit]
    print(f"{len(files)} ferdige fra før, {len(todo)} nye å oppskalere.")
    if not todo:
        return

    # 2) Last ned kildebildene
    shutil.rmtree(TMP_IN, ignore_errors=True)
    shutil.rmtree(TMP_OUT, ignore_errors=True)
    TMP_IN.mkdir(parents=True)
    TMP_OUT.mkdir(parents=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    by_file: dict[str, str] = {}
    t0 = time.time()
    fails = 0
    for i, (appid, h, name) in enumerate(todo, 1):
        base = safe_filename(appid, h, name)
        ok = download(SOURCE + urllib.parse.quote(name, safe=""), TMP_IN / f"{base}.png")
        if ok is None:
            # midlertidig feil: ikke merket som manglende, tas neste natt. Er Steam nede, stopper vi nedlastingen og
            # oppskalerer det vi har.
            fails += 1
            if fails >= 5:
                print("  fem midlertidige feil på rad: stopper nedlastingen, resten tas neste gang")
                break
            continue
        fails = 0
        if not ok:
            missing.add(h)
        else:
            by_file[base] = h
        if i % 50 == 0 or i == len(todo):
            print(f"  lastet ned {i}/{len(todo)} ({int(time.time() - t0)} s)")
        time.sleep(SLEEP)

    # 2b) Kildene til 8-bits RGBA med fargebløding (se prepare_rgba8), før Real-ESRGAN
    for base in by_file:
        try:
            prepare_file(TMP_IN / f"{base}.png")
        except Exception as e:
            print(f"  kunne ikke klargjøre {base}: {e}")

    # 3) Oppskaler hele mappen i én kjøring
    if by_file:
        print(f"Kjører Real-ESRGAN ({MODEL}, {SCALE}×) på {len(by_file)} bilder …")
        cmd = [str(tool), "-i", str(TMP_IN), "-o", str(TMP_OUT), "-n", MODEL, "-s", str(SCALE), "-f", "webp"]
        res = subprocess.run(cmd, cwd=str(tool.parent), capture_output=True, text=True)
        if res.returncode != 0:
            print(res.stdout)
            print(res.stderr)
            sys.exit(f"Real-ESRGAN feilet (kode {res.returncode}).")
        # Real-ESRGAN skriver nesten tapsfri WebP (~27 KB); sharp (via Node, allerede installert) tar dem ned
        # til ~5 KB med kvalitet 85. Hopper over hvis node ikke finnes – filene virker uansett.
        node = shutil.which("node") or "node"
        if Path(node).is_file():
            comp = subprocess.run([node, str(ROOT / "scripts" / "compress-emoticons.js"), str(TMP_OUT)], capture_output=True, text=True)
            print(comp.stdout.strip() or comp.stderr.strip())
        else:
            print("  (node ikke funnet, hopper over komprimering)")

    # 4) Flytt resultatene inn i repoet og skriv manifestet
    done = 0
    for base, h in by_file.items():
        src = TMP_OUT / f"{base}.webp"
        if not src.is_file():
            print(f"  mangler resultat for {h}")
            continue
        shutil.move(str(src), str(OUT_DIR / f"{base}.webp"))
        files[h] = f"/emoticons/{base}.webp"
        done += 1
    manifest = {
        "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": "economy/emoticonlarge (54x54) → Real-ESRGAN " + MODEL + f" {SCALE}x → WebP",
        "files": dict(sorted(files.items())),
        "missing": sorted(missing),
    }
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=0), encoding="utf-8")
    shutil.rmtree(TMP_IN, ignore_errors=True)
    shutil.rmtree(TMP_OUT, ignore_errors=True)
    print(f"Ferdig: {done} nye, {len(files)} totalt i public/emoticons/, {len(missing)} uten kildebilde.")
    print("Neste steg: git add public/emoticons data/emoticons.json -> commit og push.")


if __name__ == "__main__":
    main()
