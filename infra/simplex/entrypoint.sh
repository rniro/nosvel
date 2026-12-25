#!/bin/sh
set -e
# SimpleX CLI binds its WebSocket API to 127.0.0.1 only. Expose it to the
# compose network via a tiny TCP forwarder while keeping simplex as PID 1.
socat TCP-LISTEN:5226,bind=0.0.0.0,reuseaddr,fork TCP:127.0.0.1:5225 &
exec simplex-chat "$@"
