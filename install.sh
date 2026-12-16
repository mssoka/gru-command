#!/usr/bin/env bash
# Gru Command — installer (EPICS E7 story 3 + E9 story 1; SPEC rulings 5/10/14).
#
# The GitHub ONE-LINE INSTALLER entry:
#   curl -fsSL https://raw.githubusercontent.com/mssoka/gru-command/main/install.sh | bash
# (no clone present → clone → deps → build → setup wizard → first-boot smoke)
#
# Usage:
#   ./install.sh                     fresh install, or safe update when an
#                                    instance config already exists
#   ./install.sh --update            pull --ff-only + deps + builds + restart
#                                    an owned installed service; when the
#                                    unit is absent, register it (prompted;
#                                    automatic with --no-interact or with
#                                    no terminal; a decline, an unrecognized
#                                    answer, or end-of-input at the prompt
#                                    prints the --service hint; answers are
#                                    case-insensitive). Run from inside the
#                                    managed service (an agent-owned shell),
#                                    the restart is delegated to
#                                    `gru roll --detach` — never unload/load:
#                                    launchd SIGTERMs the job's whole process
#                                    group, killing the updater before it can
#                                    reload the unit (observed 2026-09-23)
#   ./install.sh --no-interact       fresh setup with documented defaults
#   ./install.sh --answers '<json>'  fresh non-interactive setup overrides;
#                                    secrets are forbidden in answers
#   ./install.sh --force             allow wizard/config replacement with backup
#   ./install.sh --service           register + start the OS service (and
#                                    refresh the `gru` command for it)
#                                    (the E7 path; also how the wizard
#                                    registers the service — one mechanism)
#   ./install.sh --print             render the unit to stdout; change nothing
#   ./install.sh --uninstall         stop the service and remove the unit
#                                    (and the `gru` command it installed)
#   ./install.sh --stop              stop the owned service; it stays down
#                                    until --start, a reboot or the next login
#   ./install.sh --start             start the owned service (no-op when
#                                    it already runs)
#   ./install.sh --restart           restart the owned service NOW; turns
#                                    in flight are cut and resumed by boot
#                                    recovery (`gru restart` drains first)
#
# Setup, update and --service also install the `gru` command: a launcher in
# ~/.local/bin that runs this checkout's CLI from any directory (`gru
# update`, `gru restart`, `gru status`, ...). A `gru` there that this
# installer did not write is never replaced.
#
# Everything is resolved ABSOLUTELY at install time (repo root, node
# binary, instance dir) — service managers do not inherit your shell
# environment. No personal or project specifics belong in the templates.
#
# Test/install seams (also handy for real users):
#   GRU_COMMAND_ORIGIN   clone URL when piped (default: the GitHub repo)
#   GRU_COMMAND_TARGET   clone destination    (default: ~/gru-command)
#   GRU_COMMAND_BIN_DIR  where the `gru` launcher goes (default: ~/.local/bin)
#   GRU_COMMAND_NODE     the node `gru` runs on, which `gru` hands over: used
#                        when the shell has no node, or one below 22.19
#   GRU_COMMAND_LAUNCH_PWD  the directory `gru` was run from (for hints)
#   GRU_COMMAND_REVIEW_PYTHON  macOS: pinned absolute Python 3 path used by
#                                    the launchd service for review identity.
#                                    Setup/update/service require a working
#                                    Python 3 inherited-directory-FD probe.
#                                    --help/--print/--uninstall do not probe.

set -euo pipefail

LABEL="com.gru-command.service"
SCRIPT_SOURCE="${BASH_SOURCE[0]:-$0}"
REPO_ROOT="$(cd "$(dirname "$SCRIPT_SOURCE")" && pwd)"
INSTANCE_DIR="${GRU_COMMAND_HOME:-$HOME/.gru-command}"
CLONE_ORIGIN="${GRU_COMMAND_ORIGIN:-https://github.com/mssoka/gru-command.git}"
CLONE_TARGET="${GRU_COMMAND_TARGET:-$HOME/gru-command}"
BIN_DIR="${GRU_COMMAND_BIN_DIR:-$HOME/.local/bin}"
LAUNCHER_MARKER="# gru-command launcher (managed by install.sh)"
MODE="setup"
ANSWERS=""
ANSWERS_SET=0
NO_INTERACT=0
FORCE=0
UPDATE_REQUESTED=0
# The caller's cwd at launch (before build_product cds into the checkout):
# the post-update recovery hint is read by a human in THAT directory.
LAUNCH_PWD="${GRU_COMMAND_LAUNCH_PWD:-$PWD}"
LAUNCHCTL_BIN="${GRU_COMMAND_LAUNCHCTL:-launchctl}"
SYSTEMCTL_BIN="${GRU_COMMAND_SYSTEMCTL:-systemctl}"

err() { echo "install.sh: $*" >&2; }
# The range MUST cover the whole header block through the seam lines
# (GRU_COMMAND_ORIGIN / GRU_COMMAND_TARGET) — --help shows all of it.
usage() {
  # Print the header comment block (everything after the shebang up to the
  # first line of code) so --help can never drift from the header.
  awk 'NR == 1 { next } !/^#/ { exit } { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]:-$0}" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --print) MODE="print" ; shift ;;
    --uninstall) MODE="uninstall" ; shift ;;
    --service) MODE="service" ; shift ;;
    --start) MODE="start" ; shift ;;
    --stop) MODE="stop" ; shift ;;
    --restart) MODE="restart" ; shift ;;
    --update) UPDATE_REQUESTED=1; shift ;;
    --no-interact) NO_INTERACT=1; shift ;;
    --force) FORCE=1; shift ;;
    --answers)
      [[ $# -ge 2 ]] || { err "--answers requires a JSON argument"; exit 2; }
      ANSWERS="$2"; ANSWERS_SET=1; NO_INTERACT=1; shift 2 ;;
    --answers=*)
      ANSWERS="${1#--answers=}"; ANSWERS_SET=1; NO_INTERACT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) err "unknown flag: $1 (valid: --update, --no-interact, --answers <json>, --force, --service, --start, --stop, --restart, --print, --uninstall, -h|--help)"; exit 2 ;;
  esac
done

# Contradicting combos fail loud instead of resolving silently: --answers
# is a SETUP-mode argument; pairing it with another mode drops one of them.
if [[ "$ANSWERS_SET" -eq 1 && "$MODE" != "setup" ]]; then
  err "--answers is only valid with setup mode, but mode is --$MODE — pass --answers alone (setup is the default)"
  exit 2
