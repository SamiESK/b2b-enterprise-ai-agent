#!/bin/bash
. /opt/quickmind/stack/bin/common.sh
rm -f "$DATA/edge-enabled"
dc --profile edge stop caddy
log "caddy stopped"
