#!/bin/bash
set -euo pipefail

# Runner setup only: no global sandbox-disable flags or sysctl changes.
test "${GITHUB_ACTIONS:-}" = true
sudo apt-get update
sudo apt-get install -y xvfb dbus-x11 libnss3 libasound2t64 libfuse2t64 apparmor

# Keep Node's tmpdir and AppImage's extraction base aligned with the profiles,
# even when the runner started with a different TMPDIR.
smoke_tmp="$RUNNER_TEMP/dsmatrix-smoke"
mkdir -p "$smoke_tmp"
echo "TMPDIR=$smoke_tmp" >> "$GITHUB_ENV"

if [[ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]] &&
   [[ $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns) == 1 ]]; then
  profile_file="$RUNNER_TEMP/dsmatrix-ci.apparmor"
  cat > "$profile_file" <<EOF
abi <abi/4.0>,
include <tunables/global>
profile dsmatrix-electron-ci "$GITHUB_WORKSPACE/node_modules/**/dist/electron" flags=(unconfined) { userns, }
profile dsmatrix-target-unpacked-ci "$GITHUB_WORKSPACE/upstream/deepseek-harness/apps/desktop/.desktop-build/targets/*/unsigned-artifacts/linux-unpacked/dsmatrix" flags=(unconfined) { userns, }
profile dsmatrix-unpacked-ci "$GITHUB_WORKSPACE/release/linux-unpacked/dsmatrix" flags=(unconfined) { userns, }
profile dsmatrix-appimage-ci "$GITHUB_WORKSPACE/release/dsmatrix-*-linux-x86_64.AppImage" flags=(unconfined) { userns, }
profile dsmatrix-apprun-ci "$smoke_tmp/dsmatrix-appimage-*/squashfs-root/AppRun" flags=(unconfined) { userns, }
profile dsmatrix-extracted-ci "$smoke_tmp/dsmatrix-appimage-*/squashfs-root/dsmatrix" flags=(unconfined) { userns, }
# The AppImage entry profile is normally inherited by its children. Also
# cover direct execution from its extract-and-run tree explicitly.
profile dsmatrix-runtime-extracted-ci "$smoke_tmp/appimage_extracted_*/dsmatrix" flags=(unconfined) { userns, }
EOF
  sudo apparmor_parser -r "$profile_file"
fi

nohup Xvfb :99 -screen 0 1280x800x24 > "$RUNNER_TEMP/dsmatrix-xvfb.log" 2>&1 &
echo 'DISPLAY=:99' >> "$GITHUB_ENV"
echo "DBUS_SESSION_BUS_ADDRESS=$(dbus-daemon --session --fork --print-address)" >> "$GITHUB_ENV"
