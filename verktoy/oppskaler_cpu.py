#!/usr/bin/env python3
"""Samme modell og samme argumenter som realesrgan-ncnn-vulkan (-i -o -n -s -f), men på vanlig prosessor.

Vektene er de samme filene, så resultatet skal bli likt på avrunding nær. MODELLER = mappa med .param og .bin.
KILDEKOPI (valgfri) = mappe som får en kopi av kildebildene, til sammenligningen.
"""
import argparse
import os
import shutil
import time
from pathlib import Path

import cv2
import ncnn
import numpy as np
from PIL import Image

KANT = 10  # samme luft rundt bildet som originalprogrammet

ap = argparse.ArgumentParser()
for a in ("-i", "-o", "-n", "-s", "-f"):
    ap.add_argument(a, required=True)
v = ap.parse_args()
inn, ut, skala = Path(v.i), Path(v.o), int(v.s)
ut.mkdir(parents=True, exist_ok=True)
if os.environ.get("KILDEKOPI"):
    shutil.copytree(inn, os.environ["KILDEKOPI"], dirs_exist_ok=True)

nett = ncnn.Net()
nett.opt.use_vulkan_compute = False
nett.opt.num_threads = os.cpu_count() or 4
modell = Path(os.environ["MODELLER"]) / v.n
if nett.load_param(f"{modell}.param") or nett.load_model(f"{modell}.bin"):
    raise SystemExit(f"Fikk ikke lest modellen {modell}")

t0, antall = time.time(), 0
for fil in sorted(inn.glob("*.png")):
    bilde = np.asarray(Image.open(fil).convert("RGBA"))
    h, w = bilde.shape[:2]
    rgb = cv2.copyMakeBorder(bilde[:, :, :3].copy(), KANT, KANT, KANT, KANT, cv2.BORDER_REPLICATE)
    chw = np.ascontiguousarray(rgb.transpose(2, 0, 1).astype(np.float32) / 255.0)
    trekk = nett.create_extractor()
    trekk.input("data", ncnn.Mat(chw).clone())
    feil, svar = trekk.extract("output")
    if feil:
        raise SystemExit(f"Modellen feilet på {fil.name}")
    stor = np.array(svar).transpose(1, 2, 0)
    k = KANT * skala
    stor = np.clip(stor[k : k + h * skala, k : k + w * skala] * 255.0 + 0.5, 0, 255).astype(np.uint8)
    alfa = cv2.resize(bilde[:, :, 3].astype(np.float32), (w * skala, h * skala), interpolation=cv2.INTER_CUBIC)
    alfa = np.clip(alfa + 0.5, 0, 255).astype(np.uint8)
    Image.fromarray(np.dstack([stor, alfa])).save(ut / f"{fil.stem}.{v.f}", lossless=True)
    antall += 1
print(f"oppskaler_cpu: {antall} bilder, {(time.time() - t0) / max(1, antall):.2f} s/bilde")
