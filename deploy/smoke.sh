#!/bin/sh
# Start check for a built image: run it on an empty data volume and wait for /healthz to answer
# with the expected version. Tests run against the source tree; this catches what only the image
# can get wrong (files or packages the runtime stage does not copy). Usage: smoke.sh IMAGE [VERSION]
set -eu
image=$1
want=${2:-}
name=lamplighter-smoke-$$
docker run -d --name "$name" -p 127.0.0.1::8080 "$image" >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
port=$(docker port "$name" 8080/tcp | head -n1 | sed 's/.*://')
i=0
while [ $i -lt 60 ]; do
  if body=$(curl -fsS "http://127.0.0.1:$port/healthz" 2>/dev/null); then
    if [ -n "$want" ] && ! echo "$body" | grep -q "\"version\":\"$want\""; then
      echo "smoke: /healthz answered $body, expected version $want" >&2
      exit 1
    fi
    echo "smoke: $image is up: $body"
    exit 0
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$name")" != true ]; then break; fi
  i=$((i + 1))
  sleep 1
done
echo "smoke: $image did not answer /healthz; its log:" >&2
docker logs "$name" 2>&1 | tail -40 >&2
exit 1