fi
if [[ "$UPDATE_REQUESTED" -eq 1 && ( "$ANSWERS_SET" -eq 1 || "$FORCE" -eq 1 ) ]]; then
  err "--update preserves config and cannot be combined with --answers or --force"
  exit 2
fi
if [[ "$MODE" != "setup" && ( "$NO_INTERACT" -eq 1 || "$FORCE" -eq 1 || "$UPDATE_REQUESTED" -eq 1 ) ]]; then
  err "--no-interact, --force, and --update are setup lifecycle flags"
  exit 2
fi
# An explicitly-empty --answers must not silently flip to interactive mode
# (Perkins r2 note) — the flag was GIVEN; an empty JSON object is '{}'.
if [[ "$ANSWERS_SET" -eq 1 && -z "$ANSWERS" ]]; then
  err "--answers was given an empty value — for full defaults pass --answers '{}'"
  exit 2
fi

# Resolve node to its REAL path: version managers (fnm/nvm/asdf) put
# ephemeral per-shell symlinks on PATH — a service unit pointing at one
# breaks on the next shell. The resolved install path is stable.
node_ok() {
  "$NODE_BIN" -e 'const [M,m]=process.versions.node.split(".").map(Number);
    if (M < 22 || (M === 22 && m < 19)) process.exit(1)' 2>/dev/null
}

