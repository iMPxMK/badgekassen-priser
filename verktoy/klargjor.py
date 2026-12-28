"""Prøve 2: gjør klar de 53 emoticonene. BILDER=pc henter de skarpe bildene nettsiden alt bruker, så modellene får nøyaktig det
samme å se på som PC-en fikk. BILDER=github lar oppskaleringen lage dem på nytt."""
import json
import os
import time
import urllib.request
from pathlib import Path

ROT = Path(__file__).resolve().parent.parent
SIDE = "https://impxmk.github.io/badgekassen-assets"


def les(p):
    return json.loads((ROT / p).read_text(encoding="utf-8"))


def skriv(p, d):
    (ROT / p).write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")


fasit, hd, b = les("fasit/life.json")["items"], les("fasit/emoticons.json"), les("data/badges.json")
med = {k for k, v in fasit.items() if v["type"] == "Emoticon"}
b["items"] = [x for x in b["items"] if x["hashname"] in med]
for g in b["games"].values():
    g["items"] = [x for x in g.get("items", []) if x["hashname"] in med]
skriv("data/badges.json", b)
# Temaene var helt like i prøve 1. De brukes ferdige, så bare emoticonene prøves.
skriv("data/life-theme-clip.json", {"games": les("fasit/life-theme-clip.json")})
print(f"{len(b['items'])} emoticons skal med.")
if os.environ["BILDER"] == "pc":
    filer = {k: hd[k] for k in sorted(med)}
    for sti in filer.values():
        ut = ROT / "public" / sti.lstrip("/")
        ut.parent.mkdir(parents=True, exist_ok=True)
        for i in range(4):
            try:
                req = urllib.request.Request(SIDE + sti, headers={"User-Agent": "badgekassen-prove"})
                with urllib.request.urlopen(req, timeout=30) as r:
                    ut.write_bytes(r.read())
                break
            except OSError:
                if i == 3:
                    raise
                time.sleep(3 * (i + 1))
        time.sleep(0.1)
    skriv("data/emoticons.json", {"generated": None, "files": filer, "missing": []})
    print(f"{len(filer)} av PC-ens bilder er på plass.")
