#!/usr/bin/env bash
set -euo pipefail
TITLE=${1:-"Artagon — The provable identity cloud"}
SUBTITLE=${2:-"OIDC 2.1 + GNAP • VCs • Zanzibar"}
OUT=${3:-public/assets/og-image.png}
LOGO=${5:-public/assets/logos/logo-horizontal-800.png}
# LAYOUT-03A: Keep generator-owned SVG inputs under scripts/templates/og/.
TEMPLATE_IMG="scripts/templates/og/og-template-image.svg"
TEMPLATE_TXT="scripts/templates/og/og-template.svg"
if [[ "${4-}" != "--logo" && -n "${4-}" ]]; then echo "Usage: $0 \"Title\" \"Subtitle\" out.png [--logo path]"; exit 1; fi
if [[ "${4-}" == "--logo" && -z "${5-}" ]]; then echo "Usage: $0 \"Title\" \"Subtitle\" out.png [--logo path]"; exit 1; fi
esc(){
  printf '%s' "$1" \
    | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g" \
    | sed -e 's/[\\&/|]/\\&/g'
}
mkdir -p "$(dirname "$OUT")"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/og.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
TMP="${TMP_DIR}/og.svg"
MOTTO="Verified • Private • Attested"
if [[ -f "$TEMPLATE_IMG" && -f "$LOGO" ]]; then
  LOGO_ABS="$(cd "$(dirname "$LOGO")" && pwd)/$(basename "$LOGO")"
  sed -e "s/{{TITLE}}/$(esc "$TITLE")/g" -e "s/{{SUBTITLE}}/$(esc "$SUBTITLE")/g" -e "s/{{MOTTO}}/$(esc "$MOTTO")/g" -e "s|{{LOGO}}|$(esc "$LOGO_ABS")|g" "$TEMPLATE_IMG" > "$TMP"
else
  sed -e "s/{{TITLE}}/$(esc "$TITLE")/g" -e "s/{{SUBTITLE}}/$(esc "$SUBTITLE")/g" -e "s/{{MOTTO}}/$(esc "$MOTTO")/g" "$TEMPLATE_TXT" > "$TMP"
fi
if command -v inkscape >/dev/null 2>&1; then inkscape "$TMP" --export-type=png -w 1200 -h 630 -o "$OUT"; else magick convert "$TMP" -resize 1200x630 "$OUT"; fi
echo "OG image written to $OUT"
