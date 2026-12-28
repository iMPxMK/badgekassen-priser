"""Kopierer ansiktsfilene som følger med OpenCV, dit life_faces.py leter etter dem."""
import shutil
import sys

import cv2

for f in ("haarcascade_frontalface_default.xml", "haarcascade_eye.xml", "haarcascade_smile.xml"):
    shutil.copy(cv2.data.haarcascades + f, sys.argv[1])