# The shell's node, as running this script yourself would use. `gru` hands
# over the node it runs on as GRU_COMMAND_NODE (#463): used only when the
# shell has no node, or one older than the minimum (a non-interactive ssh
# or cron shell without the version manager loaded).
select_node_bin() {
  local resolved
  NODE_BIN="$(command -v node || true)"
  BUILD_NODE_DIR=""
  if [[ -n "$NODE_BIN" ]]; then
    # Resolve the executable symlink too, not just its parent directory:
    # fnm's per-shell bin can disappear after the installing shell exits.
    resolved="$("$NODE_BIN" -p 'require("node:fs").realpathSync(process.execPath)' 2>/dev/null || true)"
    [[ -n "$resolved" && -x "$resolved" ]] && NODE_BIN="$resolved"
  fi
  if [[ "${GRU_COMMAND_NODE:-}" == /* && -x "$GRU_COMMAND_NODE" ]] && { [[ -z "$NODE_BIN" ]] || ! node_ok; }; then
    NODE_BIN="$GRU_COMMAND_NODE"
    # npm and the build's own `node` steps resolve through PATH: the build
    # (and only the build) finds them beside this node — see with_build_path.
    BUILD_NODE_DIR="${NODE_BIN%/*}"
  fi
}

# Run one build command with the chosen node's directory first on PATH when
# that node was handed over (npm lives beside Node); everything else this
# script looks up (python3, git, gru) keeps the caller's PATH.
with_build_path() {
  local -x PATH="${BUILD_NODE_DIR:+$BUILD_NODE_DIR:}$PATH"
  "$@"
}
select_node_bin

if [[ -z "$NODE_BIN" ]]; then
  err "node was not found on PATH — install Node.js >= 22.19 first (https://nodejs.org)${GRU_COMMAND_NODE:+ (the node gru handed over, $GRU_COMMAND_NODE, is missing, not executable or not an absolute path)}"
  exit 1
fi

detect_os() {
  case "$(uname -s)" in
    Darwin) echo "darwin" ;;
    Linux) echo "linux" ;;
    *) echo "unsupported" ;;
  esac
}

OS="$(detect_os)"
PYTHON_BIN="${GRU_COMMAND_REVIEW_PYTHON-$(command -v python3 || true)}"
# Resolve the symlink before embedding the interpreter in launchd: a shell
# version manager's path can disappear after the installing session ends.
resolve_python_bin() {
  [[ -n "$PYTHON_BIN" && "$PYTHON_BIN" == /* ]] || return 1
  PYTHON_BIN="$("$NODE_BIN" -e 'const fs=require("node:fs"); const p=fs.realpathSync(process.argv[1]); if(!fs.statSync(p).isFile()) process.exit(1); process.stdout.write(p)' "$PYTHON_BIN" 2>/dev/null)" || return 1
  [[ -x "$PYTHON_BIN" && "$PYTHON_BIN" != *$'\n'* && "$PYTHON_BIN" != *'&'* &&
     "$PYTHON_BIN" != *'<'* && "$PYTHON_BIN" != *'>'* ]]
}

preflight_python() {
  [[ "$OS" == "darwin" ]] || return 0
  if ! resolve_python_bin || ! "$NODE_BIN" - "$PYTHON_BIN" <<'NODE'
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
let fd, rootFd, probe;
try {
  // Version-manager shims can choose a different interpreter in launchd's
  // working directory. Only the resolved native Mach-O interpreter is pinned.
  const interpreter = fs.openSync(process.argv[2], fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(interpreter).isFile()) throw new Error('non-regular interpreter');
    const magic = Buffer.alloc(4);
    if (fs.readSync(interpreter, magic, 0, 4, 0) !== 4 ||
        !new Set(['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe',
          'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']).has(magic.toString('hex'))) throw new Error('non-native interpreter');
  } finally { fs.closeSync(interpreter); }
  // Probe only our private temporary tree, never the installing shell's cwd.
  // Runtime scans package FD 3 with a held installation-root FD 4: exercise
  // the same descriptor-relative ancestry walk before mutating the service.
  probe = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'gru-python-fd-probe-'));
  fs.mkdirSync(require('node:path').join(probe, 'child'));
  rootFd = fs.openSync(probe, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  fd = fs.openSync(require('node:path').join(probe, 'child'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const info = fs.fstatSync(fd);
  if (!info.isDirectory()) throw new Error('missing probe directory');
  const script = 'import json,os,stat,sys\nif sys.version_info < (3,8) or not stat.S_ISDIR(os.fstat(3).st_mode) or not stat.S_ISDIR(os.fstat(4).st_mode): sys.exit(2)\nroot=os.dup(4)\ntry:\n child=os.open("child",os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,dir_fd=root)\nfinally: os.close(root)\ntry:\n if (os.fstat(child).st_dev,os.fstat(child).st_ino)!=(os.fstat(3).st_dev,os.fstat(3).st_ino): sys.exit(2)\nfinally: os.close(child)\nnames=[]\nwith os.scandir(3) as entries:\n for entry in entries:\n  if len(names)>=65536: sys.exit(2)\n  names.append(entry.name)\nprint(json.dumps([str(os.fstat(3).st_dev),str(os.fstat(3).st_ino),len(names)]))';
  const child = spawnSync(process.argv[2], ['-I','-S','-c',script], {
    env: { PATH: '/usr/bin:/bin', PYTHONNOUSERSITE: '1' },
    stdio: ['ignore','pipe','pipe',fd,rootFd], encoding: 'utf8', timeout: 10000,
    maxBuffer: 1024, shell: false,
  });
  if (child.status !== 0 || child.error ||
      JSON.stringify([String(info.dev),String(info.ino)]) !== JSON.stringify(JSON.parse(child.stdout).slice(0,2))) throw new Error('FD probe failed');
} catch { process.exitCode = 1; }
finally {
  if (fd !== undefined) fs.closeSync(fd);
  if (rootFd !== undefined) fs.closeSync(rootFd);
  if (probe !== undefined) fs.rmSync(probe, { recursive: true, force: true });
}
NODE
  then
    err "macOS review recovery requires a usable pinned Python 3 (>= 3.8) with inherited directory-FD os.scandir; install Python 3 or set GRU_COMMAND_REVIEW_PYTHON to its stable absolute executable path"
    exit 1
  fi
  export GRU_COMMAND_REVIEW_PYTHON="$PYTHON_BIN"
}

if [[ "$OS" == "unsupported" && "$MODE" != "uninstall" ]]; then
  err "unsupported platform: $(uname -s) — launchd (macOS) and systemd (Linux) units ship in install/"
  exit 1
fi

# ---------------------------------------------------------------------------
# Unit rendering — escape placeholder values for the unit syntax (paths
# with spaces survive; systemd accepts quoted ExecStart, plists need none).
# ---------------------------------------------------------------------------
# Escape sed replacement metacharacters (backslash, ampersand, and the
# delimiter) so arbitrary install paths render verbatim. Newlines are
# rejected by the caller — they cannot render into unit fields.
esc_for_sed() {
  printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'
}

render_unit() {
  local template="$1"
  local node="$2" repo="$3" home="$4"
  # Multi-line paths cannot render into single-line unit fields.
  for value in "$node" "$repo" "$home" "$PYTHON_BIN"; do
    if [[ "$value" == *$'\n'* ]]; then
      err "path contains a newline which the unit renderer cannot escape: $value"
      exit 1
    fi
  done
  # systemd ExecStart quotes args containing spaces; launchd needs none.
  local node_arg=""
  node_arg="$(esc_for_sed "$node")"
  local repo_arg=""
  repo_arg="$(esc_for_sed "$repo")"
  local home_arg=""
  home_arg="$(esc_for_sed "$home")"
  local python_arg=""
  python_arg="$(esc_for_sed "$PYTHON_BIN")"
  if [[ "$template" == *.service.template ]]; then
    [[ "$node" == *" "* ]] && node_arg="\"$node_arg\""
    [[ "$repo" == *" "* ]] && repo_arg="\"$repo_arg\""
    [[ "$home" == *" "* ]] && home_arg="\"$home_arg\""
  fi
  # Service managers do not inherit a shell's version-manager PATH. Put
  # the stable Node installation's bin first (npm lives beside Node), then
  # retain the install-time PATH for any other runtime CLIs.
  local runtime_path=""
  runtime_path="$(dirname "$NODE_BIN"):$PATH:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin"
  if [[ "$runtime_path" == *$'\n'* ]]; then
    err "PATH contains a newline which the unit renderer cannot escape"
    exit 1
  fi
  if [[ "$template" == *.service.template ]]; then
    # systemd Environment= is quoted; escape its string syntax and specifiers.
    runtime_path="${runtime_path//\\/\\\\}"
    runtime_path="${runtime_path//\"/\\\"}"
    runtime_path="${runtime_path//%/%%}"
  fi
  local path_value=""
  path_value="$(esc_for_sed "$runtime_path")"
  sed -e "s|{{NODE}}|$node_arg|g" \
      -e "s|{{REPO_ROOT}}|$repo_arg|g" \
      -e "s|{{GRU_COMMAND_HOME}}|$home_arg|g" \
      -e "s|{{REVIEW_PYTHON}}|$python_arg|g" \
      -e "s|{{PATH}}|$path_value|g" "$template"
}

verify_unit() {
  local rendered="$1" target_file="$2"
  if [[ "$target_file" == *.plist ]]; then
    if command -v plutil >/dev/null 2>&1; then
      plutil -lint "$rendered" >/dev/null
    fi
  else
    if command -v systemd-analyze >/dev/null 2>&1; then
      # Non-fatal on older systemd-analyze without user-unit support.
      systemd-analyze verify "$rendered" >/dev/null 2>&1 || true
    fi
  fi
}

# ---------------------------------------------------------------------------
# Platform installers (E7 — reached via --service, and by the wizard's
# optional service-registration step). Existing unit names are shared public
# names, so path ownership is proven before overwrite/restart.
# ---------------------------------------------------------------------------
service_target() {
  case "$OS" in
    darwin) printf '%s\n' "$HOME/Library/LaunchAgents/$LABEL.plist" ;;
    linux) printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/gru-command.service" ;;
  esac
}

service_ownership() {
  local target expected expected_env actual_exec expected_program rendered arg_count executable program instance managed
  target="$(service_target)"
  if [[ ! -f "$target" ]]; then
    if [[ "$OS" == "linux" && -d "$target.d" ]]; then echo "foreign"; else echo "absent"; fi
    return
  fi
  case "$OS" in
    darwin)
      command -v plutil >/dev/null 2>&1 || { echo "foreign"; return; }
      managed="$(plutil -extract GruCommandManagedBy raw -o - "$target" 2>/dev/null || true)"
      arg_count="$(plutil -extract ProgramArguments raw -o - "$target" 2>/dev/null || true)"
      executable="$(plutil -extract ProgramArguments.0 raw -o - "$target" 2>/dev/null || true)"
      program="$(plutil -extract ProgramArguments.1 raw -o - "$target" 2>/dev/null || true)"
      instance="$(plutil -extract EnvironmentVariables.GRU_COMMAND_HOME raw -o - "$target" 2>/dev/null || true)"
      if [[ "$managed" == "gru-command-install-v2" && "$arg_count" == "2" && \
            "$executable" == /*/node && "$program" == "$REPO_ROOT/dist/main.js" && \
            "$instance" == "$INSTANCE_DIR" ]]; then
        echo "owned"
      else
        echo "foreign"
      fi
      ;;
    linux)
      if [[ -d "$target.d" ]]; then
        echo "foreign"
        return
      fi
      rendered="$(render_unit "$REPO_ROOT/install/systemd/gru-command.service.template" "$NODE_BIN" "$REPO_ROOT" "$INSTANCE_DIR")"
      expected="$(printf '%s\n' "$rendered" | grep '^ExecStart=' || true)"
      expected_env="$(printf '%s\n' "$rendered" | grep '^Environment=GRU_COMMAND_HOME=' || true)"
      expected_program="${expected#* }"
      actual_exec="$(grep '^ExecStart=' "$target" || true)"
      actual_exec="${actual_exec% "$expected_program"}"
      if [[ -n "$expected" && -n "$expected_env" ]] && \
         [[ "$actual_exec" == ExecStart=*node || "$actual_exec" == ExecStart=*"node'" || "$actual_exec" == ExecStart=*'node"' ]] && \
         [[ "$(grep -Fxc 'X-GruCommandManagedBy=gru-command-install-v2' "$target" || true)" == "1" ]] && \
         [[ "$(grep -c '^ExecStart=' "$target" || true)" == "1" ]] && \
         [[ "$(grep -c '^Environment=GRU_COMMAND_HOME=' "$target" || true)" == "1" ]] && \
         grep -Fqx -- "${actual_exec} ${expected_program}" "$target" && grep -Fxq -- "$expected_env" "$target"; then
        echo "owned"
      else
        echo "foreign"
      fi
      ;;
  esac
}

