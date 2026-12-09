#!/bin/bash
# One-off / on-demand clean-up ON the Hostinger server (sent over SSH by hostinger-cleanup.yml).
# Keeps ONLY the app files that are live now and deletes every older one (owner, 2026-12-09: the account ran out of
# disk space — "Disk quota exceeded" — because every release left a ~96 MB APK in two folders, plus copies):
#   valunivo/android/, value-attendance/android/  → only the APK named by that folder's latest.json
#                                                   (+ value-attendance.apk / valunivo.apk as hard links to it: no extra space)
#   valunivo/windows/                             → only the installer named by windows/latest.json
#                                                   (+ VALUNIVO-Setup.exe as a hard link to it)
#   ~/va-backups/android-*                        → deleted (every earlier APK is kept as a GitHub release anyway)
#   staging folders older than an hour           → deleted (left by a deploy that failed)
# Nothing is deleted from a folder whose latest.json is missing or names a file that is not there.
# The web app and WordPress are never touched: they are fingerprinted before / after.
set -euo pipefail

ROOT="$HOME/domains/jaurea.com/public_html"
APP="$ROOT/valunivo"
WIN="$APP/windows"
test -d "$ROOT" || { echo "site folder missing: $ROOT"; exit 1; }

# fingerprint of everything this clean-up must NOT change: all of public_html except the android/ and windows/ folders
others() { (cd "$ROOT" && find . \( -path ./valunivo/android -o -path ./value-attendance/android -o -path ./valunivo/windows \) -prune -o -type f -print0 | sort -z | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1); }
space() { du -sm "$APP/android" "$ROOT/value-attendance/android" "$WIN" "$HOME/va-backups" 2>/dev/null || true; }
BEFORE=$(others)
echo "--- space before (MB)"; space

# $1 folder, $2 the file to keep, $3.. fixed names that must be the same file (hard link; a copy if linking fails)
link_fixed() {
  local d=$1 cur=$2; shift 2
  for l in "$@"; do
    [ -e "$d/$l" ] || continue
    [ "$d/$cur" -ef "$d/$l" ] && continue   # already the same file
    if ln -f "$d/$cur" "$d/$l.tmp" 2>/dev/null; then mv -f "$d/$l.tmp" "$d/$l"; else rm -f "$d/$l.tmp"; fi
  done
}

prune_apks() {  # $1 = an android/ folder
  local A=$1 CUR
  [ -s "$A/latest.json" ] || { echo "$A: no latest.json — nothing deleted"; return 0; }
  CUR=$(sed -n 's/.*"apk" *: *"\([^"]*\)".*/\1/p' "$A/latest.json")
  [[ "$CUR" =~ ^value-attendance-1\.0\.[0-9]+\.apk$ ]] && [ -s "$A/$CUR" ] || { echo "$A: live APK unknown ($CUR) — nothing deleted"; return 0; }
  local n=0
  for f in "$A"/value-attendance-*.apk "$A"/*.tmp; do
    [ -e "$f" ] || continue
    [ "$(basename "$f")" = "$CUR" ] && continue
    rm -f "$f"; n=$((n+1))
  done
  link_fixed "$A" "$CUR" value-attendance.apk valunivo.apk
  echo "$A: kept $CUR, deleted $n old file(s)"
}

prune_exes() {
  local CUR
  [ -s "$WIN/latest.json" ] || { echo "$WIN: no latest.json — nothing deleted"; return 0; }
  CUR=$(grep -oE 'VALUNIVO-Setup-[0-9]+\.[0-9]+\.[0-9]+\.exe' "$WIN/latest.json" | head -1 || true)
  [ -n "$CUR" ] && [ -s "$WIN/$CUR" ] || { echo "$WIN: live installer unknown ($CUR) — nothing deleted"; return 0; }
  local n=0
  for f in "$WIN"/VALUNIVO-Setup-*.exe "$WIN"/*.tmp; do
    [ -e "$f" ] || continue
    [ "$(basename "$f")" = "$CUR" ] && continue
    rm -f "$f"; n=$((n+1))
  done
  link_fixed "$WIN" "$CUR" VALUNIVO-Setup.exe
  echo "$WIN: kept $CUR, deleted $n old installer(s)"
}

prune_apks "$APP/android"
prune_apks "$ROOT/value-attendance/android"
prune_exes
if [ -d "$HOME/va-backups" ]; then
  n=$(find "$HOME/va-backups" -mindepth 1 -maxdepth 1 -name 'android-*' | wc -l)
  find "$HOME/va-backups" -mindepth 1 -maxdepth 1 -name 'android-*' -exec rm -rf {} +
  echo "~/va-backups: deleted $n old Android backup(s)"
fi
find "$HOME" -mindepth 1 -maxdepth 1 -type d \( -name va-staging -o -name va-staging-android -o -name va-win-staging \) -mmin +60 -print -exec rm -rf {} +

AFTER=$(others)
[ "$BEFORE" = "$AFTER" ] || { echo "files outside the android/ and windows/ folders changed!"; exit 1; }
echo "--- space after (MB)"; space
echo "clean-up done: only the live APK and the live Windows installer are left (web app and WordPress unchanged)"
