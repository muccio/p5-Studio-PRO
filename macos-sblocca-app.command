#!/bin/bash
set -euo pipefail

TARGET_APP="${1:-}"

if [ -z "$TARGET_APP" ]; then
  if [ -d "/Applications/p5-Studio-PRO.app" ]; then
    TARGET_APP="/Applications/p5-Studio-PRO.app"
  elif [ -d "$HOME/Applications/p5-Studio-PRO.app" ]; then
    TARGET_APP="$HOME/Applications/p5-Studio-PRO.app"
  elif [ -d "$(dirname "$0")/p5-Studio-PRO.app" ]; then
    TARGET_APP="$(dirname "$0")/p5-Studio-PRO.app"
  fi
fi

if [ -z "$TARGET_APP" ] || [ ! -d "$TARGET_APP" ]; then
  echo "Errore: 'p5-Studio-PRO.app' non trovato in /Applications o ~/Applications."
  echo "Trascina prima l'app dal DMG nella cartella Applicazioni, poi riesegui questo script"
  echo "oppure passa il percorso come argomento: ./macos-sblocca-app.command /percorso/p5-Studio-PRO.app"
  exit 1
fi

echo "Rimozione attributo di quarantena Gatekeeper su: $TARGET_APP"
xattr -cr "$TARGET_APP"

echo "Verifica integrità firma bundle..."
codesign --verify --deep --strict --verbose=2 "$TARGET_APP"

echo "Avvio di p5-Studio-PRO..."
open -a "$TARGET_APP"