assert_service_owned_or_absent() {
  local ownership
  ownership="$(service_ownership)"
  if [[ "$ownership" == "foreign" ]]; then
    err "refusing to overwrite unrelated service unit: $(service_target)"
    err "the installed unit does not target repo $REPO_ROOT and instance $INSTANCE_DIR"
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# In-service (agent-owned) detection — the install.sh --update hang guard.
#
# The service spawns agent sessions as ordinary children: same process
# group as the launchd/systemd unit. launchd teardown of a job SIGTERMs
# every process in that group, and systemd stops the whole cgroup — so an
# `unload`/`stop` issued from an agent-owned shell kills the updater
# itself before it can reload the unit, leaving the service down until a
# manual bounce. Reproduced on macOS 2026-09-23 with a scratch job: the
# in-group child trapped SIGTERM during `launchctl unload` and never
# reached its `launchctl load`; an out-of-group process (human terminal)
# completed both calls.
#
# The service's main pid IS the group leader for launchd jobs and for
# systemd units (Type=simple); comparing OUR process group against it is
# the exact, race-free discriminator.
#
# On Linux, systemd's own kill semantics are cgroup-based (KillMode=
# control-group), so check the unit cgroup FIRST (descendants inherit it);
# the pgid comparison remains as the fallback for non-systemd launchers.
# ---------------------------------------------------------------------------
managed_service_pid() {
  local pid=""
  case "$OS" in
    darwin)
      pid="$("$LAUNCHCTL_BIN" list 2>/dev/null | awk -v label="$LABEL" '$3 == label { print $1; exit }')"
      ;;
    linux)
      pid="$("$SYSTEMCTL_BIN" --user show -p MainPID --value gru-command.service 2>/dev/null)"
      ;;
  esac
  printf '%s' "${pid//[[:space:]]/}"
}

inside_managed_service_pgroup() {
  local service_pid own_pgid
  if [[ "$OS" == "linux" && -r /proc/self/cgroup ]] && \
     grep -q 'gru-command\.service' /proc/self/cgroup 2>/dev/null; then
    return 0
  fi
  service_pid="$(managed_service_pid)" || return 1
  [[ "$service_pid" =~ ^[0-9]+$ ]] || return 1
  (( service_pid > 1 )) || return 1
  own_pgid="$(ps -o pgid= -p $$ 2>/dev/null | tr -d '[:space:]')"
  [[ -n "$own_pgid" && "$own_pgid" == "$service_pid" ]]
}

install_launchd() {
  local target_dir="$HOME/Library/LaunchAgents"
  local target="$target_dir/$LABEL.plist"
  local rendered
  assert_service_owned_or_absent
  rendered="$(render_unit "$REPO_ROOT/install/launchd/$LABEL.plist.template" "$NODE_BIN" "$REPO_ROOT" "$INSTANCE_DIR")"
  mkdir -p "$target_dir" "$INSTANCE_DIR/logs"
  printf '%s\n' "$rendered" > "$target.r"
  verify_unit "$target.r" "$target"
  # Refresh: unload before overwriting so the new unit takes effect.
  "$LAUNCHCTL_BIN" unload "$target" >/dev/null 2>&1 || true
  mv "$target.r" "$target"
  "$LAUNCHCTL_BIN" load "$target"
  echo "installed: $target"
  echo "instance:  $INSTANCE_DIR"
  echo "status:    launchctl list | grep gru-command"
}

uninstall_launchd() {
  local target="$HOME/Library/LaunchAgents/$LABEL.plist"
  if [[ -f "$target" ]]; then
    [[ "$(service_ownership)" == "owned" ]] || {
      err "refusing to uninstall unrelated service unit: $target"; exit 1;
    }
    "$LAUNCHCTL_BIN" unload "$target" >/dev/null 2>&1 || true
    rm -f "$target"
    echo "uninstalled: $target"
  else
    echo "not installed (no $target)"
  fi
}

install_systemd() {
  local target_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  local target="$target_dir/gru-command.service"
  assert_service_owned_or_absent
  mkdir -p "$target_dir" "$INSTANCE_DIR/logs"
  # Command substitution strips trailing newlines; write the rendered unit
  # directly so --service installs exactly the bytes --print exposes.
  render_unit "$REPO_ROOT/install/systemd/gru-command.service.template" "$NODE_BIN" "$REPO_ROOT" "$INSTANCE_DIR" > "$target.r"
  verify_unit "$target.r" "$target"
  mv "$target.r" "$target"
  "$SYSTEMCTL_BIN" --user daemon-reload
  "$SYSTEMCTL_BIN" --user enable gru-command.service
  # `enable --now` does not restart an already-active unit. restart starts
  # an inactive fresh unit and guarantees updated code for an active one.
  "$SYSTEMCTL_BIN" --user restart gru-command.service
  echo "installed: $target"
  echo "instance:  $INSTANCE_DIR"
  echo "status:    systemctl --user status gru-command"
}

