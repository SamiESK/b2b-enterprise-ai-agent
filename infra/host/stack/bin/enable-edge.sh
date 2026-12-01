#!/bin/bash
# Cutover: start Caddy, which takes public traffic and gets the certificate.
# Run ONLY once the domain's DNS A record points at this host — before that,
# Let's Encrypt cannot reach it and Caddy backs off for hours.
. /opt/quickmind/stack/bin/common.sh
touch "$DATA/edge-enabled"
"$STACK/bin/deploy.sh"
