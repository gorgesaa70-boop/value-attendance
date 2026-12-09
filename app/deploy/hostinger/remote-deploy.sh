#!/bin/bash
# Android updates are served from jaurea.com/valunivo/android/ (and the old /value-attendance/android/ for phones on older versions) (latest.json + the APK); signed with the key in the repository secrets.
# Runs ON the Hostinger server (sent over SSH by the build). Puts the new web build — and, when there is one,
# the new Android update — into public_html/valunivo/ ONLY (+ the old public_html/value-attendance/: a redirect and its android/). WordPress (the rest of public_html) is never
# touched: its key files are fingerprinted before and after, and the deploy fails if anything there changed.
#
# Expects in ~/va-staging/: web.zip, and optionally android/ (value-attendance-<v>.apk + latest.json).
set -euo pipefail

ROOT="$HOME/domains/jaurea.com/public_html"
APP="$ROOT/valunivo"
OLD="$ROOT/value-attendance"   # the old address: sends people to the new one, still hands Android updates to older phones
STAGE="$HOME/va-staging"

fp() { (cd "$ROOT" && sha256sum .htaccess index.php wp-config.php 2>/dev/null) || true; }
BEFORE=$(fp)

test -d "$ROOT" || { echo "site folder missing: $ROOT"; exit 1; }
mkdir -p "$APP"
test -s "$STAGE/web.zip" || { echo "web.zip missing"; exit 1; }
rm -rf "$STAGE/web" && mkdir -p "$STAGE/web"
unzip -q "$STAGE/web.zip" -d "$STAGE/web"

# the build must be complete, point at /valunivo/, and hold nothing secret
for f in index.html flutter_bootstrap.js main.dart.js .htaccess assets/AssetManifest.bin.json; do
  test -s "$STAGE/web/$f" || { echo "build incomplete: $f"; exit 1; }
done
grep -q '<base href="/valunivo/">' "$STAGE/web/index.html" || { echo "wrong base href"; exit 1; }
if find "$STAGE/web" -name '*.env' -o -name '*.p12' -o -name '*.jks' -o -name 'key.properties' | grep -q .; then
  echo "secret file in build"; exit 1
fi

# valunivo/windows/ belongs to the Windows update (remote-deploy-windows.sh): a web build must never write into it
if [ -e "$STAGE/web/windows" ]; then echo "web build contains windows/ — refused (owned by the Windows update)"; exit 1; fi

# everything except the two entry files first (the running app keeps working), then the entry files
(cd "$STAGE/web" && tar cf - --exclude=./index.html --exclude=./flutter_bootstrap.js .) | (cd "$APP" && tar xf -)
cp "$STAGE/web/flutter_bootstrap.js" "$STAGE/web/index.html" "$APP/"

# Android update: the APK first, latest.json last (phones only see a version once its file is fully there).
# Kept on the server: the new APK and the one that was live before it — nothing older (owner, 2026-12-09: the account
# ran out of disk space). E.g. 1.0.95 live, 1.0.96 published → 1.0.96 + 1.0.95 stay, 1.0.94 is deleted. Older ones go
# before the new APK is copied (room for it) and again once latest.json names it; the fixed links are hard links.
live_apk() {  # $1 = an android/ folder → the APK its latest.json names (empty if none / missing)
  local CUR
  [ -s "$1/latest.json" ] || return 0
  CUR=$(sed -n 's/.*"apk" *: *"\([^"]*\)".*/\1/p' "$1/latest.json")
  [[ "$CUR" =~ ^value-attendance-1\.0\.[0-9]+\.apk$ ]] && [ -s "$1/$CUR" ] && echo "$CUR"
  return 0
}
prune_apks() {  # $1 = an android/ folder, $2 = one more APK to keep (the previous version): keeps the live one + $2
  local A=$1 KEEP=${2:-} CUR f
  CUR=$(live_apk "$A"); [ -n "$CUR" ] || return 0
  for f in "$A"/value-attendance-*.apk "$A"/*.tmp; do
    [ -e "$f" ] || continue
    case "$(basename "$f")" in "$CUR"|"$KEEP") ;; *) rm -f "$f";; esac
  done
  return 0
}
place() {  # $1 source, $2 target: a hard link (a copy if linking fails), swapped in whole — never written in place
  [ "$1" -ef "$2" ] && return 0   # already the same file
  ln -f "$1" "$2.tmp" 2>/dev/null || cp "$1" "$2.tmp"
  mv -f "$2.tmp" "$2"
}
if [ -s "$STAGE/android/latest.json" ]; then
  mkdir -p "$APP/android" "$OLD/android"
  APK=$(sed -n 's/.*"apk" *: *"\([^"]*\)".*/\1/p' "$STAGE/android/latest.json")
  test -n "$APK" && test -s "$STAGE/android/$APK" || { echo "android update incomplete"; exit 1; }
  PREV_APP=$(live_apk "$APP/android"); PREV_OLD=$(live_apk "$OLD/android")   # the versions live before this one
  prune_apks "$APP/android"; prune_apks "$OLD/android"                        # anything older than those goes now
  cp "$STAGE/android/$APK" "$APP/android/$APK.tmp" && mv -f "$APP/android/$APK.tmp" "$APP/android/$APK"
  place "$APP/android/$APK" "$APP/android/value-attendance.apk"   # fixed link for a first / manual install
  place "$APP/android/$APK" "$APP/android/valunivo.apk"           # the same, under the app's name (2026-12-02, owner)
  cp "$STAGE/android/latest.json" "$APP/android/latest.json"
  # phones on a version from before the move still ask the old address
  place "$APP/android/$APK" "$OLD/android/$APK"
  place "$APP/android/$APK" "$OLD/android/value-attendance.apk"
  cp "$STAGE/android/latest.json" "$OLD/android/latest.json"
  prune_apks "$APP/android" "$PREV_APP"; prune_apks "$OLD/android" "$PREV_OLD"
  echo "android update: $APK (kept the previous ${PREV_APP:-none}; older APKs deleted)"
fi

# the old address → the new one (everything except android/, which older phones still read)
mkdir -p "$OLD"
cat > "$OLD/.htaccess" <<'HT'
# Old address of Value Nivo — the app moved to https://jaurea.com/valunivo/
Options -Indexes
<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteBase /value-attendance/
  RewriteRule ^android/ - [L]
  RewriteRule ^(.*)$ /valunivo/$1 [R=302,L]
</IfModule>
<IfModule mod_mime.c>
  AddType application/json .json
  AddType application/vnd.android.package-archive .apk
</IfModule>
<IfModule mod_headers.c>
  <FilesMatch "\.(json|apk)$">
    Header set Cache-Control "no-cache"
  </FilesMatch>
</IfModule>
<FilesMatch "^\.">
  Require all denied
</FilesMatch>
HT
find "$OLD" -type d -exec chmod 755 {} +
find "$OLD" -type f -exec chmod 644 {} +
find "$APP" -type d -exec chmod 755 {} +
find "$APP" -type f -exec chmod 644 {} +
rm -rf "$STAGE"

AFTER=$(fp)
[ "$BEFORE" = "$AFTER" ] || { echo "WordPress files changed during the deploy!"; exit 1; }
echo "deployed: $(cat "$APP/version.json" 2>/dev/null)"