uninstall_systemd() {
  local target="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/gru-command.service"
  if [[ -f "$target" ]]; then
    [[ "$(service_ownership)" == "owned" ]] || {
      err "refusing to uninstall unrelated service unit: $target"; exit 1;
    }
    "$SYSTEMCTL_BIN" --user disable --now gru-command.service >/dev/null 2>&1 || true
    rm -f "$target"
    "$SYSTEMCTL_BIN" --user daemon-reload
    echo "uninstalled: gru-command.service"
  else
    echo "not installed"
  fi
}

# ---------------------------------------------------------------------------
# Service lifecycle for the `gru` command (#463): stop, start and an
# immediate restart act on the OWNED unit only, never a foreign or absent one.
# ---------------------------------------------------------------------------
require_owned_unit() {
  case "$(service_ownership)" in
    owned) ;;
    absent)
      err "no Gru Command service is installed — register it with: $REPO_ROOT/install.sh --service"
      exit 1
      ;;
    *)
      err "refusing to touch unrelated service unit: $(service_target)"
      exit 1
      ;;
  esac
}

# The service manager ends the whole service, this command included, so a
# stop or immediate restart from an agent-owned shell would die half-way.
refuse_inside_service() {
  if inside_managed_service_pgroup; then
    err "cannot $1 the service from inside it: the service manager would end this command with it"
    case "$1" in
      restart) err "use 'gru restart --detach' instead: the service drains in-flight work and relaunches itself (its drain counts this session's own turn, so waiting on it would only wait out the drain bound)" ;;
      *) err "run 'gru $1' from a terminal outside the service" ;;
    esac
    exit 1
  fi
}

running_service_pid() {
  local pid
  pid="$(managed_service_pid)"
  [[ "$pid" =~ ^[0-9]+$ ]] && (( pid > 0 )) && printf '%s' "$pid"
}

launchd_job_loaded() {
  "$LAUNCHCTL_BIN" list 2>/dev/null | awk -v label="$LABEL" '$3 == label { found = 1 } END { exit found ? 0 : 1 }'
}

stop_service() {
  require_owned_unit
  refuse_inside_service stop
  case "$OS" in
    darwin)
      # unload of a job launchd does not hold is an error, not a stop.
      if ! launchd_job_loaded; then
        echo "the Gru Command service is already stopped"
        return 0
      fi
      "$LAUNCHCTL_BIN" unload "$(service_target)"
      ;;
    # systemctl stop is a no-op on an inactive unit and ends a crash loop.
    linux) "$SYSTEMCTL_BIN" --user stop gru-command.service ;;
  esac
  echo "stopped the Gru Command service; it stays down until gru start, a reboot or your next login"
}

start_service() {
  local pid
  require_owned_unit
  if pid="$(running_service_pid)"; then
    echo "the Gru Command service is already running (pid $pid)"
    return 0
  fi
  case "$OS" in
    darwin)
      if launchd_job_loaded; then
        "$LAUNCHCTL_BIN" kickstart "gui/$(id -u)/$LABEL"
      else
        "$LAUNCHCTL_BIN" load "$(service_target)"
      fi
      ;;
    linux) "$SYSTEMCTL_BIN" --user start gru-command.service ;;
  esac
  echo "started the Gru Command service"
}

restart_service_now() {
  require_owned_unit
  refuse_inside_service restart
  case "$OS" in
    darwin)
      if launchd_job_loaded; then
        "$LAUNCHCTL_BIN" kickstart -k "gui/$(id -u)/$LABEL"
      else
        "$LAUNCHCTL_BIN" load "$(service_target)"
      fi
      ;;
    linux) "$SYSTEMCTL_BIN" --user restart gru-command.service ;;
  esac
  echo "restarted the Gru Command service; turns that were in flight resume through boot recovery"
}

# ---------------------------------------------------------------------------
# The `gru` command (#463): a launcher, not a symlink — the compiled CLI is
# not executable, and a terminal's `node` can differ from the service's, so
# it pins this install's node exactly as the unit does. The marker line is
# the ownership proof: a `gru` without it is someone else's and is left alone.
# ---------------------------------------------------------------------------
launcher_path() {
  printf '%s/gru' "$BIN_DIR"
}

is_our_launcher() {
  [[ -f "$1" && ! -L "$1" ]] && grep -qxF "$LAUNCHER_MARKER" "$1"
}

sh_single_quote() {
  local quote="'"
  printf "'%s'" "${1//$quote/$quote\\$quote$quote}"
}

# The launcher pins this install's node, checkout and instance directory, the
# three the unit runs with (an explicit GRU_COMMAND_HOME still wins). If the
# checkout, its build or the node is gone it names that repair, instead of a
# bare error; the repair command carries the instance it was installed for.
write_launcher() {
  local node cli setup repair
  node="$(sh_single_quote "$NODE_BIN")"
  cli="$(sh_single_quote "$REPO_ROOT/dist/cli/service.js")"
  setup="$(sh_single_quote "$REPO_ROOT/install.sh")"
  # Each part quoted on its own, so the printed command pastes as one.
  repair="$(sh_single_quote "GRU_COMMAND_HOME=$(sh_single_quote "$INSTANCE_DIR") $(sh_single_quote "$REPO_ROOT/install.sh") --update")"
  printf '#!/bin/sh\n%s\n' "$LAUNCHER_MARKER"
  printf 'if [ -z "${GRU_COMMAND_HOME:-}" ]; then GRU_COMMAND_HOME=%s; export GRU_COMMAND_HOME; fi\n' "$(sh_single_quote "$INSTANCE_DIR")"
  printf 'if [ ! -f %s ]; then\n' "$setup"
  printf '  printf %s %s >&2\n' "'gru: the Gru Command checkout at %s is gone; reinstall it with the one-line installer\\n'" "$(sh_single_quote "$REPO_ROOT")"
  printf '  exit 1\nfi\n'
  printf 'if [ ! -f %s ]; then\n' "$cli"
  printf '  printf %s %s >&2\n' "'gru: this install is not built; rebuild it (this also pulls main and restarts the service) with: %s\\n'" "$repair"
  printf '  exit 1\nfi\n'
  printf 'if [ ! -x %s ]; then\n' "$node"
  printf '  printf %s %s %s >&2\n' "'gru: the Node.js it was installed with (%s) is gone; from a shell with a current Node.js run (this also pulls main and restarts the service): %s\\n'" "$node" "$repair"
  printf '  exit 1\nfi\n'
  printf 'exec %s %s "$@"\n' "$node" "$cli"
}

