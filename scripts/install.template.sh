#!/bin/sh
# Installs Seatlink for your user and starts `seatlink connect`. No sudo, no Node install.
# The release step makes install.sh from this template and writes one version and its SHA-256 into it.
# Source: https://github.com/Mumega-com/seatlink
# Everything runs from main(), called on the last line: a download that breaks off runs nothing.

stop() {
  echo "$1" >&2
  exit 1
}

# Can a folder be written to (or made)?
writable() {
  dir=$1
  while [ ! -e "$dir" ]; do dir=$(dirname "$dir"); done
  [ -w "$dir" ]
}

main() {
  VERSION='@VERSION@'
  SHA256='@SHA256@'
  BASE='@BASE@'
  set -eu

  echo "This installs Seatlink $VERSION for your user (no sudo) and then connects this computer; the source is at https://github.com/Mumega-com/seatlink"

  case "$(uname -s)" in
    Darwin) get='On macOS, get Node 22 or later from https://nodejs.org (or: brew install node), then run this again.' ;;
    Linux) get="On Linux, get Node 22 or later from https://nodejs.org/en/download or your distribution's Node package, then run this again." ;;
    *) stop 'Seatlink runs on macOS and Linux only, so nothing was installed.' ;;
  esac
  { command -v node && command -v npm; } >/dev/null 2>&1 || stop "Node and npm were not found. $get"
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' </dev/null || stop "The Node on this computer is older than 22. $get"
  command -v curl >/dev/null 2>&1 || stop 'curl was not found, so nothing was installed.'

  stage=''
  work=$(mktemp -d "${TMPDIR:-/tmp}/seatlink-install.XXXXXX")
  trap 'rm -rf "$work" ${stage:+"$stage"}' EXIT
  trap 'exit 1' HUP INT TERM

  file="$work/mupot-seatlink-$VERSION.tgz"
  curl -fsSL -o "$file" "$BASE/v$VERSION/mupot-seatlink-$VERSION.tgz" </dev/null || stop 'Seatlink could not download its package, so nothing was installed.'
  if command -v sha256sum >/dev/null 2>&1; then
    sum=$(sha256sum <"$file")
  else
    sum=$(shasum -a 256 <"$file")
  fi
  [ "${sum%% *}" = "$SHA256" ] || stop 'The downloaded package does not match its checksum, so nothing was installed.'
  tar -xzf "$file" -C "$work"

  # A service set up by hand stays as it is. The package's own code looks for one. For a service of
  # Seatlink's own, it prints the folder it was installed into: under another Node version, for one.
  there=$(node --input-type=module -e '
    const { pathToFileURL } = await import("node:url");
    const { findOtherServers, serviceStatus } = await import(pathToFileURL(process.argv[1]).href);
    const own = await serviceStatus();
    const found = (await findOtherServers({ ownPid: own.pid })).filter((f) => !f.startsWith("seatlink could not"));
    if (found.length) {
      console.error(`Seatlink is set up on this computer by hand (${found.join("; ")}), so it is left alone and nothing was installed.`);
      process.exit(1);
    }
    if (own.owned) {
      const { readFileSync } = await import("node:fs");
      const at = /(?:"|<string>)(\/[^"<>%\\]*)\/lib\/node_modules\/mupot-seatlink\/run-headless\.mjs(?:"|<\/string>)/.exec(readFileSync(own.file, "utf8"));
      if (at) console.log(at[1]);
    }
  ' "$work/package/lib/setup/service-install.mjs" </dev/null) || exit 1

  share="$HOME/.local/share/seatlink"
  link="$HOME/.local/bin/seatlink"
  prefix=$(npm prefix -g </dev/null)
  bin=''
  have=''
  for b in "${there:+$there/bin/seatlink}" "$(command -v seatlink || true)" "$prefix/bin/seatlink" "$link" "$share/bin/seatlink"; do
    if [ -n "$b" ] && [ -x "$b" ] && have=$("$b" version </dev/null 2>/dev/null); then
      bin=$b
      break
    fi
  done

  if [ -n "$bin" ]; then
    # npm has to work on the folder the service's installation is in.
    if [ "$bin" = "${there:+$there/bin/seatlink}" ]; then export npm_config_prefix="$there"; fi
    case "$have" in
      *'(checkout'*) stop "Seatlink runs here from a git checkout ($bin), so it is left alone. Update it with git." ;;
      "seatlink $VERSION "*) echo "Seatlink $VERSION is installed already." ;;
      *)
        modules=$(node -e 'const p = require("node:path"); console.log(p.resolve(require("node:fs").realpathSync(process.argv[1]), "../../.."))' "$bin" </dev/null)
        [ -w "$modules" ] || stop "The Seatlink in $modules cannot be changed by your user, so it is left alone. Update it the way it was installed."
        # The installed Seatlink updates itself, and restarts the service it set up.
        "$bin" update --file "$file" --sha256 "$SHA256" --yes </dev/null || exit 1
        ;;
    esac
  elif writable "$(npm root -g </dev/null)" && writable "$prefix/bin"; then
    npm install -g --ignore-scripts "$file" </dev/null || stop 'npm could not install the package; its message is above.'
    bin="$prefix/bin/seatlink"
  else
    if [ -e "$share" ] && [ ! -d "$share/lib/node_modules/mupot-seatlink" ]; then
      stop "$share is not Seatlink's, so nothing was installed. Move it away and run this again."
    fi
    if [ -e "$link" ] || [ -L "$link" ]; then
      case "$(readlink "$link" || true)" in
        "$share"/* | *mupot-seatlink*) ;;
        *) stop "$link is not Seatlink's, so nothing was installed. Move it away and run this again." ;;
      esac
    fi
    mkdir -p "$HOME/.local/share" "$HOME/.local/bin"
    # Built beside its place and moved there whole.
    stage="$HOME/.local/share/.seatlink-new.$$"
    npm install -g --ignore-scripts --prefix "$stage" "$file" </dev/null || stop 'npm could not install the package; its message is above.'
    rm -rf "$share"
    mv "$stage" "$share"
    stage=''
    bin="$share/bin/seatlink"
  fi

  if [ -x "$share/bin/seatlink" ] && { [ "$bin" = "$share/bin/seatlink" ] || [ "$bin" = "$link" ]; }; then
    mkdir -p "$HOME/.local/bin"
    ln -sfn "$share/bin/seatlink" "$link"
    bin=$link
    case ":$PATH:" in
      *":$HOME/.local/bin:"*) ;;
      *) echo 'So that your shell finds `seatlink`, add this to its start-up file: export PATH="$HOME/.local/bin:$PATH"' ;;
    esac
  fi

  name=$bin
  if [ "$(command -v seatlink || true)" = "$bin" ]; then name=seatlink; fi
  rm -rf "$work"
  # The script came in through a pipe, so the terminal itself is the input of `connect`.
  if [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then
    exec "$bin" connect </dev/tty
  fi
  echo "To finish, run this in a terminal: $name connect"
}

main "$@"
