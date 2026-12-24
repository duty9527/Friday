#!/usr/bin/env bash
# Install Friday's strict whitelist printer self-healing helper, narrow sudoers rule,
# and CUPS JobKillDelay tuning on Linux hosts (e.g. 196 / duty-rj).
#
# Usage:
#   sudo bash scripts/install-printer-heal.sh [target_user]
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Error: please run with sudo (e.g. sudo bash scripts/install-printer-heal.sh)" >&2
  exit 1
fi

TARGET_USER="${1:-${SUDO_USER:-duty}}"
if ! id "$TARGET_USER" >/dev/null 2>&1; then
  echo "Error: user '$TARGET_USER' does not exist" >&2
  exit 1
fi

HELPER_PATH="/usr/local/sbin/friday-printer-heal"
SUDOERS_PATH="/etc/sudoers.d/friday-printer"
CUPSD_CONF="/etc/cups/cupsd.conf"

echo "[1/4] Installing whitelist helper to ${HELPER_PATH}..."
install -d -m 0755 /usr/local/sbin
cat > "${HELPER_PATH}" <<'HELPER_EOF'
#!/usr/bin/env bash
# Friday Printer Self-Healing Whitelist Helper (root-owned, fixed subcommands only)
set -euo pipefail

export PATH="/usr/sbin:/usr/bin:/sbin:/bin"
CMD="${1:-}"
if [ "$#" -ne 1 ]; then
  echo "Usage: friday-printer-heal {check-helper|restart-cups|kill-stuck-hp|load-firmware}" >&2
  exit 2
fi