link_cli() {
  local launcher found staged
  launcher="$(launcher_path)"
  if [[ -e "$launcher" || -L "$launcher" ]] && ! is_our_launcher "$launcher"; then
    err "not installing the 'gru' command: $launcher exists and was not written by this installer"
    err "rename or remove it, then re-run install.sh to get 'gru'"
    return 0
  fi
  # An executable launcher already saying exactly this (an update, or the
  # wizard's --service right after setup) is left as it is, quietly.
  if ! { is_our_launcher "$launcher" && [[ -x "$launcher" ]] && write_launcher | cmp -s - "$launcher"; }; then
    # Best effort: a launcher that cannot be written never stops the install
    # or update around it (the service reconciliation still has to run).
    if ! mkdir -p "$BIN_DIR" 2>/dev/null || ! staged="$(mktemp "$BIN_DIR/.gru.XXXXXX" 2>/dev/null)"; then
      err "could not install the 'gru' command in $BIN_DIR; continuing without it"
      return 0
    fi
    if ! write_launcher > "$staged" || ! chmod 755 "$staged" || ! mv -f "$staged" "$launcher"; then
      rm -f "$staged"
      err "could not install the 'gru' command at $launcher; continuing without it"
      return 0
    fi
    echo "installed the 'gru' command: $launcher"
    case ":$PATH:" in
      *":$BIN_DIR:"*) ;;
      *)
        echo "note: $BIN_DIR is not on your PATH; add this line to your shell profile:"
        echo "  export PATH=\"$BIN_DIR:\$PATH\""
        ;;
    esac
  fi
  # Another `gru` the shell would run instead of ours, whenever it appeared
  # (ahead of ours, or found while ours is off PATH), is reported.
  found="$(command -v gru 2>/dev/null || true)"
  if [[ -n "$found" && ! "$found" -ef "$launcher" ]]; then
    err "your shell runs another 'gru': $found — run $launcher, or put $BIN_DIR earlier in PATH"
  fi
}

unlink_cli() {
  local launcher
  launcher="$(launcher_path)"
  if is_our_launcher "$launcher"; then
    rm -f "$launcher"
    echo "removed the 'gru' command: $launcher"
  elif [[ -e "$launcher" || -L "$launcher" ]]; then
    echo "left $launcher in place: this installer did not write it"
  fi
}

# ---------------------------------------------------------------------------
# Full setup (E9): the one-line-install pipeline. When this script runs
# from a download/pipe (no checkout around it), clone first and re-exec
# inside the clone; inside a checkout, deps+build if needed, then wizard.
# ---------------------------------------------------------------------------
checkout_package_name() {
  # Parse JSON instead of grepping text: formatting and nested "name"
  # fields cannot spoof the top-level package identity.
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    try {
      const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (typeof value.name !== "string") process.exit(1);
      process.stdout.write(value.name);
    } catch { process.exit(1); }
  ' "$1/package.json"
}

is_product_checkout() {
  local root="$1" top canonical_root canonical_top
  [[ -f "$root/package.json" && -d "$root/src" && -f "$root/install.sh" ]] || return 1
  [[ "$(checkout_package_name "$root")" == "gru-command" ]] || return 1
  command -v git >/dev/null 2>&1 || return 1
  # Ask Git to validate its own metadata. This accepts real linked
  # worktrees but rejects empty directories and stale .git pointer files.
  top="$(git -C "$root" rev-parse --show-toplevel 2>/dev/null)" || return 1
  git -C "$root" rev-parse --verify HEAD >/dev/null 2>&1 || return 1
  canonical_root="$(cd "$root" && pwd -P)" || return 1
  canonical_top="$(cd "$top" && pwd -P)" || return 1
  [[ "$canonical_root" == "$canonical_top" ]]
}

inside_checkout() {
  is_product_checkout "$REPO_ROOT"
}

verify_checkout_origin() {
  local root="$1" configured
  configured="$(git -C "$root" remote get-url origin 2>/dev/null || true)"
  if [[ "$configured" != "$CLONE_ORIGIN" ]]; then
    err "refusing to update checkout with unexpected origin: $root"
    err "expected: $CLONE_ORIGIN"
    err "actual:   ${configured:-<missing>}"
    exit 1
  fi
}

update_checkout_path() {
  local root="$1"
  if [[ -n "$(git -C "$root" status --porcelain --untracked-files=normal)" ]]; then
    err "refusing to update a dirty checkout: $root"
    err "commit, stash, or remove local changes first; nothing was pulled"
    exit 1
  fi
  echo "updating source with git pull --ff-only…"
  if ! git -C "$root" pull --ff-only; then
    err "fast-forward-only update failed; resolve divergence manually (no reset was attempted)"
    exit 1
  fi
}

# Inside the managed service the restart is a self-roll, which cannot load a
# changed unit. Refuse such an update before pulling it, as the board's
# Update Now and gru roll do: once pulled, nothing would refuse it again and
# the service would keep running the old unit (#705).
refuse_unit_change_in_service() {
  local root="$1" changed
  git -C "$root" fetch --quiet 2>/dev/null || true
  changed="$(git -C "$root" diff --name-only HEAD '@{upstream}' -- install/launchd install/systemd 2>/dev/null || true)"
  if [[ -n "$changed" ]]; then
    err "this update changes the service unit (${changed//$'\n'/, }), which a self-update cannot apply"
    err "run gru update in a terminal; nothing was pulled"
    exit 1
  fi
}

update_checkout() {
  if inside_managed_service_pgroup; then
    refuse_unit_change_in_service "$REPO_ROOT"
  fi
  update_checkout_path "$REPO_ROOT"
}

build_product() {
  cd "$REPO_ROOT"
  echo "installing dependencies…"
  if [[ -f package-lock.json ]]; then
    # Reproducible and non-mutating: `npm install` can rewrite a stale root
    # package version in package-lock.json, making the managed checkout
    # dirty and causing the next safe update to refuse itself.
    with_build_path npm ci --no-audit --no-fund
  else
    with_build_path npm install --no-audit --no-fund
  fi
  echo "building service and local CLIs…"
  with_build_path npm run build
  if "$NODE_BIN" -e "const p=require('./package.json'); process.exit(p.scripts?.['build:web'] ? 0 : 1)"; then
    echo "building web UI…"
    with_build_path npm run build:web
  fi
  for artifact in dist/main.js dist/wizard/main.js dist/cli/config-generate.js dist/runtime/review-mcp-server.mjs resources/perkins-code-review/policy.json tools/verify-perkins-resource.mjs; do
    if [[ ! -f "$artifact" ]]; then
      err "build did not produce $artifact"
      exit 1
    fi
  done
  echo "verifying installed Perkins resources…"
  "$NODE_BIN" tools/verify-perkins-resource.mjs "$REPO_ROOT"
}

