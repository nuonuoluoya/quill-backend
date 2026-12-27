#!/usr/bin/env bash
# The archive stays on the host. Only the isolated container reads its content.
set -euo pipefail
umask 077
if [[ $# != 3 || ! $2 =~ ^[0-9a-f]{64}$ || ! $3 =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo 'usage: bash run-englishpod-pilot.sh ep4.tar expected_sha256 local_image_id' >&2
  exit 2
fi
EP4_MODE=${EP4_MODE:-sample}
cpus=1
case "$EP4_MODE" in
  sample) deadline=240 ;;
  all) deadline=900 ;;
  concurrent) deadline=300; cpus=2 ;;
  *) echo "EP4_MODE must be sample, all or concurrent" >&2; exit 2 ;;
esac
archive=$1
digest=$2
image=$3
script=$(realpath "$(dirname "$0")/englishpod-pilot.mjs")
pg_image=postgres@sha256:efedf3595f1d6f415c08568ba171029bf54052e754cc9f030e3f2412b21f3d67
[[ -f $archive && ! -L $archive && -f $script && ! -L $script ]]
[[ $(sha256sum < "$archive" | cut -d' ' -f1) == "$digest" ]]
[[ $(docker image inspect "$image" --format '{{.Config.User}}') == node ]]
[[ $(docker image inspect "$image" --format '{{index .Config.Labels "site.codingluke.quill.role"}}') == ep4-pilot ]]
[[ $(awk '/MemAvailable:/{print $2}' /proc/meminfo) -gt 1048576 ]]
docker image inspect "$pg_image" > /dev/null
tag=quill-ep4-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
EP4_PASSWORD=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
pg=
finish() {
  if [[ $(docker inspect "$tag-api" --format '{{index .Config.Labels "site.codingluke.quill.run"}}' 2>/dev/null) == "$tag" ]]; then
    docker stop -t 10 "$tag-api" >/dev/null
  fi
  if [[ $pg =~ ^[a-f0-9]{64}$ ]] &&
      [[ $(docker inspect "$pg" --format '{{index .Config.Labels "site.codingluke.quill.run"}}' 2>/dev/null) == "$tag" ]]; then
    docker stop -t 10 "$pg" >/dev/null
  fi
}
trap finish EXIT
trap 'exit 130' INT TERM HUP
flags=(--rm --pull=never --security-opt no-new-privileges --pids-limit 96 --label "site.codingluke.quill.run=$tag")
pg=$(POSTGRES_PASSWORD=$EP4_PASSWORD docker run -d "${flags[@]}" --name "$tag-pg" \
  --network none --memory 256m --cpus .5 --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --tmpfs /var/run/postgresql:rw,nosuid,size=4m --tmpfs /var/lib/postgresql/data:rw,nosuid,size=128m \
  -e POSTGRES_DB=ep4_pilot -e POSTGRES_USER=ep4_owner -e POSTGRES_PASSWORD \
  "$pg_image" postgres -c listen_addresses=127.0.0.1 -c shared_buffers=16MB -c max_connections=20)
for _ in {1..40}; do
  if docker exec "$pg" pg_isready -q -h 127.0.0.1 -U ep4_owner -d ep4_pilot; then break; fi
  sleep 1
done
docker exec "$pg" pg_isready -q -h 127.0.0.1 -U ep4_owner -d ep4_pilot
[[ $(docker inspect "$pg" --format '{{.HostConfig.NetworkMode}}') == none ]]
# Deliver the verifier and package on stdin. No host mounts or published ports.
size=$(stat -c%s "$script")
{ cat "$script"; cat "$archive"; } | EP4_PASSWORD=$EP4_PASSWORD timeout "$deadline" docker run -i "${flags[@]}" \
  --name "$tag-api" --network "container:$pg" --read-only --cap-drop ALL --cpus "$cpus" --memory 512m \
  --tmpfs /tmp:rw,nosuid,noexec,nodev,size=96m,mode=1777 -e NODE_ENV=staging -e EP4_PASSWORD -e EP4_MODE="$EP4_MODE" \
  -e SCRIPT_SIZE="$size" "$image" sh -eu -c '
    umask 077
    mkdir /tmp/ep4
    head -c "$SCRIPT_SIZE" >/tmp/pilot.mjs
    tar --no-same-owner -xf - -C /tmp/ep4
    exec node /tmp/pilot.mjs
  '
