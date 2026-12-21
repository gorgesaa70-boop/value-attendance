#!/usr/bin/env bash
# Deployment isolation test — runs the REAL server scripts against a throw-away copy of the server (never the real one).
#   isolation_test.sh WEB_ZIP
# Proves:
#   W1  a web + Android deploy (remote-deploy.sh) leaves valunivo/windows/ byte-identical (contents + file list)
#   W2  what happens if a web build ever CONTAINED a windows/ folder (reported, not assumed)
#   X1  a Windows deploy (remote-deploy-windows.sh) changes nothing outside valunivo/windows/ (web, Android, WordPress)
#   X2  the Windows deploy refuses tampered / unexpected / path-traversal input before changing anything
#   X3  web deploy → Windows deploy → web deploy: both stay intact
#   X4  WordPress's page caches / plugin logs rewritten during a Windows deploy do not fail it; any other WordPress file still does
#   K1  only the live + the previous APK / installer stay on the server (deploys and remote-prune.sh delete older ones;
#       e.g. 1.0.96 published over 1.0.95 → 1.0.94 deleted)
set -uo pipefail
WEBZIP=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
HERE=$(cd "$(dirname "$0")" && pwd)
WEBDEPLOY="$HERE/../../deploy/hostinger/remote-deploy.sh"
WINDEPLOY="$HERE/../../deploy/hostinger/remote-deploy-windows.sh"
PRUNE="$HERE/../../deploy/hostinger/remote-prune.sh"
FAKE=$(mktemp -d); trap 'rm -rf "$FAKE"' EXIT
export HOME="$FAKE"
ROOT="$FAKE/domains/jaurea.com/public_html"; APP="$ROOT/valunivo"
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS+1)); }
tree_hash() { (cd "$1" 2>/dev/null && find . -type f -print0 | sort -z | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1); }
not_apps() { (cd "$ROOT" && find . \( -path ./valunivo/android -o -path ./value-attendance/android -o -path ./valunivo/windows -o -path ./wp-content/cache -o -path ./wp-content/litespeed -o -path ./wp-content/uploads/hostinger/llms.txt -o -path './wp-content/uploads/wc-logs/*.log' \) -prune -o -type f -print0 | sort -z | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1); }
outside_windows() { (cd "$ROOT" && find . \( -path ./valunivo/windows -o -path ./wp-content/cache -o -path ./wp-content/litespeed -o -path ./wp-content/uploads/hostinger/llms.txt -o -path './wp-content/uploads/wc-logs/*.log' \) -prune -o -type f -print0 | sort -z | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1); }

# --- the "live" server: WordPress + web app + Android update + old address + Windows update
mkdir -p "$APP/android" "$APP/windows" "$ROOT/value-attendance/android"
echo '<?php // WordPress' > "$ROOT/index.php"; echo 'wp-config' > "$ROOT/wp-config.php"; echo '# WordPress' > "$ROOT/.htaccess"
mkdir -p "$ROOT/wp-content/litespeed/css" "$ROOT/wp-content/cache" "$ROOT/wp-content/themes/site" "$ROOT/wp-content/uploads/hostinger" "$ROOT/wp-content/uploads/wc-logs"
echo log > "$ROOT/wp-content/uploads/wc-logs/a.log"; echo llms > "$ROOT/wp-content/uploads/hostinger/llms.txt"; echo img > "$ROOT/wp-content/uploads/a.jpg"
echo 'body{}' > "$ROOT/wp-content/litespeed/css/a.css"; echo 'page' > "$ROOT/wp-content/cache/p.html"; echo '<?php' > "$ROOT/wp-content/themes/site/x.php"
(cd "$APP" && unzip -q "$WEBZIP")
head -c 3000 /dev/urandom > "$APP/android/value-attendance-1.0.118.apk"; head -c 300 /dev/urandom > "$APP/android/value-attendance-1.0.117.apk"
echo '{"version":"1.0.118","build":118,"apk":"value-attendance-1.0.118.apk"}' > "$APP/android/latest.json"
cp "$APP/android/"* "$ROOT/value-attendance/android/"
head -c 5000 /dev/urandom > "$APP/windows/VALUNIVO-Setup-1.0.5.exe"; head -c 500 /dev/urandom > "$APP/windows/VALUNIVO-Setup-1.0.4.exe"; cp "$APP/windows/VALUNIVO-Setup-1.0.5.exe" "$APP/windows/VALUNIVO-Setup.exe"
echo '{"format":1,"manifest":"{\"version\":\"1.0.5\",\"installer\":\"VALUNIVO-Setup-1.0.5.exe\"}","sig":"x"}' > "$APP/windows/latest.json"
echo 'RewriteEngine Off' > "$APP/windows/.htaccess"
WP0=$(cd "$ROOT" && sha256sum index.php wp-config.php .htaccess)

