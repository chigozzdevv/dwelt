# Yaci devnet lifecycle for `just test` and `just dev`.
#
# Starts a throwaway devnet, waits until its Blockfrost-compatible API is
# serving, runs the integration test against it, then ALWAYS tears it down —
# the whole round-trip from a single `just test`, with no `just dev` first.
#
# Reports a skip when yaci-devkit is not installed.
#
# Set CARDANO_INIT_REQUIRE_DEVNET=1 to turn every graceful skip into a hard
# failure. The end-to-end CI smoke test uses this so a green run proves the
# devnet actually came up and the seam ran — never a vacuous skip.
#
# Invoked via `sh scripts/devnet-test.sh` (no exec bit; see the interface
# contract). Yaci DevKit supports Linux x64 and macOS arm64 (not Windows).
set -eu

API_URL="http://localhost:8080/api/v1/"
ADMIN_URL="http://localhost:10000"
LOG=".yaci-devnet.log"
LOCK=".yaci-devnet.lock"
# Written by the npm `yaci-devkit` wrapper; a later `yaci-devkit` run kills the
# PID it names.
YACI_PIDFILE="$HOME/.yaci-cli/yaci-cli.pid"

mode=test
if [ "${1:-}" = "--dev" ]; then
  mode=dev
  shift
fi

if ! command -v yaci-devkit >/dev/null 2>&1; then
  if [ "$mode" = dev ] || [ -n "${CARDANO_INIT_REQUIRE_DEVNET:-}" ]; then
    echo "✗ This command requires yaci-devkit."
    echo "  Install it: npm install -g @bloxbean/yaci-devkit@0.12.0"
    exit 1
  fi
  echo "• Devnet integration skipped because yaci-devkit is not installed."
  echo "  Install it for the full integration test:"
  echo "  npm install -g @bloxbean/yaci-devkit@0.12.0"
  exit 0
fi

if ! mkdir "$LOCK"; then
  echo "Another devnet command is active in this workspace. Stop it before starting a new one." >&2
  exit 1
fi
DEVNET_PID=""
published=false

# Is any of these PIDs (or `-PGID` process groups) still alive?
any_alive() {
  for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done
  return 1
}

# The process tree under a PID, as it is right now.
process_tree() {
  ps -A -o pid= -o ppid= | awk -v root="$1" '
    { parent[$1] = $2 }
    END {
      if (!(root in parent)) exit
      keep[root] = 1
      do { n = 0; for (p in parent) if (!(p in keep) && (parent[p] in keep)) { keep[p] = 1; n++ } } while (n)
      for (p in keep) print p
    }'
}

# Stop the whole devnet. The npm CLI has no `down` command, and killing just
# the `yaci-devkit` wrapper orphans the `yaci-cli` it spawned, which keeps
# running (and restarts the node it supervises). The devnet normally runs in
# its own process group (see below): the wrapper, yaci-cli and every component
# (cardano-node, submit-api, ogmios, yaci-store). Signal the group, give it
# 15s to shut down, then force it. Without a group of its own, fall back to
# the process tree rooted at the wrapper we started.
# Upstream: https://github.com/bloxbean/yaci-devkit/issues/220
stop_devnet() {
  [ -n "$DEVNET_PID" ] || return 0
  if kill -0 "-$DEVNET_PID" 2>/dev/null; then
    set -- "-$DEVNET_PID"
  else
    # shellcheck disable=SC2046 # one PID per word
    set -- $(process_tree "$DEVNET_PID")
  fi
  [ "$#" -gt 0 ] || return 0
  kill -TERM "$@" 2>/dev/null || true
  waited=0
  while any_alive "$@" && [ "$waited" -lt 15 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if any_alive "$@"; then
    kill -KILL "$@" 2>/dev/null || true
  fi
  if [ -n "$owned_cli_pid" ] && [ -f "$YACI_PIDFILE" ] &&
    [ "$(cat "$YACI_PIDFILE")" = "$owned_cli_pid" ]; then
    rm -f "$YACI_PIDFILE"
  fi
}

owned_cli_pid=""

# The exit status: the script's own, or the signal's 128+n (a trap's `$?` is
# the interrupted command's, so Ctrl-C would otherwise exit 0).
teardown() {
  status=${1:-$?}
  trap - EXIT INT TERM # run once, even when a signal's exit re-fires EXIT
  if [ -n "$DEVNET_PID" ] && [ "$status" -ne 0 ] && [ "$status" -lt 128 ]; then
    echo "Recent devnet log:"
    tail -n 80 "$LOG" 2>/dev/null | awk '!/Payment Key|Staking Key|[Mm]nemonic|[Ss]eed phrase|Txn Cbor/'
  fi
  if [ -n "$DEVNET_PID" ]; then
    # Identify our CLI while the group is still alive.
    if [ -f "$YACI_PIDFILE" ]; then
      candidate="$(cat "$YACI_PIDFILE")"
      case "$candidate" in
        ''|*[!0-9]*) ;;
        *) if [ "$(ps -p "$candidate" -o pgid= 2>/dev/null | tr -d ' ')" = "$DEVNET_PID" ]; then
             owned_cli_pid="$candidate"
           fi ;;
      esac
    fi
    echo "Tearing down the devnet ..."
    stop_devnet
  fi
  if [ "$published" = true ]; then
    node scripts/set-env.mjs --clear || status=1
  fi
  rmdir "$LOCK"
  exit "$status"
}
trap teardown EXIT
trap 'teardown 130' INT
trap 'teardown 143' TERM

