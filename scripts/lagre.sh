#!/usr/bin/env bash
# Lagrer det en del har laget, i grenen testdata. En prøve lagrer bare resultatet sitt, aldri nye priser.
set -euo pipefail
del="$1"
if [ "${PROVE:-false}" = "true" ]; then
  mappe="resultat/prove-${GITHUB_RUN_ID:-lokal}"
else
  mappe="resultat/$NATT"
fi
mkdir -p "t/$mappe"
case "$del" in
  del1) filer="del1.json priser.json.gz" ;;
  del2) filer="del2.json" ;;
  *) filer="rapport.md mot-siden.json" ;;
esac
for f in $filer; do [ ! -f "resultat/$f" ] || cp "resultat/$f" "t/$mappe/"; done
cd t
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add -A resultat
if [ "${PROVE:-false}" != "true" ]; then
  git add -A data status.json
  [ ! -d public ] || git add -A public
fi
git diff --cached --quiet && { echo "Ingenting nytt å lagre."; exit 0; }
git commit -q -m "${mappe#resultat/}: $del"
git push -q origin HEAD:testdata
