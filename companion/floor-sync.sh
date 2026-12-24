#!/usr/bin/env sh
# Convenience wrapper for the PixelOffice floor-sync companion (Linux/macOS).
# Honors all FLOOR_SYNC_* env vars (they are inherited by the exec'd node
# process); just runs the Node script next to it.
#
#   FLOOR_SYNC_SERVER=https://office.example ./floor-sync.sh
# Type the one-time pairing code at the prompt.
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$DIR/floor-sync.mjs" "$@"