# The upstream wrapper can terminate whatever is named by its global PID file.
# Refuse an existing live process or bound endpoint before launching it.
node --input-type=module - "$YACI_PIDFILE" <<'JS'
import { readFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";

const pidFile = process.argv[2];
try {
  for (const port of [1337, 3001, 8080, 8090, 10000]) {
    await new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(port, () => server.close(resolve));
    });
  }
  let pid;
  try {
    pid = Number(readFileSync(pidFile, "utf8").trim());
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      throw new Error(`The Yaci PID file refers to a live process (${pid}). Stop the existing devnet before continuing.`);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  if (pid !== undefined) unlinkSync(pidFile);
} catch (error) {
  console.error(`Cannot start Yaci DevKit: ${error.message}`);
  process.exitCode = 1;
}
JS

export YACI_CLI_HOME="${YACI_CLI_HOME:-$PWD/.yaci-runtime}"
echo "Starting Yaci DevKit (logs: $LOG) ..."
# Start the devnet in its own process group (its PGID is its PID), so
# stop_devnet can stop all of it at once. `setsid` does this on Linux; job
# control does it elsewhere (macOS), but dash turns job control off when
# there is no terminal, as in CI.
if command -v setsid >/dev/null 2>&1; then
  (umask 077; exec nohup setsid yaci-devkit up --enable-yaci-store >"$LOG" 2>&1) &
else
  set -m 2>/dev/null || true
  (umask 077; exec nohup yaci-devkit up --enable-yaci-store >"$LOG" 2>&1) &
  set +m
fi
DEVNET_PID=$!

echo "Waiting for the devnet node, indexer and faucet (up to 240s) ..."
node -e "
const url = '${API_URL}blocks/latest';
const adminUrl = '${ADMIN_URL}/local-cluster/api/admin/devnet/tip';
const faucetUrl = '${ADMIN_URL}/local-cluster/api/addresses/topup';
// An enterprise address with an all-zero key hash. Nobody can spend from it,
// so the probe's ADA never shows up in a test wallet.
const probeAddress = 'addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t';
const deadline = Date.now() + 240000;
const devnetPid = Number(process.argv[1]);
let firstHeight;
let chainReady = false;
let lastFaucet = 'no response';
const probe = async () => {
  try {
    process.kill(devnetPid, 0);
  } catch (err) {
    console.error('Yaci DevKit exited before becoming ready');
    process.exit(1);
  }
  try {
    if (!chainReady) {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const admin = await fetch(adminUrl, { signal: AbortSignal.timeout(5000) });
        const block = await res.json();
        const { tips } = admin.ok ? await admin.json() : {};
        const tip = tips?.find((value) => value.nodeName === 'node-1');
        if (Number.isInteger(tip?.blockNumber) && tip.blockNumber >= 0 &&
            Number.isInteger(block.height) && block.height >= 0) {
          firstHeight ??= tip.blockNumber;
          // HTTP 200 (including a genesis/bootstrapped tip) is not readiness:
          // wait for the live node to forge and the indexer to catch up.
          chainReady = tip.blockNumber > firstHeight && block.height >= firstHeight;
        }
      }
    }
    // A moving chain doesn't mean the faucet can submit yet: on slow machines
    // its first top-ups fail with HTTP 500. Wait for one to succeed (it returns
    // once the transaction is in a block).
    if (chainReady) {
      const res = await fetch(faucetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: probeAddress, adaAmount: 2 }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) process.exit(0);
      lastFaucet = 'HTTP ' + res.status + ' ' + (await res.text());
    }
  } catch (err) {
    if (chainReady) lastFaucet = String(err);
  }
  if (Date.now() > deadline) {
    console.error(chainReady
      ? 'timed out waiting for the devnet faucet (last response: ' + lastFaucet + ')'
      : 'timed out waiting for the devnet node and indexer');
    process.exit(1);
  }
  setTimeout(probe, 3000);
};
probe();
" "$DEVNET_PID" || { echo "✗ Devnet did not become ready."; exit 1; }

if [ "$mode" = dev ]; then
  published=true
  node scripts/set-env.mjs
  echo "Devnet ready. Press Ctrl-C to stop."
  wait "$DEVNET_PID"
else
  # With a devnet started here, a lost indexer is a failure even in optional mode.
  export CARDANO_INIT_REQUIRE_DEVNET=1
  export INDEXER_URL="$API_URL" YACI_ADMIN_URL="$ADMIN_URL"
  node integration.test.mjs
  # The caller may run its own tests using the same environment seam.
  if [ "$#" -gt 0 ]; then
    "$@"
  fi
fi