case "$CMD" in
  check-helper)
    echo "OK friday-printer-heal v1"
    ;;

  kill-stuck-hp)
    KILLED=()
    while read -r pid comm; do
      [ -n "${pid:-}" ] || continue
      if [ "$comm" = "hp" ] || [ "$comm" = "hpcups" ]; then
        kill -TERM "$pid" 2>/dev/null || true
        KILLED+=("${comm}:${pid}")
      fi
    done < <(ps -eo pid=,comm= | awk '$2=="hp" || $2=="hpcups" {print $1, $2}')

    if [ "${#KILLED[@]}" -gt 0 ]; then
      sleep 1
      while read -r pid comm; do
        [ -n "${pid:-}" ] || continue
        if [ "$comm" = "hp" ] || [ "$comm" = "hpcups" ]; then
          kill -KILL "$pid" 2>/dev/null || true
        fi
      done < <(ps -eo pid=,comm= | awk '$2=="hp" || $2=="hpcups" {print $1, $2}')
      echo "KILLED ${KILLED[*]}"
    else
      echo "NO_STUCK_PROCESSES"
    fi
    ;;

  restart-cups)
    systemctl restart cups.service
    sleep 1
    STATE="$(systemctl is-active cups.service || true)"
    if [ "$STATE" != "active" ]; then
      echo "ERROR cups.service state=${STATE}" >&2
      exit 1
    fi
    echo "RESTARTED cups.service (${STATE})"
    ;;

  load-firmware)
    FW_FILE="/usr/share/hplip/data/firmware/hp_laserjet_1020.fw.gz"
    if [ ! -f "$FW_FILE" ]; then
      echo "ERROR firmware file missing: ${FW_FILE}" >&2
      exit 1
    fi
    SERIAL=""
    for dev in /sys/bus/usb/devices/*; do
      [ -f "${dev}/idVendor" ] && [ -f "${dev}/idProduct" ] || continue
      vid="$(tr '[:upper:]' '[:lower:]' < "${dev}/idVendor" 2>/dev/null || true)"
      pid="$(tr '[:upper:]' '[:lower:]' < "${dev}/idProduct" 2>/dev/null || true)"
      if [ "$vid" = "03f0" ] && [ "$pid" = "2b17" ]; then
        SERIAL="$(cat "${dev}/serial" 2>/dev/null | tr -d '\r\n' || true)"
        break
      fi
    done
    if [ -z "$SERIAL" ]; then
      echo "ERROR HP LaserJet 1020 (03f0:2b17) not detected on USB" >&2
      exit 1
    fi
    URI="hp:/usb/HP_LaserJet_1020?serial=${SERIAL}"
    PRE_ID="$(hp-info -i -d "$URI" --id </dev/null 2>&1 || true)"
    if echo "$PRE_ID" | grep -q "FWVER:"; then
      FWVER="$(echo "$PRE_ID" | grep -oE 'FWVER:[^;[:space:]]+' | head -n 1)"
      echo "ALREADY_LOADED ${URI} ${FWVER}"
      exit 0
    fi
    hp-firmware -n -d "$URI" </dev/null >/dev/null 2>&1 || {
      echo "ERROR hp-firmware failed for ${URI}" >&2
      exit 1
    }
    sleep 2
    ID_OUT="$(hp-info -i -d "$URI" --id </dev/null 2>&1 || true)"
    if echo "$ID_OUT" | grep -q "FWVER:"; then
      FWVER="$(echo "$ID_OUT" | grep -oE 'FWVER:[^;[:space:]]+' | head -n 1)"
      echo "LOADED ${URI} ${FWVER}"
    else
      echo "WARNING firmware pushed to ${URI}, FWVER not yet confirmed" >&2
      exit 1
    fi
    ;;

  *)
    echo "Unsupported subcommand: ${CMD}" >&2
    exit 2
    ;;
esac
HELPER_EOF
chown root:root "${HELPER_PATH}"
chmod 0755 "${HELPER_PATH}"

echo "[2/4] Configuring strict sudoers whitelist at ${SUDOERS_PATH} for user '${TARGET_USER}'..."
TMP_SUDOERS="$(mktemp)"
trap 'rm -f "$TMP_SUDOERS"' EXIT
cat > "${TMP_SUDOERS}" <<SUDO_EOF
# Managed by Friday scripts/install-printer-heal.sh
# Exact 4-command whitelist (no wildcards) for printer self-healing.
${TARGET_USER} ALL=(root) NOPASSWD: ${HELPER_PATH} check-helper
${TARGET_USER} ALL=(root) NOPASSWD: ${HELPER_PATH} kill-stuck-hp
${TARGET_USER} ALL=(root) NOPASSWD: ${HELPER_PATH} restart-cups
${TARGET_USER} ALL=(root) NOPASSWD: ${HELPER_PATH} load-firmware
SUDO_EOF
visudo -cf "${TMP_SUDOERS}"
install -o root -g root -m 0440 "${TMP_SUDOERS}" "${SUDOERS_PATH}"
rm -f "${TMP_SUDOERS}"
trap - EXIT

echo "[3/4] Tuning CUPS JobKillDelay to 15s in ${CUPSD_CONF}..."
if [ -f "${CUPSD_CONF}" ]; then
  BACKUP="${CUPSD_CONF}.bak.$(date +%Y%m%d-%H%M%S)"
  cp -a "${CUPSD_CONF}" "${BACKUP}"
  if grep -qE '^[[:space:]]*JobKillDelay[[:space:]]+' "${CUPSD_CONF}"; then
    sed -i -E 's/^[[:space:]]*JobKillDelay[[:space:]]+.*/JobKillDelay 15/' "${CUPSD_CONF}"
  else
    printf '\n# Faster cleanup of canceled/stuck USB printer backends (default 300s)\nJobKillDelay 15\n' >> "${CUPSD_CONF}"
  fi
  if cupsd -t >/dev/null 2>&1; then
    echo "cupsd.conf syntax OK (backup at ${BACKUP})"
  else
    echo "Error: cupsd.conf validation failed; restoring backup ${BACKUP}" >&2
    cp -a "${BACKUP}" "${CUPSD_CONF}"
    exit 1
  fi
else
  echo "Warning: ${CUPSD_CONF} not found; skipping JobKillDelay tuning."
fi

echo "[4/4] Restarting cups.service and verifying passwordless helper..."
systemctl restart cups.service
sleep 1
systemctl is-active cups.service
su -s /bin/bash -c "sudo -n ${HELPER_PATH} check-helper" "${TARGET_USER}"
echo "Done! Printer self-healing helper and CUPS JobKillDelay=15 are active."
