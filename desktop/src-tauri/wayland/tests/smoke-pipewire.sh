#!/bin/sh
set -eu

crate=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/screeninvite-smoke.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

cc -Wall -Wextra -Werror "$crate/tests/pipewire-frame-fixture.c" -o "$scratch/producer" \
  $(pkg-config --cflags --libs libpipewire-0.3)
cargo test --locked --manifest-path "$crate/Cargo.toml" --features native-capture --no-run

export XDG_RUNTIME_DIR="$scratch/runtime"
export XDG_CONFIG_HOME="$scratch/config"
export XDG_STATE_HOME="$scratch/state"
export PIPEWIRE_REMOTE=pipewire-0
export SCREENINVITE_PIPEWIRE_FIXTURE="$scratch/producer"
export SCREENINVITE_PIPEWIRE_TEST_SOCKET="$XDG_RUNTIME_DIR/pipewire-0"
mkdir -m 0700 "$XDG_RUNTIME_DIR"

dbus-run-session -- sh -eu -c '
  unset WAYLAND_DISPLAY DISPLAY PULSE_SERVER
  export SCREENINVITE_TEST_PRIVATE_DBUS=1
  pipewire >"$XDG_RUNTIME_DIR/pipewire.log" 2>&1 &
  server=$!
  manager=""
  finish() {
    if [ -n "$manager" ]; then
      kill "$manager" 2>/dev/null || true
      wait "$manager" || true
    fi
    kill "$server" 2>/dev/null || true
    wait "$server" || true
  }
  trap finish EXIT

  attempt=0
  while [ ! -S "$SCREENINVITE_PIPEWIRE_TEST_SOCKET" ]; do
    attempt=$((attempt + 1))
    if [ "$attempt" -gt 60 ]; then
      cat "$XDG_RUNTIME_DIR/pipewire.log"
      exit 1
    fi
    sleep 0.1
  done

  wireplumber >"$XDG_RUNTIME_DIR/wireplumber.log" 2>&1 &
  manager=$!
  sleep 1
  if ! cargo test --locked --manifest-path "$1" --features native-capture \
      captures_exact_fixture_and_revokes -- --ignored --nocapture; then
    cat "$XDG_RUNTIME_DIR/pipewire.log" "$XDG_RUNTIME_DIR/wireplumber.log"
    exit 1
  fi
' sh "$crate/Cargo.toml"
