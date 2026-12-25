#!/usr/bin/env bash
# Standalone single-office Docker release tool. Never run two writers during
# a rollout. The separately managed Podman Compose stack has its own procedure.
set -euo pipefail
umask 077

ACTIVE=pixeloffice-app
PREVIOUS=pixeloffice-app.previous
FAILED=pixeloffice-app.failed
READY_URL=http://127.0.0.1:2567/api/ready
LOCK="${PIXEL_OFFICE_DEPLOY_LOCK:-/var/lock/pixeloffice/deploy.lock}"
pending_id=""
scratch=""
gate_dir=""
gate_tmp=""
capability_tmp=""
gate_armed=0
GATE_TARGET=/run/pixeloffice-admission
GATE_FILE="$GATE_TARGET/open"

die() { printf 'Release refused: %s\n' "$1" >&2; exit 1; }
usage() { die "Usage: $0 deploy djdiptayan/pixeloffice@sha256:<digest> ENV_FILE --confirm-compatible RECEIPT | rollback --confirm-compatible RECEIPT"; }
valid_id() { [[ "$1" =~ ^[a-f0-9]{64}$ ]]; }
valid_image_id() { [[ "$1" =~ ^sha256:[a-f0-9]{64}$ ]]; }
valid_ref() { [[ "$1" =~ ^djdiptayan/pixeloffice@sha256:[a-f0-9]{64}$ ]]; }

# Bound read-only engine operations independently of the readiness socket.
# Do not time out mutating engine requests and assume the mutation was undone.
engine_read() { timeout 5s docker "$@"; }

# Return false for genuinely absent names, not engine failures.
exists() {
  local names
  names="$(engine_read ps -a --filter "name=^/$1$" --format '{{.Names}}')" || die "Cannot enumerate the local Docker engine."
  [[ -z "$names" || "$names" == "$1" ]] || die "Unexpected container listing; inspect manually."
  [[ "$names" == "$1" ]]
}
container_field() { engine_read container inspect --format "$2" "$1"; }
image_id() { engine_read image inspect --format '{{.Id}}' "$1"; }
exact_port() {
  local mapping
  mapping="$(engine_read port "$1" 2567/tcp)" || return 1
  [[ "$mapping" == "127.0.0.1:2567" ]]
}
probe() {
  local code
  code="$(curl --noproxy '*' --silent --max-time 2 --output /dev/null --write-out '%{http_code}' "$READY_URL")" || return 1
  [[ "$code" == 200 ]]
}
probe_gate_closed() {
  local status
  status="$(curl --noproxy '*' --silent --max-time 2 --output "$scratch/gate-response" \
    --write-out '%{http_code}' http://127.0.0.1:2567/api/auth/config)" || return 1
  [[ "$status" == 503 && "$(cat "$scratch/gate-response")" == '{"error":"Office temporarily unavailable.","code":"office_maintenance"}' ]]
}
# The final successful probe must be an actually admitted auth-config response,
# not merely a live process or a still-closed maintenance marker.
probe_gate_open() {
  local status
  status="$(curl --noproxy '*' --silent --max-time 2 --output "$scratch/gate-response" \
    --write-out '%{http_code}' http://127.0.0.1:2567/api/auth/config)" || return 1
  [[ "$status" == 200 ]] && grep -Fq '"authRequired":true' "$scratch/gate-response"
}
# A candidate must use the exact read-only mounted gate managed by this
# operator, not a writable marker or a different deployment's permit.
has_gate() {
  local configured binding
  configured="$(container_field "$1" '{{range .Config.Env}}{{if ge (len .) 27}}{{if eq (slice . 0 27) "OFFICE_ADMISSION_GATE_FILE="}}{{println .}}{{end}}{{end}}{{end}}')" || return 1
  binding="$(container_field "$1" '{{range .Mounts}}{{if eq .Destination "/run/pixeloffice-admission"}}{{.Type}} {{.Source}} {{.RW}}{{end}}{{end}}')" || return 1
  [[ "$configured" == "OFFICE_ADMISSION_GATE_FILE=$GATE_FILE" &&
     "$binding" == "bind $gate_dir false" ]]
}
# A digest, profile and read-only mount alone do not establish that the
# retained executable respects the marker. Persist independent evidence from
# this launcher's network-disabled preflight AND the actual closed HTTP probe
# on the exact newly created container. Bind it to the marker directory's
# identity so path replacement cannot silently reuse previous evidence.
capability_dir_ok() {
  [[ -d "$lock_dir/gate-capabilities" && ! -L "$lock_dir/gate-capabilities" &&
     -O "$lock_dir/gate-capabilities" &&
     "$(stat -c %a "$lock_dir/gate-capabilities")" == 700 ]]
}
capability_body() {
  local id="$1" pinned_ref="$2" image="$3" gate_identity
  gate_identity="$(stat -c '%d:%i' -- "$gate_dir")" || return 1
  printf 'PIXEL_OFFICE_ADMISSION_GATE_V1\ncontainer=%s\nref=%s\nimage=%s\ngate=%s\n' \
    "$id" "$pinned_ref" "$image" "$gate_identity"
}
record_gate_capability() {
  local id="$1" pinned_ref="$2" image="$3" record
  if [[ ! -e "$lock_dir/gate-capabilities" ]]; then mkdir -m 0700 -- "$lock_dir/gate-capabilities"; fi
  capability_dir_ok || die "Invalid private gate capability directory."
  record="$lock_dir/gate-capabilities/$id"
  [[ ! -e "$record" && ! -L "$record" ]] || die "Unexpected existing gate capability record."
  capability_tmp="$(mktemp "$lock_dir/gate-capabilities/.pending.XXXXXXXX")"
  capability_body "$id" "$pinned_ref" "$image" >"$capability_tmp" ||
    die "Could not record the exact admission gate capability."
  chmod 0600 "$capability_tmp"
  mv -- "$capability_tmp" "$record" || die "Could not preserve verified admission capability."
  capability_tmp=""
}
has_gate_capability() {
  local id="$1" pinned_ref="$2" image="$3" record expected
  capability_dir_ok || return 1
  record="$lock_dir/gate-capabilities/$id"
  [[ -f "$record" && ! -L "$record" && -O "$record" &&
     "$(stat -c %a "$record")" == 600 && "$(stat -c %s "$record")" -le 1024 ]] || return 1
  expected="$(capability_body "$id" "$pinned_ref" "$image")" || return 1
  cmp -s -- "$record" <(printf '%s\n' "$expected")
}
close_gate() {
  gate_armed=1
  rm -f -- "$gate_dir/open" || die "Could not close admission before switching releases."
}
open_gate() {
  gate_tmp="$(mktemp "$gate_dir/.permit.XXXXXXXX")"
  printf 'open\n' >"$gate_tmp"
  chmod 0444 "$gate_tmp"
  mv -f -- "$gate_tmp" "$gate_dir/open" || die "Could not open verified admission."
  gate_tmp=""
}