# Register (or refresh) the OS service through the one platform mechanism
# shared by --service, the wizard, and the updater.
install_service() {
  case "$OS" in
    darwin) install_launchd ;;
    linux) install_systemd ;;
  esac
}

# Map a register-prompt reply to register | decline | unrecognized.
# Case-insensitive (bash 3.2 compatible: no ${var,,}); empty = default-Y.
classify_register_reply() {
  local reply
  reply="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  case "$reply" in
    ""|y|yes) echo register ;;
    n|no) echo decline ;;
    *) echo unrecognized ;;
  esac
}

# Absent-unit update path: ask before registering. Reads the controlling
# terminal when stdin is a pipe (`cat install.sh | bash` must not eat the
# script from stdin); with no terminal at all (cron/CI) the default-Y
# answer applies — matching the --no-interact outcome — and is announced
# on stderr, never silent. End-of-input at a real prompt (Ctrl-D, closed
# terminal) is NOT consent: it declines and says so. Returns 0 = register,
# 1 = declined. No file descriptors are opened or closed, so a caller's own
# descriptors are untouched. bash 3.2 compatible (macOS /bin/bash).
prompt_register_service() {
  local reply=""
  local prompt="No service unit installed — register one now? [Y/n] "
  if inside_managed_service_pgroup; then
    # An agent-owned shell inside the managed service: no human is at the
    # keyboard, and a /dev/tty read can block forever on an agent pty.
    # Take the documented default (register) and say so — never silent.
    echo "install.sh: running inside the managed service with no human to prompt — auto-registering (pass --no-interact to acknowledge, or run ./install.sh --service later)" >&2
  elif [[ -t 0 ]]; then
    if ! read -r -p "$prompt" reply && [[ -z "$reply" ]]; then
      err "no answer (end of input) — not registering (./install.sh --service registers it later)"
      return 1
    fi
  elif { : < /dev/tty; } 2>/dev/null; then
    if ! read -r -p "$prompt" reply < /dev/tty && [[ -z "$reply" ]]; then
      err "no answer (end of input) — not registering (./install.sh --service registers it later)"
      return 1
    fi
  else
    echo "install.sh: no terminal for the register prompt — auto-registering (pass --no-interact to acknowledge, or run ./install.sh --service later)" >&2
  fi
  case "$(classify_register_reply "$reply")" in
    register) return 0 ;;
    decline) return 1 ;;
    *)
      err "unrecognized answer '$reply' — not registering (./install.sh --service registers it later)"
      return 1
      ;;
  esac
}

# The in-service restart: NEVER unload/load (the job's process-group
# teardown SIGTERMs this updater first — the observed hang). Delegate to
# the service's own roll path: preflight already ran here, the roll drains,
# writes the swap marker, exits 75 (restart-worthy for launchd KeepAlive
# {SuccessfulExit=false} and systemd Restart=on-failure), and the
# relaunched build verifies itself. The CLI detaches once preflight passes
# (#463): the relaunch ends this shell with the service, before any
# verification.
restart_owned_service_in_service() {
  local cli="$REPO_ROOT/dist/cli/service.js"
  if [[ ! -f "$cli" ]]; then
    err "cannot restart from inside the managed service: $cli is missing"
    err "a successful build produces it; run this update from a terminal instead"
    exit 1
  fi
  # --detach: follow the roll through preflight (a refused roll fails this
  # update, loud), then return. This shell is a child of the service, so the
  # relaunch ends it before it could verify anything, and waiting would only
  # sit out the drain, which counts this session's own turn.
  echo "update is running inside the managed service — delegating the restart to 'gru roll --detach'…"
  if ! "$NODE_BIN" "$cli" roll --detach; then
    err "the service refused the roll: the new build is on disk but the service still runs the old one — see the roll's error above, then run gru update again"
    exit 1
  fi
  echo "the service relaunches itself once its drain settles, unless the roll fails later; check it with gru status and gru logs"
}

# Restart an OWNED installed unit (the owned arm of the updater).
restart_owned_service() {
  if inside_managed_service_pgroup; then
    restart_owned_service_in_service
  else
    echo "restarting owned Gru Command service…"
    install_service
  fi
}

