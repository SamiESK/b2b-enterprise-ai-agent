#!/bin/bash
# Rollback of enable-edge.sh: stop taking public traffic (DNS goes back to the
# old stack). The API, GoTrue and Postgres keep running.
. /opt/quickmind/stack/bin/common.sh
rm -f "$DATA/edge-enabled"
dc --profile edge stop caddy
log "caddy stopped"