# Do not source arbitrary operator input or treat a switch as evidence of a
# migration. Require a private, bounded receipt tied to the actual operation,
# current image and exact immutable target, and retain its audit references.
audit_receipt() {
  local target="$1" source="$2" record
  local -a fields
  mapfile -t fields <"$scratch/compatibility.receipt"
  [[ "${#fields[@]}" == 5 ]] || die "Compatibility receipt must contain the five documented fields."
  [[ "${fields[0]}" == "operation=$action" && "${fields[1]}" == "target=$target" &&
     "${fields[2]}" == "source_image_id=$source" &&
     "${fields[3]}" =~ ^backup_ref=[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$ &&
     "${fields[4]}" =~ ^schema_review_ref=[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$ ]] ||
    die "Compatibility receipt does not match operation, images or required audit references."
  if [[ ! -e "$lock_dir/receipts" ]]; then mkdir -m 0700 -- "$lock_dir/receipts"; fi
  [[ -d "$lock_dir/receipts" && ! -L "$lock_dir/receipts" && -O "$lock_dir/receipts" &&
    "$(stat -c %a "$lock_dir/receipts")" == 700 ]] || die "Invalid private compatibility receipt directory."
  record="$(mktemp "$lock_dir/receipts/compatibility.XXXXXXXX")"
  cp -- "$scratch/compatibility.receipt" "$record"
}

stop_and_verify() {
  docker update --restart=no "$1" >/dev/null || die "Could not disable container restart policy."
  local state
  state="$(container_field "$1" '{{.State.Running}}')" || die "Cannot determine container state."
  case "$state" in
    true) docker stop --time=30 "$1" >/dev/null || die "Could not stop the container cleanly." ;;
    false) ;;
    *) die "Unexpected container state." ;;
  esac
  [[ "$(container_field "$1" '{{.State.Running}}')" == false ]] || die "Previous container is not proven stopped."
}
# Recheck the exact running container after changing restart policy and after
# opening its marker. A successful Docker update alone never proves liveness.
exact_running() {
  local id="$1" pinned_ref="$2" image="$3"
  [[ "$(container_field "$id" '{{.State.Running}}')" == true &&
     "$(container_field "$id" '{{.Config.Image}}')" == "$pinned_ref" &&
     "$(container_field "$id" '{{.Image}}')" == "$image" ]] &&
    exact_port "$id" && has_gate "$id"
}
publish_verified_gate() {
  local id="$1" pinned_ref="$2" image="$3"
  exact_running "$id" "$pinned_ref" "$image" && probe && probe_gate_closed &&
    exact_running "$id" "$pinned_ref" "$image" ||
    die "Candidate no longer proves readiness and closed admission before opening."
  open_gate
  probe_gate_open && probe && exact_running "$id" "$pinned_ref" "$image" ||
    die "Candidate did not demonstrate live enterprise admission and readiness after opening."
}
wait_ready() {
  local id="$1" image="$2" i deadline=$((SECONDS+60))
  for ((i=0; i<20 && SECONDS<deadline; i++)); do
    [[ "$(container_field "$id" '{{.State.Running}}')" == true ]] || return 1
    [[ "$(container_field "$id" '{{.Image}}')" == "$image" ]] || return 1
    exact_port "$id" || return 1
    if probe; then
      # A probe must correspond to the same live, pinned container.
      [[ "$(container_field "$id" '{{.State.Running}}')" == true &&
         "$(container_field "$id" '{{.Image}}')" == "$image" ]] && return 0
      return 1
    fi
    ((i == 19)) || sleep 2
  done
  return 1
}
finish() {
  local rc=$? id="$pending_id"
  trap - EXIT
  if ((rc != 0)); then
    if ((gate_armed)); then
      rm -f -- "$gate_dir/open" || printf 'Cannot confirm closed admission. Keep proxy traffic disabled.\n' >&2
    fi
    # cidfile survives a failed or interrupted docker run. Only touch the
    # exact container ID created by this invocation, never a reusable name.
    if [[ -z "$id" && -n "$scratch" && -r "$scratch/cid" ]]; then
      id="$(cat "$scratch/cid")"
    fi
    if valid_id "$id"; then
      docker update --restart=no "$id" >/dev/null 2>&1 || true
      if ! docker stop --time=30 "$id" >/dev/null 2>&1; then
        printf 'Could not stop the candidate. Verify its state before any recovery.\n' >&2
      fi
    fi
    printf 'No automatic rollback. Inspect container states; retain the predecessor for explicit compatible recovery.\n' >&2
  fi
  if [[ -n "$scratch" ]]; then
    rm -f -- "$scratch/cid" "$scratch/release.env" "$scratch/compatibility.receipt" "$scratch/gate-response"
    rmdir -- "$scratch" || true
  fi
  if [[ -n "$gate_tmp" ]]; then rm -f -- "$gate_tmp"; fi
  if [[ -n "$capability_tmp" ]]; then rm -f -- "$capability_tmp"; fi
  exit "$rc"
}