run_setup() {
  local source_update=0
  local cloned=0
  # The identity predicate parses package.json with Node, so enforce the
  # installer prerequisite before asking it to distinguish pipe vs clone.
  if ! node_ok; then
    err "node >= 22.19 required, found $("$NODE_BIN" --version) — upgrade Node.js first"
    exit 1
  fi
  preflight_python
  if [[ "$OS" == "darwin" && -f "$INSTANCE_DIR/config.toml" && "$(service_ownership)" == "owned" ]] &&
    inside_managed_service_pgroup; then
    local pinned
    pinned="$(plutil -extract EnvironmentVariables.GRU_COMMAND_REVIEW_PYTHON raw -o - "$(service_target)" 2>/dev/null || true)"
    if [[ "$pinned" != "$PYTHON_BIN" ]]; then
      err "the running launchd unit does not pin the verified Python 3 executable — run this update from a terminal to refresh its unit before restart"
      exit 1
    fi
  fi
  if [[ "$UPDATE_REQUESTED" -eq 1 && ! -f "$INSTANCE_DIR/config.toml" ]]; then
    err "--update requires an existing configured instance at $INSTANCE_DIR/config.toml"
    err "run setup without --update for a fresh installation"
    exit 1
  fi
  if ! inside_checkout; then
    if [[ -n "${GRU_COMMAND_REEXEC:-}" ]]; then
      err "re-exec landed outside a product checkout: $REPO_ROOT"
      err "(the clone target must be a Gru Command checkout: package.json named gru-command + src/ + install.sh + .git)"
      exit 1
    fi
    command -v git >/dev/null 2>&1 || { err "git not found on PATH — install git first"; exit 1; }
    if [[ -e "$CLONE_TARGET" ]]; then
      if is_product_checkout "$CLONE_TARGET"; then
        echo "reusing existing checkout: $CLONE_TARGET"
        # Pull with the downloaded current installer before re-executing.
        # An old target script may not know the safe updater contract. Do not
        # execute a pre-positioned fork when this one-liner names another origin.
        verify_checkout_origin "$CLONE_TARGET"
        update_checkout_path "$CLONE_TARGET"
        source_update=1
      else
        err "clone target exists and is not a Gru Command checkout: $CLONE_TARGET"
        err "move it, or set GRU_COMMAND_TARGET to another path"
        exit 1
      fi
    else
      echo "cloning $CLONE_ORIGIN → $CLONE_TARGET"
      git clone "$CLONE_ORIGIN" "$CLONE_TARGET"
      cloned=1
    fi

    local forward=()
    [[ "$UPDATE_REQUESTED" -eq 1 ]] && forward+=(--update)
    [[ "$NO_INTERACT" -eq 1 ]] && forward+=(--no-interact)
    [[ "$FORCE" -eq 1 ]] && forward+=(--force)
    [[ "$ANSWERS_SET" -eq 1 ]] && forward+=(--answers "$ANSWERS")
    if [[ "$UPDATE_REQUESTED" -eq 0 && "$NO_INTERACT" -eq 0 && "$FORCE" -eq 0 && "$ANSWERS_SET" -eq 0 ]]; then
      GRU_COMMAND_REEXEC=1 \
        GRU_COMMAND_SOURCE_UPDATED="$source_update" \
        GRU_COMMAND_FRESH_CLONE="$cloned" \
        exec bash "$CLONE_TARGET/install.sh"
    fi
    GRU_COMMAND_REEXEC=1 \
      GRU_COMMAND_SOURCE_UPDATED="$source_update" \
      GRU_COMMAND_FRESH_CLONE="$cloned" \
      exec bash "$CLONE_TARGET/install.sh" "${forward[@]}"
  fi

  command -v git >/dev/null 2>&1 || { err "git not found on PATH — install git first"; exit 1; }

  if [[ "$UPDATE_REQUESTED" -eq 1 ]]; then
    source_update=1
    update_checkout
  elif [[ "${GRU_COMMAND_SOURCE_UPDATED:-0}" -eq 1 ]]; then
    source_update=1
  elif [[ -f "$INSTANCE_DIR/config.toml" ]]; then
    source_update=1
    # A just-created clone is already at its fetched head. A retained clone
    # with retained config must update before build.
    [[ "${GRU_COMMAND_FRESH_CLONE:-0}" -eq 1 ]] || update_checkout
  fi

  build_product
  link_cli

  # A configured instance is an update, never a request to regenerate user
  # settings.
  if [[ "$source_update" -eq 1 && -f "$INSTANCE_DIR/config.toml" && "$ANSWERS_SET" -eq 0 && "$FORCE" -eq 0 ]]; then
    # Service reconciliation is keyed on unit ownership. The updater never
    # reads an --answers register_service key: --answers is rejected with
    # --update, and any --answers/--force run is routed to the wizard before
    # this branch (the wizard owns that key), so the two cannot disagree.
    local registration_declined=0
    case "$(service_ownership)" in
      absent)
        # A configured instance without its unit is a broken install, not a
        # clean state (live 2026-09-21: deleted plist, green run, dead
        # service). Register through the same path the wizard uses; an
        # explicit decline stays green but names the recovery command after
        # completion.
        if [[ "$NO_INTERACT" -eq 1 ]] || prompt_register_service; then
          echo "no installed unit found — registering the Gru Command service…"
          install_service
        else
          registration_declined=1
        fi
        ;;
      foreign)
        err "refusing to restart unrelated service unit: $(service_target)"
        exit 1
        ;;
      owned) restart_owned_service ;;
    esac
    echo "update complete; existing config preserved: $INSTANCE_DIR/config.toml"
    echo "new defaults for settings you never changed are applied when the service starts; the board lists them"
    # Completion honesty: after a decline nothing is installed or running.
    # The hint must work from the directory the OPERATOR launched from —
    # build_product has already cd'd into the checkout, so compare against
    # the launch directory, not the current one (a piped re-exec from
    # elsewhere gets the absolute path).
    if [[ "$registration_declined" -eq 1 ]]; then
      local service_hint="./install.sh"
      # Same-file test (dev+ino), not a path compare: bash's REPO_ROOT and
      # the launch dir can disagree on symlink depth (macOS /var vs
      # /private/var).
      [[ "$LAUNCH_PWD/install.sh" -ef "$REPO_ROOT/install.sh" ]] || service_hint="$REPO_ROOT/install.sh"
      echo "no service installed or running — $service_hint --service registers it later"
    fi
    return 0
  fi

  local wizard_args=()
  [[ "$NO_INTERACT" -eq 1 ]] && wizard_args+=(--no-interact)
  [[ "$FORCE" -eq 1 ]] && wizard_args+=(--force)
  [[ "$ANSWERS_SET" -eq 1 ]] && wizard_args+=(--answers "$ANSWERS")
  if [[ "$NO_INTERACT" -eq 0 && "$FORCE" -eq 0 && "$ANSWERS_SET" -eq 0 ]]; then
    exec "$NODE_BIN" dist/wizard/main.js
  fi
  exec "$NODE_BIN" dist/wizard/main.js "${wizard_args[@]}"
}

case "$MODE" in
  print)
    # Rendering remains side-effect-free and does not demand an FD probe.
    [[ "$OS" != "darwin" ]] || resolve_python_bin || true
    case "$OS" in
      darwin) render_unit "$REPO_ROOT/install/launchd/$LABEL.plist.template" "$NODE_BIN" "$REPO_ROOT" "$INSTANCE_DIR" ;;
      linux) render_unit "$REPO_ROOT/install/systemd/gru-command.service.template" "$NODE_BIN" "$REPO_ROOT" "$INSTANCE_DIR" ;;
    esac
    ;;
  uninstall)
    case "$OS" in
      darwin) uninstall_launchd ;;
      *) uninstall_systemd ;;
    esac
    unlink_cli
    ;;
  start) start_service ;;
  stop) stop_service ;;
  restart) restart_service_now ;;
  service)
    if ! node_ok; then
      err "node >= 22.19 required, found $("$NODE_BIN" --version) — upgrade Node.js first"
      exit 1
    fi
    preflight_python
    # E7 contract: dist/ must exist — the service runs node dist/main.js.
    if [[ ! -f "$REPO_ROOT/dist/main.js" ]]; then
      err "dist/main.js not found — run 'npm install && npm run build' in $REPO_ROOT first"
      exit 1
    fi
    install_service
    # The launcher follows the unit to this node and instance.
    link_cli
    ;;
  setup)
    run_setup
    ;;
esac
