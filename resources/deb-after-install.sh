#!/bin/sh
set -eu

# This hook runs as root; the application itself always runs as the desktop user.
update-alternatives --install /usr/bin/dsmatrix dsmatrix '/opt/DSMatrix/dsmatrix' 100

profile_source='/opt/DSMatrix/resources/apparmor-profile'
profile_target='/etc/apparmor.d/dsmatrix-deb'
apparmor_loaded=0
# Keep the profile on disk even when installing into an offline image. On older
# AppArmor versions, do not install a profile using an unsupported ABI.
# Only strip SUID from chrome-sandbox after AppArmor is confirmed active and the
# application profile actually loaded; otherwise ensure 4755 SUID sandbox fallback.
if [ -f "$profile_source" ] && command -v apparmor_parser >/dev/null 2>&1 && apparmor_parser --skip-kernel-load --debug "$profile_source" >/dev/null 2>&1; then
    install -m 0644 "$profile_source" "$profile_target"
    if apparmor_status --enabled >/dev/null 2>&1 && ! ischroot; then
        if apparmor_parser --replace --write-cache --skip-read-cache "$profile_target" >/dev/null 2>&1; then
            chmod 0755 '/opt/DSMatrix/chrome-sandbox'
            apparmor_loaded=1
        fi
    fi
fi

if [ "$apparmor_loaded" -eq 0 ] && [ -f '/opt/DSMatrix/chrome-sandbox' ]; then
    chown root:root '/opt/DSMatrix/chrome-sandbox'
    chmod 4755 '/opt/DSMatrix/chrome-sandbox'
fi

if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
