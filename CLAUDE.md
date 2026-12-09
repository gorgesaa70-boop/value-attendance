# Standing rules for this repository

## Releases on Hostinger: keep only the live version and the one before it (owner, 2026-12-09)

Every release deletes the version **before the previous one** from the Hostinger server:
the live version stays, the version that was live before it stays, everything older is deleted.

> Example: 1.0.95 is live and 1.0.96 is published → 1.0.96 and 1.0.95 stay, 1.0.94 (and older) is deleted.

This applies to the Android APK (both `valunivo/android/` and the old `value-attendance/android/`) and to the
Windows installer (`valunivo/windows/`). The account once ran out of disk space ("Disk quota exceeded") because
nothing was ever deleted.

Where it is enforced (keep it that way in any change to the release flow):
- `app/deploy/hostinger/remote-deploy.sh` — web + Android release (app.yml)
- `app/deploy/hostinger/remote-android-update.sh` — Android-only update (also keeps only its newest backup)
- `app/deploy/hostinger/remote-deploy-windows.sh` — Windows release (windows.yml)
- `app/deploy/hostinger/remote-prune.sh` + `.github/workflows/hostinger-cleanup.yml` — manual clean-up, same rule
- `app/tool/release/isolation_test.sh` (K1–K3) proves it against a throw-away copy of the server

The fixed download links (`value-attendance.apk`, `valunivo.apk`, `VALUNIVO-Setup.exe`) are hard links to the live
file, so they take no extra space. Every version is still kept permanently as a GitHub release.