stage_web() {  # $1 web.zip, $2 = with android update (1/0)
  rm -rf "$FAKE/va-staging"; mkdir -p "$FAKE/va-staging/android"; cp "$1" "$FAKE/va-staging/web.zip"
  if [ "${2:-0}" = 1 ]; then
    head -c 4000 /dev/urandom > "$FAKE/va-staging/android/value-attendance-1.0.130.apk"
    echo '{"version":"1.0.130","build":130,"apk":"value-attendance-1.0.130.apk"}' > "$FAKE/va-staging/android/latest.json"
  fi
}
stage_win() {  # $1 version
  rm -rf "$FAKE/va-win-staging"; mkdir -p "$FAKE/va-win-staging"; local n="VALUNIVO-Setup-$1.exe"
  head -c 6000 /dev/urandom > "$FAKE/va-win-staging/$n"
  local sha; sha=$(sha256sum "$FAKE/va-win-staging/$n" | cut -d' ' -f1)
  echo "$n $sha" > "$FAKE/va-win-staging/release.txt"
  echo "{\"format\":1,\"manifest\":\"{\\\"version\\\":\\\"$1\\\",\\\"installer\\\":\\\"$n\\\",\\\"sha256\\\":\\\"$sha\\\"}\",\"sig\":\"x\"}" > "$FAKE/va-win-staging/latest.json"
}

# W1 — web + Android deploy leaves valunivo/windows/ untouched
WIN0=$(tree_hash "$APP/windows"); LIST0=$(cd "$APP/windows" && find . | sort)
stage_web "$WEBZIP" 1
if bash "$WEBDEPLOY" > "$FAKE/log" 2>&1; then
  grep -q '"version":"1.0.130"' "$APP/android/latest.json" || fail "W1 web+android deploy did not publish android (test setup)"
  for d in "$APP/android" "$ROOT/value-attendance/android"; do
    [ "$(cd "$d" && ls value-attendance-1.*.apk | tr '\n' ' ')" = "value-attendance-1.0.118.apk value-attendance-1.0.130.apk " ] && cmp -s "$d/value-attendance-1.0.130.apk" "$d/value-attendance.apk" \
      && pass "K1 Android deploy ($(basename "$(dirname "$d")")): 1.0.130 + the previous 1.0.118 kept, 1.0.117 deleted, the fixed link is 1.0.130" || fail "K1 Android deploy in $d: $(cd "$d" && ls | tr '\n' ' ')"
  done
  cmp -s "$APP/android/value-attendance-1.0.130.apk" "$APP/android/valunivo.apk" || fail "K1 valunivo.apk is not the new APK"
  [ "$(tree_hash "$APP/windows")" = "$WIN0" ] && [ "$(cd "$APP/windows" && find . | sort)" = "$LIST0" ] \
    && pass "W1 web + Android deploy: valunivo/windows/ byte-identical (same files, same contents)" \
    || fail "W1 web + Android deploy changed valunivo/windows/"
else fail "W1 web deploy failed: $(tail -2 "$FAKE/log")"; fi
if unzip -l "$WEBZIP" | awk '{print $4}' | grep -qE '^windows(/|$)'; then fail "W1 the real web build contains a windows/ folder"; else pass "W1 the real web build contains no windows/ folder"; fi

# W2 — a web.zip that (wrongly) contains windows/ files
T=$(mktemp -d); (cd "$T" && unzip -q "$WEBZIP" && mkdir -p windows && echo '{"evil":1}' > windows/latest.json && zip -qr "$FAKE/bad-web.zip" .); rm -rf "$T"
WIN0=$(tree_hash "$APP/windows"); stage_web "$FAKE/bad-web.zip" 0
if bash "$WEBDEPLOY" > "$FAKE/log" 2>&1; then
  if [ "$(tree_hash "$APP/windows")" = "$WIN0" ]; then pass "W2 web.zip containing windows/: valunivo/windows/ untouched"
  else echo "INFO  W2 web.zip containing windows/ — remote-deploy.sh (main) DOES overwrite valunivo/windows/latest.json (guard needed; see report)"
       cp "$FAKE/keep-latest.json" "$APP/windows/latest.json" 2>/dev/null || echo '{"format":1,"manifest":"{\"version\":\"1.0.5\"}","sig":"x"}' > "$APP/windows/latest.json"; fi
