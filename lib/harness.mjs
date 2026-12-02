// Harness -> launch command. The launcher (`bin/fleet up`) is the only caller, but the table lives
// here so it can be tested without executing the CLI: `bin/fleet` parses argv at module scope, so
// importing it runs it.
//
// A harness missing from this table is not a soft failure — `seatCommand` throws, and the fleet's
// launch stops with "unknown harness <name>" before any terminal is created.

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Resume flags verified against each CLI's --help. A flag that opens an interactive picker cannot
// be used here: `up` runs non-interactively, so a recorded id must go through a flag that takes it.
const HARNESS = {
  claude: (id) => (id ? `claude --resume ${q(id)}` : "claude"),
  codex: (id) => (id ? `codex resume ${q(id)}` : "codex"),
  grok: (id) => (id ? `grok --resume ${q(id)}` : "grok"),
  cursor: (id) => (id ? `cursor-agent --resume ${q(id)}` : "cursor-agent"),
  opencode: (id) => (id ? `opencode --session ${q(id)}` : "opencode"),
  // pi (pi-coding-agent): `--session <path|id>` takes a session file or partial UUID. `--resume` is
  // interactive selection, so a recorded id must go through --session to stay non-interactive.
  pi: (id) => (id ? `pi --session ${q(id)}` : "pi"),
  agy: (id) => (id ? `agy --conversation ${q(id)}` : "agy"),
  hermes: (id) => (id ? `hermes --resume ${q(id)}` : "hermes"),
};

export const HARNESS_NAMES = Object.keys(HARNESS);

// Fresh unless `resume` is explicitly true AND a session is recorded.
export function seatCommand(spec, { resume = false } = {}) {
  const build = HARNESS[spec.harness];
  if (!build) throw new Error(`${spec.seat}: unknown harness ${spec.harness}`);
  return `cd ${q(spec.cwd)} && ${build(resume ? spec.session || null : null)}`;
}
