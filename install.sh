#!/usr/bin/env bash
set -euo pipefail

UUID="cinnamon-clipboard-history@tylerlmelton"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.local/share/cinnamon/applets/${UUID}"

mkdir -p "${HOME}/.local/share/cinnamon/applets"

if [ -L "${TARGET_DIR}" ] || [ -d "${TARGET_DIR}" ]; then
    echo "Removing existing ${TARGET_DIR}..."
    rm -rf "${TARGET_DIR}"
fi

ln -s "${SCRIPT_DIR}/${UUID}" "${TARGET_DIR}"
echo "Installed symlink: ${TARGET_DIR} -> ${SCRIPT_DIR}/${UUID}"
echo ""
echo "Next steps:"
echo "  1. Open System Settings -> Applets"
echo "  2. Find 'Clipboard History' and click '+' to add it to your panel"
echo "  3. Press Super+Shift+V (configurable in Applet Settings) to open it"