else pass "W2 web.zip containing windows/ refused: $(tail -1 "$FAKE/log")"; fi

# W3 — broken / malicious web packages are refused before anything changes
bad_web() {  # $1 label, $2 a function that damages an unpacked copy of the web build
  local T; T=$(mktemp -d); (cd "$T" && unzip -q "$WEBZIP"); (cd "$T" && "$2"); rm -f "$FAKE/bad.zip"; (cd "$T" && zip -qr "$FAKE/bad.zip" .); rm -rf "$T"
  local before; before=$(tree_hash "$ROOT"); stage_web "$FAKE/bad.zip" 1
  if bash "$WEBDEPLOY" > "$FAKE/log" 2>&1; then fail "W3 $1 was deployed"
  elif [ "$(tree_hash "$ROOT")" = "$before" ]; then pass "W3 $1 refused, nothing changed ($(tail -1 "$FAKE/log"))"
  else fail "W3 $1 refused but files changed"; fi
}
incomplete() { rm -f main.dart.js; }
wrongbase() { sed -i 's#<base href="/valunivo/">#<base href="/">#' index.html; }
secret() { echo 'storePassword=x' > key.properties; }
windowsdir() { mkdir -p windows && echo '{}' > windows/latest.json; }
bad_web "an incomplete web build (no main.dart.js)" incomplete
bad_web "a web build for another address (base href)" wrongbase
bad_web "a web build containing a secret file" secret
bad_web "a web build containing windows/" windowsdir

# W4 — a web-only deploy (no Android update) leaves Android and Windows untouched
AND0=$(tree_hash "$APP/android"); OLD0=$(tree_hash "$ROOT/value-attendance/android"); WIN2=$(tree_hash "$APP/windows")
stage_web "$WEBZIP" 0
bash "$WEBDEPLOY" > "$FAKE/log" 2>&1 && [ "$(tree_hash "$APP/android")" = "$AND0" ] && [ "$(tree_hash "$ROOT/value-attendance/android")" = "$OLD0" ] && [ "$(tree_hash "$APP/windows")" = "$WIN2" ] \
  && pass "W4 web-only deploy: Android (both addresses) and Windows untouched" || fail "W4 web-only deploy disturbed Android / Windows"

# X1 — Windows deploy touches nothing outside valunivo/windows/
OUT0=$(outside_windows); WEBV=$(cat "$APP/version.json")
stage_win 1.0.6
if bash "$WINDEPLOY" > "$FAKE/log" 2>&1; then
  [ "$(outside_windows)" = "$OUT0" ] && pass "X1 Windows deploy: web, Android, old address and WordPress byte-identical" || fail "X1 Windows deploy changed files outside valunivo/windows/"
  grep -q '1.0.6' "$APP/windows/latest.json" && [ -s "$APP/windows/VALUNIVO-Setup-1.0.6.exe" ] && [ -s "$APP/windows/VALUNIVO-Setup-1.0.5.exe" ] && [ ! -e "$APP/windows/VALUNIVO-Setup-1.0.4.exe" ] \
    && cmp -s "$APP/windows/VALUNIVO-Setup-1.0.6.exe" "$APP/windows/VALUNIVO-Setup.exe" \
    && pass "X1 Windows 1.0.6 live; previous 1.0.5 kept, older 1.0.4 deleted; fixed link = 1.0.6; latest.prev.json $( [ -s "$APP/windows/latest.prev.json" ] && echo kept)" || fail "X1 Windows update not published correctly"
  [ "$(cat "$APP/version.json")" = "$WEBV" ] || fail "X1 web version changed"
else fail "X1 Windows deploy failed: $(tail -2 "$FAKE/log")"; fi

