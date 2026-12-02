#!/bin/bash
. /opt/quickmind/stack/bin/common.sh
touch "$DATA/edge-enabled"
"$STACK/bin/deploy.sh"
