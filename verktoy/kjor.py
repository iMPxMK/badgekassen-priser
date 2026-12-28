"""Kjører bildestegene i samme rekkefølge som nattjobben, tar tiden på hvert steg og skriver resultat/tider.json.
Et steg som feiler, stopper ikke de neste: prøven skal vise alt på én gang."""
import glob
import json
import os
import resource
import subprocess
import sys
import time
from pathlib import Path

ROT = Path(__file__).resolve().parent.parent
RES = ROT / "resultat"
RES.mkdir(exist_ok=True)
VULKAN = ROT / "tools" / "realesrgan"
MODELL = "realesrgan-x4plus-anime"
miljo = {**os.environ, "MODELLER": str(VULKAN / "models"), "KILDEKOPI": str(ROT / "kilder"), "PYTHONUNBUFFERED": "1", "PYTHONUTF8": "1"}
cpu = {**miljo, "REALESRGAN": str(ROT / "verktoy" / "oppskaler_cpu.py")}
lvp = sorted(glob.glob("/usr/share/vulkan/icd.d/lvp_icd*.json"))
vk = {**miljo, "VK_DRIVER_FILES": lvp[0], "VK_ICD_FILENAMES": lvp[0]} if lvp else miljo
(ROT / "vulkan").mkdir(exist_ok=True)
py = sys.executable
vulkan_kommando = [str(VULKAN / "realesrgan-ncnn-vulkan"), "-i", str(ROT / "kilder"), "-o", str(ROT / "vulkan"), "-n", MODELL, "-s", "4", "-f", "webp"]
STEG = [
    ("Skarpere emoticons, prosessor", [py, "scripts/upscale_emoticons.py"], cpu, 1800),
    ("Måling", ["node", "scripts/life.js", "--funn"], miljo, 900),
    ("Ansikt (MediaPipe)", [py, "scripts/life_faces.py"], miljo, 900),
    ("Øyne og munn (OWLv2)", [py, "scripts/life_detect.py"], miljo, 1800),
    ("Motiv (CLIP)", [py, "scripts/life_classify.py"], miljo, 1200),
    ("Deler (OWLv2 og SAM)", [py, "scripts/life_parts.py"], miljo, 1800),
    ("Ansiktslag", [py, "scripts/life_rig.py"], miljo, 900),
    ("Tema (CLIP)", [py, "scripts/life_theme.py"], miljo, 1200),
    ("Oppskrift", ["node", "scripts/life.js", "--recipes", "--funn"], miljo, 600),
    ("Skarpere emoticons, Vulkan uten skjermkort", vulkan_kommando, vk, 900),
]
# Prøve 2: temaene er ferdige, og Vulkan er alt prøvd. PC-ens egne bilder skal ikke skarpes opp på nytt.
UTEN = {"Tema (CLIP)", "Skarpere emoticons, Vulkan uten skjermkort"} | ({"Skarpere emoticons, prosessor"} if os.environ.get("BILDER") == "pc" else set())
STEG = [s for s in STEG if s[0] not in UTEN]
tider = []
for navn, kommando, env, tak in STEG:
    print(f"::group::{navn}", flush=True)
    t0 = time.time()
    try:
        kode = subprocess.run(kommando, cwd=str(ROT), env=env, timeout=tak).returncode
    except subprocess.TimeoutExpired:
        kode = "for lang tid"
    except OSError as e:
        kode = str(e)
    s = round(time.time() - t0, 1)
    minne = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss // 1024
    tider.append({"steg": navn, "sekunder": s, "kode": kode, "minne_mb": minne})
    print("::endgroup::")
    print(f"{navn}: {s} s, kode {kode}", flush=True)
    (RES / "tider.json").write_text(json.dumps(tider, ensure_ascii=False, indent=1), encoding="utf-8")