# X2 — refused before anything changes
refused() {  # $1 label, then a function that damages the staging
  local before; before=$(tree_hash "$ROOT"); stage_win 1.0.7; "$2"
  if bash "$WINDEPLOY" > "$FAKE/log" 2>&1; then fail "X2 $1 was deployed"
  elif [ "$(tree_hash "$ROOT")" = "$before" ]; then pass "X2 $1 refused, nothing changed ($(tail -1 "$FAKE/log"))"
  else fail "X2 $1 refused but files changed"; fi
}
tamper() { printf 'x' >> "$FAKE/va-win-staging/VALUNIVO-Setup-1.0.7.exe"; }
extra() { echo '<html>evil</html>' > "$FAKE/va-win-staging/index.html"; }
travel() { sed -i 's#^VALUNIVO-Setup-1.0.7.exe#../../index.php#' "$FAKE/va-win-staging/release.txt"; }
othermanifest() { echo '{"format":1,"manifest":"{}","sig":"x"}' > "$FAKE/va-win-staging/latest.json"; }
refused "tampered installer" tamper
refused "an extra (non-Windows) file in the staging" extra
refused "a path-traversal installer name (../../index.php)" travel
refused "a manifest that does not name the installer" othermanifest

# X3 — web deploy after a Windows deploy, then Windows again
WIN1=$(tree_hash "$APP/windows"); stage_web "$WEBZIP" 0
bash "$WEBDEPLOY" > "$FAKE/log" 2>&1 && [ "$(tree_hash "$APP/windows")" = "$WIN1" ] && pass "X3 web deploy after a Windows deploy: Windows update intact" || fail "X3 web deploy disturbed the Windows update"
OUT1=$(outside_windows); stage_win 1.0.8
bash "$WINDEPLOY" > "$FAKE/log" 2>&1 && [ "$(outside_windows)" = "$OUT1" ] && pass "X3 second Windows deploy: web + Android intact" || fail "X3 second Windows deploy disturbed web / Android"
[ "$(cd "$APP/windows" && ls VALUNIVO-Setup-1.*.exe | tr '\n' ' ')" = "VALUNIVO-Setup-1.0.6.exe VALUNIVO-Setup-1.0.8.exe " ] \
  && pass "K1 Windows 1.0.8 over 1.0.6: 1.0.8 + 1.0.6 kept, 1.0.5 deleted" || fail "K1 Windows: $(cd "$APP/windows" && ls | tr '\n' ' ')"
[ "$(cd "$ROOT" && sha256sum index.php wp-config.php .htaccess)" = "$WP0" ] && pass "WordPress files unchanged throughout" || fail "WordPress files changed"

# K2 — remote-prune.sh on a server full of old files: only the live + previous APK / installer stay, nothing else changes
WEBH=$(not_apps)
for v in 101 102 103; do
  head -c 100 /dev/urandom > "$APP/android/value-attendance-1.0.$v.apk"; head -c 100 /dev/urandom > "$ROOT/value-attendance/android/value-attendance-1.0.$v.apk"
  head -c 100 /dev/urandom > "$APP/windows/VALUNIVO-Setup-1.0.$v.exe"
done
head -c 50 /dev/urandom > "$ROOT/value-attendance/android/value-attendance-1.0.131.apk"   # half-copied by a failed deploy
head -c 50 /dev/urandom > "$APP/android/valunivo.apk.tmp"
mkdir -p "$FAKE/va-backups/android-20261101T000000Z/valunivo" "$FAKE/va-backups/android-20261201T000000Z/valunivo"
head -c 100 /dev/urandom > "$FAKE/va-backups/android-20261101T000000Z/valunivo/x.apk"
mkdir -p "$FAKE/va-staging/android" && touch -d '2 hours ago' "$FAKE/va-staging"
LIVEW=$(grep -oE 'VALUNIVO-Setup-[0-9.]+[0-9]\.exe' "$APP/windows/latest.json" | head -1)
if bash "$PRUNE" > "$FAKE/log" 2>&1; then
  for d in "$APP/android" "$ROOT/value-attendance/android"; do
    [ "$(cd "$d" && ls value-attendance-1.*.apk | tr '\n' ' ')" = "value-attendance-1.0.118.apk value-attendance-1.0.130.apk " ] && cmp -s "$d/value-attendance-1.0.130.apk" "$d/value-attendance.apk" \
      && pass "K2 prune $d: the live 1.0.130 + the previous 1.0.118 left (older and half-copied ones deleted)" || fail "K2 prune $d: $(cd "$d" && ls | tr '\n' ' ')"
  done
  [ ! -e "$APP/android/valunivo.apk.tmp" ] && cmp -s "$APP/android/valunivo.apk" "$APP/android/value-attendance-1.0.130.apk" || fail "K2 leftover .tmp / valunivo.apk"
  [ "$(cd "$APP/windows" && ls VALUNIVO-Setup-1.*.exe | tr '\n' ' ')" = "VALUNIVO-Setup-1.0.6.exe $LIVEW " ] && cmp -s "$APP/windows/$LIVEW" "$APP/windows/VALUNIVO-Setup.exe" \
    && pass "K2 prune windows: $LIVEW + the previous 1.0.6 left" || fail "K2 prune windows: $(cd "$APP/windows" && ls | tr '\n' ' ')"
  [ ! -e "$FAKE/va-backups/android-20261101T000000Z" ] && [ -d "$FAKE/va-backups/android-20261201T000000Z" ] && [ ! -e "$FAKE/va-staging" ] && pass "K2 older Android backups (all but the newest) and a stale staging folder deleted" || fail "K2 backups / staging left"
  [ "$(not_apps)" = "$WEBH" ] \
    && pass "K2 prune: web app, old address and WordPress byte-identical" || fail "K2 prune changed other files"