[[ $# -gt 0 ]] || usage
action="$1"
case "$action" in
  deploy)
    [[ $# == 5 && "$4" == --confirm-compatible ]] || usage
    ref="$2"
    env_file="$3"
    receipt="$5"
    valid_ref "$ref" || die "Supply the immutable repository digest, not a tag."
    [[ -f "$env_file" && -r "$env_file" ]] || die "Supply a readable, private deployment env file."
    ;;
  rollback)
    [[ $# == 3 && "$2" == --confirm-compatible ]] || usage
    receipt="$3"
    ;;
  *) usage ;;
esac

[[ -f "$receipt" && -r "$receipt" && "$(stat -c %s "$receipt")" -le 4096 ]] ||
  die "Supply a readable bounded compatibility receipt with backup and schema-review references."

# One lock for this fixed container/port on the host. All operators of this
# standalone office must use the same path. Do not bypass an active lock.
lock_dir="$(dirname -- "$LOCK")"
[[ -d "$lock_dir" && ! -L "$lock_dir" && -O "$lock_dir" &&
   "$(stat -c %a "$lock_dir")" == 700 && ! -L "$LOCK" ]] ||
  die "Provision a private, operator-owned 0700 lock directory; do not use symlinks."
exec 9>>"$LOCK" || die "Cannot open deployment lock."
flock -n 9 || die "Another deployment or rollback owns the lock."
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Never act on a remote daemon accidentally selected by environment/context.
if [[ -n "${DOCKER_HOST:-}" && "$DOCKER_HOST" != unix://* ]]; then
  die "Select the authorized local Unix-socket Docker engine."
fi
daemon="$(engine_read context inspect --format '{{.Endpoints.docker.Host}}')" || die "Cannot verify the Docker context."
[[ "$daemon" == unix://* ]] || die "Select the authorized local Unix-socket Docker context."
engine_read info --format '{{.ServerVersion}}' >/dev/null || die "Local Docker engine is unavailable."

# The bind mount's child directory is traversable by the unprivileged app
# inside Docker; its parent remains operator-private on the host.
lock_dir="$(realpath -- "$lock_dir")"
gate_dir="$lock_dir/admission"
[[ "$gate_dir" != *","* && "$gate_dir" != *$'\n'* ]] || die "Invalid gate mount directory."
if [[ ! -e "$gate_dir" ]]; then
  # A missing previously mounted directory is not an invitation to replace
  # its inode and accidentally leave a stale permit in a retained container.
  if exists "$PREVIOUS"; then die "Retained deployment admission directory is missing."; fi
  if exists "$ACTIVE"; then
    prior_gate="$(container_field "$ACTIVE" '{{range .Config.Env}}{{if ge (len .) 27}}{{if eq (slice . 0 27) "OFFICE_ADMISSION_GATE_FILE="}}{{println .}}{{end}}{{end}}{{end}}')" ||
      die "Cannot verify existing admission configuration."
    [[ -z "$prior_gate" ]] || die "Existing deployment admission directory is missing."
  fi
  mkdir -m 0755 -- "$gate_dir"
fi
[[ -d "$gate_dir" && ! -L "$gate_dir" && -O "$gate_dir" &&
   "$(stat -c %a "$gate_dir")" == 755 ]] || die "Invalid operator-owned admission directory."
scratch="$(mktemp -d)"
cp -- "$receipt" "$scratch/compatibility.receipt"
[[ "$(stat -c %s "$scratch/compatibility.receipt")" -le 4096 ]] || die "Compatibility receipt changed during snapshot."

if [[ "$action" == deploy ]]; then
  if exists "$PREVIOUS"; then die "A retained predecessor exists. Archive it explicitly before another release."; fi
  if exists "$FAILED"; then die "A retained failed container exists. Archive it explicitly before another release."; fi

  # Use the same private env snapshot for preflight and actual launch even if
  # an operator edits the source file while the image is being pulled.
  cp -- "$env_file" "$scratch/release.env"
  env_file="$scratch/release.env"

  # Pull the immutable ref and check the candidate's config without opening
  # sockets or accessing its databases, providers, or the running office.
  docker pull "$ref" >/dev/null || die "Could not pull the immutable release."
  candidate_image="$(image_id "$ref")" || die "Cannot inspect the pulled release."
  valid_image_id "$candidate_image" || die "Invalid pulled image ID."
  preflight_output="$(docker run --rm --network none --env-file "$env_file" -e PORT=2567 \
    --entrypoint node "$candidate_image" --require tsx/cjs server/src/scripts/deployment-preflight.ts)" ||
    die "Candidate configuration preflight failed; the current office was not stopped."
  grep -Fxq PIXEL_OFFICE_ADMISSION_GATE_V1 <<<"$preflight_output" ||
    die "Candidate preflight does not certify admission-marker support."

  old_id=""
  source_image=none
  if exists "$ACTIVE"; then
    old_id="$(container_field "$ACTIVE" '{{.Id}}')" || die "Cannot identify the existing container."
    valid_id "$old_id" || die "Invalid predecessor container ID."
    [[ "$(container_field "$old_id" '{{.State.Running}}')" == true ]] &&
      exact_port "$old_id" && probe ||
      die "Existing office is not proven ready on the expected private port. Recover it first."
    source_image="$(container_field "$old_id" '{{.Image}}')" || die "Cannot inspect existing release identity."
    valid_image_id "$source_image" || die "Invalid existing release image ID."
  fi
  audit_receipt "$ref" "$source_image"
  close_gate
  if [[ -n "$old_id" ]]; then
    stop_and_verify "$old_id"
    docker rename "$old_id" "$PREVIOUS" || die "Could not preserve predecessor; no replacement was started."
  fi

  docker run -d --cidfile "$scratch/cid" --name "$ACTIVE" --restart=no \
    --env-file "$env_file" -e PORT=2567 -e "OFFICE_ADMISSION_GATE_FILE=$GATE_FILE" \
    --mount "type=bind,source=$gate_dir,target=$GATE_TARGET,readonly" \
    -p 127.0.0.1:2567:2567 "$ref" >/dev/null ||
    die "Candidate launch failed."
  pending_id="$(cat "$scratch/cid")"
  valid_id "$pending_id" || die "Invalid candidate container ID."
  [[ "$(container_field "$ACTIVE" '{{.Id}}')" == "$pending_id" ]] || die "Candidate name does not match its created ID."
  has_gate "$pending_id" || die "Candidate is not attached to the exact protected admission marker."
  wait_ready "$pending_id" "$candidate_image" || die "Candidate did not become ready with the expected image."
  probe_gate_closed || die "Candidate did not demonstrate the closed admission gate."
  [[ "$(container_field "$pending_id" '{{.Config.Image}}')" == "$ref" ]] &&
    [[ "$(container_field "$pending_id" '{{.Image}}')" == "$candidate_image" ]] &&
    [[ "$(container_field "$pending_id" '{{.State.Running}}')" == true ]] &&
    has_gate "$pending_id" || die "Candidate identity changed during admission verification."
  record_gate_capability "$pending_id" "$ref" "$candidate_image"
  docker update --restart=unless-stopped "$pending_id" >/dev/null || die "Could not enable restart policy."
  publish_verified_gate "$pending_id" "$ref" "$candidate_image"
  pending_id=""
  printf 'Verified immutable release %s is ready. Predecessor retained if present.\n' "$ref"
else
  exists "$PREVIOUS" || die "No retained predecessor."
  if exists "$FAILED"; then die "A retained failed container already exists; archive it explicitly before recovery."; fi
  previous_id="$(container_field "$PREVIOUS" '{{.Id}}')" || die "Cannot inspect predecessor."
  valid_id "$previous_id" || die "Invalid predecessor container ID."
  [[ "$(container_field "$previous_id" '{{.State.Running}}')" == false ]] || die "Predecessor is unexpectedly running."
  previous_ref="$(container_field "$previous_id" '{{.Config.Image}}')" || die "Cannot verify predecessor release."
  valid_ref "$previous_ref" || die "Predecessor was not digest-pinned. Recover manually with a verified compatible release."
  previous_profile="$(container_field "$previous_id" '{{range .Config.Env}}{{if ge (len .) 26}}{{if eq (slice . 0 26) "OFFICE_DEPLOYMENT_PROFILE="}}{{println .}}{{end}}{{end}}{{end}}')" ||
    die "Cannot verify predecessor deployment profile."
  [[ "$previous_profile" == OFFICE_DEPLOYMENT_PROFILE=enterprise ]] || die "Predecessor was not explicitly enterprise-profiled. Recover manually without opening staff access."
  previous_image="$(image_id "$previous_ref")" || die "Predecessor image is unavailable locally."
  valid_image_id "$previous_image" || die "Invalid predecessor image ID."
  [[ "$(container_field "$previous_id" '{{.Image}}')" == "$previous_image" ]] || die "Retained container image differs from its immutable reference."
  has_gate "$previous_id" || die "Retained predecessor does not use this protected admission marker. Recover manually."
  has_gate_capability "$previous_id" "$previous_ref" "$previous_image" ||
    die "Retained predecessor has no exact verified admission capability record. Recover manually without opening staff access."

  active_id=""
  source_image=none
  if exists "$ACTIVE"; then
    active_id="$(container_field "$ACTIVE" '{{.Id}}')" || die "Cannot identify current candidate."
    valid_id "$active_id" || die "Invalid current container ID."
    source_image="$(container_field "$active_id" '{{.Image}}')" || die "Cannot verify current candidate image."
    valid_image_id "$source_image" || die "Invalid current candidate image ID."
  fi
  audit_receipt "$previous_ref" "$source_image"
  close_gate
  if [[ -n "$active_id" ]]; then
    stop_and_verify "$active_id"
    docker rename "$active_id" "$FAILED" || die "Cannot preserve failed candidate."
  fi
  docker rename "$previous_id" "$ACTIVE" || die "Cannot restore predecessor name."
  pending_id="$previous_id"
  docker start "$previous_id" >/dev/null || die "Predecessor did not start."
  wait_ready "$previous_id" "$previous_image" || die "Explicit rollback failed readiness."
  probe_gate_closed || die "Restored predecessor did not demonstrate the closed admission gate."
  docker update --restart=unless-stopped "$previous_id" >/dev/null || die "Could not enable rollback restart policy."
  publish_verified_gate "$previous_id" "$previous_ref" "$previous_image"
  pending_id=""
  printf 'Verified compatible rollback to %s is ready. Failed candidate retained if present.\n' "$previous_ref"
fi
