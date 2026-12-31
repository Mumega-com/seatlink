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

  [ -n "${HOME:-}" ] || stop 'HOME is not set, so nothing was installed.'
  [ -d "${TMPDIR:-/tmp}" ] || stop "The temporary folder ${TMPDIR:-/tmp} is not there, so nothing was installed."

  case "$(uname -s)" in
    Darwin) get='On macOS, get Node 22 or later from https://nodejs.org (or: brew install node), then run this again.' ;;
    Linux) get="On Linux, get Node 22 or later from https://nodejs.org/en/download or your distribution's Node package, then run this again." ;;
    *) stop 'Seatlink runs on macOS and Linux only, so nothing was installed.' ;;
  esac
  command -v node >/dev/null 2>&1 || stop "Node and npm were not found. $get"
  command -v npm >/dev/null 2>&1 || stop 'npm was not found. Some systems ship it apart from Node (on Debian, the npm package). Get it, then run this again.'
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' </dev/null || stop "The Node on this computer is older than 22. $get"
  command -v curl >/dev/null 2>&1 || stop 'curl was not found, so nothing was installed.'

  stage=''
  work=$(mktemp -d "${TMPDIR:-/tmp}/seatlink-install.XXXXXX") || stop 'No temporary folder could be made, so nothing was installed.'
  trap 'rm -rf "$work" ${stage:+"$stage"}' EXIT
  trap 'exit 1' HUP INT TERM

  file="$work/mupot-seatlink-$VERSION.tgz"
  curl --proto "=${BASE%%:*}" -fsSL -o "$file" "$BASE/v$VERSION/mupot-seatlink-$VERSION.tgz" </dev/null || stop 'Seatlink could not download its package, so nothing was installed.'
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
    const { findOtherServers, serviceStatus, serviceProgram } = await import(pathToFileURL(process.argv[1]).href);
    const own = await serviceStatus();
    const all = await findOtherServers({ ownPid: own.pid });
    const found = all.filter((f) => !f.startsWith("seatlink could not"));
    const unread = all.find((f) => /^seatlink could not (read|check whether) /.test(f));
    if (found.length) {
      console.error(`Seatlink is set up on this computer by hand (${found.join("; ")}), so it is left alone and nothing was installed.`);
      process.exit(1);
    }
    if (unread) {
      const todo = unread.startsWith("seatlink could not read ") ? "Make it readable" : "Look at it with systemctl --user status";
      console.error(`${unread.replace(/^s/, "S")}, so nothing was installed. ${todo}, then run this again.`);
      process.exit(1);
    }
    if (own.owned) {
      const { existsSync, readFileSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      const program = serviceProgram(readFileSync(own.file, "utf8"));
      const at = /^(\/.*)\/lib\/node_modules\/mupot-seatlink\/run-headless\.mjs$/.exec(program ?? "");
      if (at) console.log(at[1]);
      else {
        const dir = program ? dirname(program) : "";
        console.error(dir && existsSync(join(dir, ".git"))
          ? `The Seatlink service on this computer runs from a git checkout (${dir}), so it is left alone and nothing was installed. Update it with git.`
          : `The Seatlink service on this computer runs ${program ?? `what ${own.file} says`}, which is not an npm installation, so it is left alone and nothing was installed.`);
        process.exit(1);
      }
    }
  ' "$work/package/lib/setup/service-install.mjs" </dev/null) || exit 1

  share="$HOME/.local/share/seatlink"
  link="$HOME/.local/bin/seatlink"
  prefix=$(npm prefix -g </dev/null)
  # ~/.local/bin/seatlink is ours to write only when it is not there, or is our own link.
  our_link=''
  if [ ! -e "$link" ] && [ ! -L "$link" ]; then
    our_link=yes
  elif [ -L "$link" ]; then
    case "$(readlink "$link" || true)" in "$share"/*) our_link=yes ;; esac
  fi
  bin=''
  have=''
  at=''
  for b in "${there:+$there/bin/seatlink}" "$(command -v seatlink || true)" "$prefix/bin/seatlink" "$share/bin/seatlink" "$link"; do
    # Only ours counts: it answers as Seatlink does, and the folder it names holds our package.
    if [ -n "$b" ] && [ -x "$b" ] && have=$("$b" version </dev/null 2>/dev/null) && at=$(node -e '
      const at = /^seatlink \S+ \((?:package|checkout): (.*)\)/.exec(process.argv[1])?.[1];
      if (!at || JSON.parse(require("node:fs").readFileSync(`${at}/package.json`, "utf8")).name !== "mupot-seatlink") process.exit(1);
      console.log(at);
    ' "$have" </dev/null 2>/dev/null); then
      bin=$b
      break
    fi
  done
  # A file of yours that only passes the command on is not written to; Seatlink's own program is used.
  if [ "$bin" = "$link" ] && [ -z "$our_link" ] && [ -x "$share/bin/seatlink" ]; then bin="$share/bin/seatlink"; fi

  if [ -n "$bin" ]; then
    # npm has to work on the folder the service's installation is in.
    if [ "$bin" = "${there:+$there/bin/seatlink}" ]; then export npm_config_prefix="$there"; fi
    case "$have" in
      *'(checkout'*) stop "Seatlink runs here from a git checkout ($bin), so it is left alone. Update it with git." ;;
      "seatlink $VERSION "*) echo "Seatlink $VERSION is installed already." ;;
      *)
        modules=$(dirname "$at")
        [ -w "$modules" ] || stop "The Seatlink in $modules cannot be changed by your user, so it is left alone. Update it the way it was installed."
        # The installed Seatlink updates itself, and restarts the service it set up.
        "$bin" update --file "$file" --sha256 "$SHA256" --yes </dev/null || exit 1
        ;;
    esac
  elif writable "$(npm root -g </dev/null)" && writable "$prefix/bin"; then
    npm install -g --ignore-scripts "$file" </dev/null || stop 'npm could not install the package; its message is above.'
    # Ask where the program is: not every npm puts its command where `npm prefix -g` says.
    root=$(npm root -g </dev/null)
    bin="$prefix/bin/seatlink"
    [ -x "$bin" ] || bin="$root/mupot-seatlink/cli/seatlink.mjs"
    [ -x "$bin" ] || bin=$(command -v seatlink || true)
    { [ -n "$bin" ] && "$bin" version </dev/null >/dev/null 2>&1; } || stop "npm said it installed Seatlink, but it is not in $root and no seatlink is in your PATH."
  else
    if [ -e "$share" ] && [ ! -d "$share/lib/node_modules/mupot-seatlink" ]; then
      stop "$share is not Seatlink's, so nothing was installed. Move it away and run this again."
    fi
    mkdir -p "$HOME/.local/share" "$HOME/.local/bin"
    # Built beside its place and moved there whole.
    stage="$HOME/.local/share/.seatlink-new.$$"
    npm install -g --ignore-scripts --prefix "$stage" "$file" </dev/null || stop 'npm could not install the package; its message is above.'
    rm -rf "$share"
    mv "$stage" "$share"
    stage=''
    bin="$share/bin/seatlink"
    [ -x "$bin" ] || stop "npm said it installed Seatlink, but it is not in $share."
  fi

  if [ -x "$share/bin/seatlink" ] && { [ "$bin" = "$share/bin/seatlink" ] || [ "$bin" = "$link" ]; }; then
    if [ -n "$our_link" ]; then
      mkdir -p "$HOME/.local/bin"
      ln -sfn "$share/bin/seatlink" "$link"
      bin=$link
      case ":$PATH:" in
        *":$HOME/.local/bin:"*) ;;
        *) echo 'So that your shell finds `seatlink`, add this to its start-up file: export PATH="$HOME/.local/bin:$PATH"' ;;
      esac
    else
      echo "$link is not Seatlink's, so it was left as it is; the command is at $share/bin/seatlink"
      bin="$share/bin/seatlink"
    fi
  fi

  name=$bin
  if [ "$(command -v seatlink || true)" = "$bin" ]; then name=seatlink; fi
  # So that the line below can be pasted when the path has a blank or the like.
  case "$name" in
    *[!A-Za-z0-9_./@:+-]*) name=$(node -e 'console.log(`\x27${process.argv[1].replaceAll("\x27", "\x27\\\x27\x27")}\x27`)' "$name" </dev/null) ;;
  esac
  rm -rf "$work"
  # The script came in through a pipe, so the terminal itself is the input of `connect`.
  if [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then
    exec "$bin" connect </dev/tty
  fi
  echo "To finish, run this in a terminal: $name connect"
}

main "$@"