else fail "K2 prune failed: $(tail -3 "$FAKE/log")"; fi
# K3 — a latest.json naming a missing file: nothing is deleted there
echo '{"apk":"value-attendance-1.0.999.apk"}' > "$APP/android/latest.json"; head -c 10 /dev/urandom > "$APP/android/value-attendance-1.0.5.apk"
bash "$PRUNE" > "$FAKE/log" 2>&1 && [ -e "$APP/android/value-attendance-1.0.5.apk" ] && [ -e "$APP/android/value-attendance-1.0.130.apk" ] \
  && pass "K3 latest.json naming a missing APK: nothing deleted ($(grep -m1 'nothing deleted' "$FAKE/log"))" || fail "K3 deleted files although the live APK is unknown"

# X4 — WordPress rewrites its page caches by itself (LiteSpeed: *.css.tmp written and deleted): a Windows deploy
# during that is not failed; a change to any other WordPress file during it still is
churn() {  # $1 = a file to keep rewriting (and a temp next to it written / deleted) until the deploy ends
  local f="$1"; while :; do echo "$RANDOM" > "$f"; echo x > "$f.tmp"; rm -f "$f.tmp"; done
}
stage_win 1.0.9
churn "$ROOT/wp-content/litespeed/css/a.css" & C1=$!; churn "$ROOT/wp-content/cache/p.html" & C2=$!
(while :; do echo "$RANDOM" >> "$ROOT/wp-content/uploads/wc-logs/a.log"; done) & C4=$!
(while :; do echo "$RANDOM" > "$ROOT/wp-content/uploads/hostinger/llms.txt"; done) & C5=$!
sleep 0.2; bash "$WINDEPLOY" > "$FAKE/log" 2>&1; RC=$?; kill $C1 $C2 $C4 $C5 2>/dev/null; wait $C1 $C2 $C4 $C5 2>/dev/null
[ $RC -eq 0 ] && grep -q '1.0.9' "$APP/windows/latest.json" && pass "X4 Windows deploy while WordPress rewrites its caches: published" \
  || fail "X4 caches rewritten during the deploy failed it: $(tail -2 "$FAKE/log")"
stage_win 1.0.10
churn "$ROOT/wp-content/themes/site/x.php" & C3=$!
sleep 0.2; bash "$WINDEPLOY" > "$FAKE/log" 2>&1; RC=$?; kill $C3 2>/dev/null; wait $C3 2>/dev/null
[ $RC -ne 0 ] && grep -q 'files outside valunivo/windows/ changed' "$FAKE/log" && pass "X4 a WordPress theme file changed during the deploy: still refused" \
  || fail "X4 a change outside the caches was not caught"
echo '<?php' > "$ROOT/wp-content/themes/site/x.php"
stage_win 1.0.11
(while :; do echo "$RANDOM" > "$ROOT/wp-content/uploads/a.jpg"; done) & C6=$!
sleep 0.2; bash "$WINDEPLOY" > "$FAKE/log" 2>&1; RC=$?; kill $C6 2>/dev/null; wait $C6 2>/dev/null
[ $RC -ne 0 ] && grep -q 'files outside valunivo/windows/ changed' "$FAKE/log" && pass "X4 another uploads file changed during the deploy: still refused" \
  || fail "X4 a change to another uploads file was not caught"

echo "isolation: $FAILS failure(s)"; exit $FAILS
