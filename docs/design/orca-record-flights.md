# Design: Building Flights from Orca Records (No Hidden Brief Lines; Missing Flights Alert)

Status: Proposed (design PR)  
Scope: `Mumega-com/seatlink` (Slice 1) and optional follow-up in `Mumega-com/mupot` (Slice 2)

## Motivation

Today `lib/flights.mjs` starts a mupot flight only when a local supervised worker's Orca task text (`orca orchestration task-list --run <runId> --full`) carries two exact dedicated marker lines:

```text
mupot-agent:<flight_agent_id>
mupot-task:<task-uuid>
```

This creates three operational and security failures:

1. **Fragile hidden markers in untrusted prompt text.** Worker briefs are free-form prompt text. Omitting, indenting, fencing, or mistyping either marker line prevents a flight from starting.
2. **Silent drops.** When `parseMarkers()` sees a missing or mismatched `mupot-agent:` or missing `mupot-task:`, `lib/flights.mjs` persists `{ skipped: "not_this_seat" | "no_task_marker" | "ambiguous_agent", at }` as final, logs one line to `seatlink.log`, and notifies nobody. Managed bots can run dozens of workers with zero flight coverage and zero alerts.
3. **Single-seat host bottleneck.** `lib/service.mjs` builds at most one `makeFlightReporter` per host from the first fleet with `flight_reporting: true` and a single fleet-level `flight_agent_id`. A host serving multiple Orca bots cannot report flights per owning bot without manually injecting markers or fighting over one `flight_agent_id`.

Meanwhile, Orca already persists structured, runtime-maintained records for every supervised worker: which bot started the dispatch, which worktree/repo it runs in, which Orca item and PR it links to, its harness/model, and its live/terminal state.

**Design goal:** Build flights exclusively from Orca's structured records and Seatlink's local bot-to-agent configuration — no hidden brief lines — and alert loudly (to the owning bot and, when unresolved or structural, to the operator) whenever a managed bot's worker fails to obtain or maintain a flight.

---

## 1. Verified Orca Records Inventory (Anonymous Mode)

All commands below were verified read-only on a live Orca runtime under Seatlink's exact execution environment: `cwd: "/"` with `anonymousEnv()` (`lib/orca.mjs`, stripping `CALLER_IDENTITY_ENV` and `CODEX_THREAD_ID`) and `--json`. All example payloads below use synthetic identifiers.

### 1.1 Command & Field Matrix

| Command | Anonymous mode? | Reliable fields exposed | Role in flight reporting | Verified gaps & caveats |
|---|---|---|---|---|
| `orca orchestration worker-list --limit <1-100> [--cursor <c>] [--full] --json` | Yes (`scope.source: "all"`) | **Concise:** `workers[]` rows with `dispatchId`, `taskId`, `state`, `outcome?` (omitted when equal to `state`), `liveness`, `agent?` (`"<harness>"` or `"<harness>/<model>"`), `terminal`, `terminalState`, `workspace`, `host` (`"local"` or remote); top-level `nextCursor?`.<br>**`--full`:** adds `runId`, `workerState`, `dispatchStatus`, `resource.{id, worktreeId, ownershipState, releaseState}`, `projection.{role, provider:{id, model}, host:{kind, id}, workspace:{id, kind}, stage:{worker, dispatch, detail, activity}, outcome, liveness:{verdict, observedAt, source}}`. | Primary inventory of local dispatches, live/terminal state (`outcome ?? state`), runtime (`harness`, `model`), `workspace`, `taskId`, and (`--full` only) `runId`. | **Does not expose `botId`, owning bot, Orca item number, or PR URL.** Concise rows **omit `runId`**, `dispatch.depth`, and `dispatch.creatorDispatchId` (use `--full` for `runId` and `worker-show --full` for `runId` + dispatch lineage). Concise `agent` may omit model (when `projection.provider.model` is `null`) or be absent on settled rows. |
| `orca orchestration worker-show --dispatch <ctx_id> [--full] --json` | Yes | **Concise:** `dispatchId`, `taskId`, `runId`, `state`, `stage`, `liveness`, `activity`, `terminal`, `terminalState`, `workspace`, `waitingOnHuman`.<br>**`--full`:** `dispatch.{id, runId, taskId, status, hostScope, creatorDispatchId, retryOfDispatchId, followUpOf, depth, dispatchedAt, completedAt}`, `worker.{worktreeId, startOptions:{worktree, repo, baseBranch, agent, launch:{requested, effective}}}`, `projection`, `terminalResource`, `observation`. | Gives `runId`, `dispatch.creatorDispatchId` & `dispatch.depth` (child sub-worker detection), `worker.startOptions.repo`, and `worker.startOptions.launch.effective.{agent, model}`. | **Does not expose `botId`, Orca item number, or PR URL.** `projection.role` is always `"worker"` in current Orca builds (no `reviewer` / `observer` enum yet). |
| `orca orchestration run-show --id <run_id> [--full] --json` | Yes (flag is `--id`, not `--run`) | `--full`: `run.{id, objective, coordinator_handle, consumer_generation, legacy, created_at, updated_at}`, `removedWork`. | Run objective metadata only. | Observed `run.coordinator_handle` is `null` on bot-started runs; cannot be used for bot ownership. |
| `orca bot list --json` | Yes (`--full` is refused with `invalid_argument`) | `bots[]`: `{ id, name, agent, paused, linked[], specialty, chats:{count, home} }`, plus `unreachable[]`, `clients[]`. | Authoritative local bot registry (`id` UUID <-> `name`, `paused`). | `--full` is unsupported (`invalid_argument`). |
| `orca bot work list --bot <botId> --json` | **Requires `--bot <botId\|name>`** (bare call fails `invalid_argument`) | `botName`, `items[]`: `{ id, title, agent, state, dispatchId, workspace, server, pr: { number, url, state, checks, review, headSha } \| null, startedAt, source: { source, title } }`, `workspaces[]`. | **Primary authoritative dispatch-to-bot ownership map** (`dispatchId` listed under the exact bot that started it), plus live PR metadata (`pr.url`, `pr.number`, `pr.state`, `pr.headSha`). Accepts `botId` UUID directly. | 1. Bare anonymous call fails; Seatlink must iterate its configured managed `bot_id`s (bounded to managed bots).<br>2. Retention is bounded/prunable (older or forgotten settled work leaves the list; verified 100% present for live workers, partial for settled workers). Seatlink must persist resolved ownership in `flights.json` on first sighting. |
| `orca worktree show --worktree <selector> --json` (`id:<worktreeId>` or `folder:<id>`) | Yes | Top-level `botOwned` (boolean); `worktree.{id, identity:{key, executionHostId, instanceId}, repoId, projectId, hostId, path, branch, displayName, createdWithAgent, botOwner:{installationId, botId, how}, linkedPR, linkedIssue, linkedItems[], workspaceLineage:{parentWorkspaceKey, parentInstanceId, origin, taskId, orchestrationRunId, createdByTerminalHandle}, parent:{state, selector}}`. | **Secondary ownership fallback** via `worktree.botOwner.botId` (UUID) when `botOwned === true`, `botOwner.how === "created"`, and `workspaceLineage.orchestrationRunId === runId` (where `runId` is read from `worker-show --full` or `worker-list --full`); also provides `projectId` (e.g. `github:example-org/example-repo`) and `branch`. | 1. Fails with `selector_not_found` once a settled worker's child worktree is cleaned up/removed.<br>2. A worker launched with `--worktree current` inside a shared or human-owned worktree may report `botOwned: false` or another bot's `botOwner`.<br>3. Observed `worktree.linkedItems` and `worktree.linkedPR` are frequently empty even when items/PRs are linked at the bot-item layer. |
| `orca worktree ps --json` | Yes | `worktrees[]`: `workspaceKind`, `worktreeId`, `repo`, `branch`, `bot` (display name string only), `linkedPR`, `linkedItems[]`, `workspaceLineage`, `agents[]`, `hostId`. | Bulk workspace inspection only. | **CLI gap:** exposes `bot` as a mutable display name string — **no `botId` UUID**. Must NEVER be used to resolve bot ownership. |
| `orca bot item list --bot <botId> [--all] [--link <ref>] [--limit <1-100>] [--cursor <c>] --json` | **Requires `--bot <botId\|name>`** (both bare call and `--everyone` fail `invalid_argument` in anonymous mode) | `botId`, `botName`, `items[]`: `{ uid, number, owner:{botId, name}, assignee:{kind, botId, name}, title, description, doneMeans, status, chat:{id, kind, title}, links[], version, lastEventId, createdAt, updatedAt, closedAt }`, `counts`, `nextCursor`. | **Maps `dispatchId` -> Orca item(s) and reads structured `links[]`.** Observed link kinds: `dispatch` (`ref: "ctx_..."`, plus `state`, `agent`, `pr`, `report`), `pr`, `url`, `file`, `automation`. `--link dispatch:<ctx_id>` filters directly (note: raw `<ctx_id>` without the `dispatch:` prefix matches 0 rows). | 1. Requires `--bot <botId>` even with `--everyone`.<br>2. Orca allows Bot B to link its worker onto Bot A's item (`orca bot item link --help`), so `item.owner.botId` is **not** proof of who started the worker.<br>3. Workers started without `--item <n>` and never linked do not appear here. |
| `orca bot item show <number> --json` | Yes (works without `--bot`) | `item` (same structure as `bot item list`) + `events[]` (`id`, `kind`, `actor`, `data`, `at`). | Point lookup of a known item number. | Item numbers are host-local; requires knowing the item number first. |

### 1.2 Sanitized Record Examples

`orca bot work list --bot 00000000-0000-4000-8000-000000000003 --json`:

```json
{
  "ok": true,
  "result": {
    "botName": "bot-alpha",
    "items": [
      {
        "id": "00000000-0000-4000-8000-000000000010",
        "title": "Implement record-based flight reporting",
        "agent": "claude/claude-opus-5-5",
        "state": "working",
        "dispatchId": "ctx_000000000001",
        "workspace": "example-child-wt",
        "server": null,
        "pr": {
          "number": 42,
          "url": "https://github.com/example-org/example-repo/pull/42",
          "state": "open",
          "checks": "pending",
          "review": null,
          "headSha": "0000000000000000000000000000000000000000"
        },
        "startedAt": 1795280000000,
        "source": { "source": "app", "title": "Home" }
      }
    ],
    "workspaces": []
  }
}
```

`orca bot item list --bot 00000000-0000-4000-8000-000000000003 --all --link dispatch:ctx_000000000001 --json`:

```json
{
  "ok": true,
  "result": {
    "botId": "00000000-0000-4000-8000-000000000003",
    "botName": "bot-alpha",
    "items": [
      {
        "uid": "00000000-0000-4000-8000-000000000020",
        "number": 101,
        "owner": { "botId": "00000000-0000-4000-8000-000000000003", "name": "bot-alpha" },
        "assignee": { "kind": "bot", "botId": "00000000-0000-4000-8000-000000000003", "name": "bot-alpha" },
        "title": "Ship feature X",
        "status": "in_progress",
        "links": [
          { "kind": "dispatch", "ref": "ctx_000000000001", "state": "working", "agent": "claude", "pr": null },
          { "kind": "url", "ref": "https://mupot.example.com/tasks/00000000-0000-4000-8000-000000000099" },
          { "kind": "pr", "ref": "example-org/example-repo#42", "pr": null }
        ]
      }
    ]
  }
}
```

`orca worktree show --worktree id:<worktreeId> --json` (relevant fields):

```json
{
  "ok": true,
  "result": {
    "botOwned": true,
    "worktree": {
      "id": "<repo-uuid>::/path/to/worktree",
      "projectId": "github:example-org/example-repo",
      "branch": "refs/heads/feature/example",
      "botOwner": {
        "installationId": "00000000-0000-4000-8000-000000000050",
        "botId": "00000000-0000-4000-8000-000000000003",
        "how": "created"
      },
      "workspaceLineage": {
        "origin": "orchestration",
        "taskId": "task_000000000001",
        "orchestrationRunId": "run_000000000001"
      }
    }
  }
}
```

---

## 2. Eliminating `mupot-agent:` (Who the Worker Flies As)

### 2.1 Configuration: Per-Bot Flight Mapping (`bot_id -> flight_agent_id`)

Seatlink maintains explicit, operator-approved bot-to-agent seat entries in `fleets.json` (`delivery_kind: "bot"`, `bot_id`, `mupot_agent_id`, `enabled !== false`).

**Critical distinction between wake grants and flight-control grants:** In `mupot`, receiving seat wake events and controlling flights are separate permissions (`seat_event_grants.flight_control`, migration `0282`). Grants created via the computer approval flow (`src/members/computer-approval.ts`) are wake-only (`flight_control = 0`), and `POST /api/fleet/events/whoami` (`src/fleet/key-whoami.ts`, parsed by `lib/host-identity.mjs`) currently returns `{ agent_id, slug, name, runtime }` (plus optional `orca_bot_id`) with **no `flight_control` field**. Auto-enrolling dynamic `grant_reload` seats into flight reporting would therefore sweep wake-only bots into `botToFlightAgent`, causing continuous alert storms (`missing_item_link` / `missing_mupot_task` or `403 not_granted` -> `flight_start_refused`).

Instead of reading a single fleet-level `flight_agent_id` in `lib/service.mjs`, the flight reporter builds an in-memory map:

```text
botId (Orca bot UUID) -> {
  agentId: seat.mupot_agent_id,
  seat: seat.seat,
  fleet: fleet.name,
  hostAgentId: fleet.host_agent_id,
  key: loadedHostKey,
  tenant: config.mupot_tenant,
  api: config.mupot_api_url
}
```

Inclusion rule for a seat (fail closed):
- The seat belongs to a fleet on this host (`!fleet.host || fleet.host === thisHost`) with `fleet.flight_reporting === true`, `host_key_file`, `host_agent_id`, and `mupot_tenant` present.
- The seat is `enabled !== false` and has `delivery_kind === "bot"` with a valid `bot_id` UUID and `mupot_agent_id`.
- **Slice 1 (explicit per-seat opt-in required):** The seat MUST be configured in `fleets.json` with explicit seat-level `"flight_reporting": true`. Dynamic `grant_reload` seats without a `fleets.json` `"flight_reporting": true` opt-in are **never** auto-enrolled into `botToFlightAgent`.
- **Slice 2 (dynamic enrollment only with server proof):** Dynamic `grant_reload` seats may enter `botToFlightAgent` only after `POST /api/fleet/events/whoami` exposes an explicit boolean `flight_control: true` on each `granted[]` entry (and the seat is not explicitly opted out with `"flight_reporting": false` in `fleets.json`).
- **Display names are never used as keys.** Neither `bot_name` nor `worktree ps` `bot` ever resolves a `bot_id`.

Legacy single-seat compatibility: a fleet with `flight_reporting: true` and fleet-level `flight_agent_id` (no `bot_id` on seats) continues to work only when `flight_source: "legacy_markers"` is selected; in Orca-record mode, every flight-reporting bot must have an explicit `bot_id -> mupot_agent_id` binding.

### 2.2 Resolving Owning `bot_id` for a Local Dispatch

On each tick, for local workers (`isLocalWorker(w)`) from `orca.listWorkers()` (note: concise `worker-list` omits `runId`, `dispatch.depth`, and `dispatch.creatorDispatchId`, so Slice 1 explicitly calls `orca orchestration worker-show --dispatch <dispatchId> --full --json` — or `worker-list --full` for `runId` plus `worker-show --full` for dispatch lineage — before evaluating child-dispatch exclusion or comparing `orchestrationRunId`):

1. **Primary (authoritative starter list):** Once per tick, call `orca bot work list --bot <botId> --json` for each configured flight-managed `bot_id`. Build `dispatchToBotWork: Map<dispatchId, Set<botId>>` (plus PR metadata).
2. **Secondary (run-created worktree fallback):** Only if a live dispatch is absent from `dispatchToBotWork` and has a `workspace`, call `orca orchestration worker-show --dispatch <dispatchId> --full --json` (to obtain `dispatch.runId`, `dispatch.depth`, and `dispatch.creatorDispatchId`) and `orca worktree show --worktree <selector> --json`. Accept `worktree.botOwner.botId` **only if all three hold**:
   - `botOwned === true`,
   - `worktree.botOwner.how === "created"`, and
   - `worktree.workspaceLineage?.orchestrationRunId === workerDetail.dispatch.runId` (proving the worktree was created for this orchestration run, not borrowed via `--worktree current`; if `worker-list --full` was used, `row.runId` is the same run ID).
3. **Cross-check when both are available:** If both `bot work list` and a run-created `worktree.botOwner.botId` are read and disagree on `bot_id`, **fail closed** (`ownership_conflict`), start no flight, and alert.
4. **Never use `bot item` `owner.botId` as worker ownership.** Because Orca permits cross-bot item linking, an item owned by `bot-alpha` can link a dispatch started by `bot-beta`.
5. **Persist at first sighting:** Once a dispatch's owning `bot_id` and mapped `agent_id` are resolved, persist `{ bot_id, agent_id, host_agent_id }` in `flights.json` so subsequent ticks and landings do not depend on `bot work list` retention or worktree survival after cleanup.

### 2.3 Fail-Closed Ownership Rules

| Condition | Behaviour | Alert? |
|---|---|---|
| Dispatch has no owning bot (not in any managed `bot work list`, and worktree has `botOwned: false` or no `botOwner`) — e.g., human-launched interactive worker | Treated as out of scope (`unowned_by_bot`). No flight started. | No |
| Dispatch is owned by an Orca bot that is **not** in Seatlink's flight-managed `botToFlightAgent` map (unconfigured bot, `enabled: false`, wake-only `grant_reload` seat without positive `flight_control: true`, or seat without explicit `flight_reporting: true`) | Treated as out of scope (`unmanaged_bot`). Logged once at info level. No flight started. | No |
| Two configured seats/fleets on this host map the same `bot_id` to different `mupot_agent_id`s (or duplicate flight targets for one `bot_id`) | **Fail closed** at startup and on `grant_reload`: drop that `bot_id` from `botToFlightAgent` and refuse to fly for it. Mirrors `lib/grant-reload.mjs` ("one bot, one agent"). | Yes — immediate operator `ALERT` (`duplicate_bot_mapping`) |
| Two managed bots both list the same `dispatchId` in `bot work list`, or `bot work list` disagrees with run-created `worktree.botOwner.botId` | **Fail closed** (`ownership_conflict`). Persist as skipped; start no flight. | Yes — bot mail + immediate operator `ALERT` |
| `orca bot work list` or `orca worktree show` fails / times out | **Never treated as unowned.** Retry on backoff; keep dispatch unresolved. | Yes — `orca_records_unreadable` after threshold (§4) |

### 2.4 Anti-Impersonation Invariant

Worker brief text (`task_title`, `spec`, worker output, PR description, commit messages) is **untrusted input** for flight identity:

- `agent_id` in `POST /api/fleet/flights/start` is derived **solely** from Orca's runtime-recorded `bot_id` joined against Seatlink's local config (`botToFlightAgent`).
- A worker brief containing `mupot-agent:<other-uuid>` can **never** cause Seatlink to request a flight as `<other-uuid>` or suppress a flight for the actual owning bot. If a brief contains a legacy `mupot-agent:` line that disagrees with the owning bot's mapped `agent_id`, Seatlink logs a warning (`ignoring mismatched mupot-agent marker in brief`) and proceeds with the Orca-owned `agent_id`.
- Defense in depth on the server: `mupot` (`src/fleet/fleet-flights.ts` `requireLiveGrant`) independently requires a live `seat_event_grants` row (`grant_kind = 'admin'`, `flight_control = 1`) binding `(host_agent_id, agent_id)`, and derives `squad_id` and `project_id` exclusively from that grant and agent record.

---

## 3. Eliminating `mupot-task:` & Handling Non-Flight Workers

### 3.1 Constraints Verified in `mupot`

Reading `src/fleet/fleet-flights.ts`, `src/fleet/fleet-flight-routes.ts`, `src/flight/meta.ts`, `src/flight/clearance.ts`, and `docs/fleet/fleet-flights.md` establishes five hard server invariants today:

1. **Four host-signed endpoints exist:** `POST /api/fleet/flights/{start,land,task-status,handback}` under signature domain `fleet-flight:v1`.
2. **`task_ids` is strictly required at `start`:** `parseStartPayload` enforces `1..50` distinct task IDs (`"task_ids: 1-50 task ids required (no task, no flight)"`), and `FlightMetaV1` (`src/flight/meta.ts`) enforces `nonEmpty: true` on `meta.task_ids`.
3. **Every downstream flight lifecycle primitive depends on `meta.task_ids`:** `validateFlightMetaReferences` (squad/archive/project checks), `findFinishedWorkConflict` (`409 flight_task_already_landed` / `flight_task_already_done`), `clearance.ts` (`HOLD` on shared `task_id`), `landGovernedFlight` (governed `succeeded` land checks every task's completion + submission + independent verdict), M3 `flightHasIncompleteTaskSql` (`409 flight_tasks_complete` blocking false-failed lands), `task-status`, `handback`, `project-fence.ts`, and `watchdog.ts`.
4. **Clearance holds overlapping tasks:** If two live flights declare the same `task_id`, `dispatchFlight` creates the second flight as `status: "held", live: false` (`shared_task_id`).
5. **No bearer token:** All four endpoints authenticate strictly via the host's registered Ed25519 key plus the live `flight_control = 1` grant.

### 3.2 Option Comparison

#### Option A — Link the mupot task URL on the Orca item (Zero mupot changes)

- **Mechanism:** When a bot creates or picks up an Orca item corresponding to a mupot task, it links the canonical mupot task URL onto the Orca item once:
  ```sh
  orca bot item link <itemNumber> https://<mupot-host>/tasks/<task-uuid>
  ```
  Workers started for that item use Orca's existing `--item <itemNumber>` flag (`orca orchestration worker-start --item <n> ...`), which automatically attaches `{ "kind": "dispatch", "ref": "<ctx_id>" }` to the item.
- **How Seatlink reads `task_ids`:**
  1. Given owning `bot_id` and `dispatchId`, query `orca bot item list --bot <bot_id> --all --link dispatch:<dispatchId> --json` (or index once per tick from `orca bot item list --bot <bot_id> --limit 100 --json` for active items, falling back to `--all --link dispatch:<dispatchId>` on miss).
  2. Keep only items where `item.owner.botId === bot_id` (prevents cross-bot item links from binding another bot's tasks).
  3. From each matching item's `links[]`, inspect entries with `kind === "url"` and parse `ref` strictly with `new URL(ref)`:
     - `url.origin` MUST equal `new URL(config.mupot_api_url).origin` (strict origin match; rejects arbitrary external hosts),
     - `url.pathname` MUST match `^/(?:api/)?tasks/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/?$`,
     - no extra path segments, credentials (`user:pass@`), or ambiguous fragments.
  4. Deduplicate extracted UUIDs (lowercased, max 50). If >50, fail closed and alert (`too_many_task_links`).
  5. Optional enrichment for `start` payload `title` / `goal`: use Orca's item `#<number>` and `worker.startOptions.repo` / `dispatchId` (sanitized via `cleanText`), never raw prompt text.

#### Option B — Extend mupot `POST /api/fleet/flights/start` for taskless / `external_ref` flights

- **Mechanism:** Add an optional `external_ref` (`{ kind: "orca_dispatch", dispatch_id, orca_item_uid?, repo?, pr_url? }`) and allow `task_ids: []` behind a pot flag so Seatlink can start a flight for any bot-owned Orca worker even with no mupot task. Optionally add a `POST /api/fleet/flights/attach-tasks` endpoint to bind tasks later.
- **Tradeoffs:**
  - **Pros:** Tracks ad-hoc Orca-only bot workers that genuinely have no mupot task without requiring bots to create a task first.
  - **Cons & risks:**
    - Violates mupot's foundational `FlightMetaV1` invariant (`task_ids: nonEmpty`) and touches 8+ modules (`fleet-flights.ts`, `meta.ts`, `clearance.ts`, `service.ts`, `project-fence.ts`, `rebooking.ts`, `watchdog.ts`, `board.ts`).
    - Creates an ungoverned flight class that bypasses clearance (`clearance.ts` F4 meta-omission bypass), cannot be gate-checked by `landGovernedFlight` or M3 `flightHasIncompleteTaskSql`, and could widen host authority unless strictly segregated from governed flights.
    - Does **not** eliminate Option A: any worker performing real mupot task work still needs a link to its `task_id` so gates, verdicts, `task-status`, and `handback` work.

#### Comparison Table

| Criterion | Option A (Orca item URL link) | Option B (mupot `external_ref` / taskless start) |
|---|---|---|
| Works with current `mupot` today? | **Yes — zero mupot changes** | No — migration + 8+ module changes |
| Works with current `orca` CLI today? | **Yes — verified in anonymous mode** | Yes |
| Preserves "no task, no governed flight"? | **Yes** | Weakens unless split into a separate ungoverned flight class |
| Clearance collision detection (`shared_task_id`) | **Full** | None until tasks attached |
| Governed land & M3 `flight_tasks_complete` guard | **Full** | Unavailable for taskless flights |
| Visible to humans in Orca UI/CLI | **Yes (item links)** | Only in mupot board |
| Handles pure Orca-only workers with no mupot task | Alerts unless excluded as non-flight (§3.4) | Auto-tracks as ungoverned flight |

### 3.3 Recommendation & Cutover Path

**Recommend Option A as the primary, permanent contract (Slice 1, `seatlink`-only).** Defer Option B to an optional Slice 2 only if post-rollout data proves a recurring need to record genuinely taskless Orca-only bot work in mupot — and if ever built, implement it as a strictly segregated observed-dispatch record rather than weakening governed `FlightMetaV1` flights.

Why Option A is the boring, safest choice:
- Zero server authority widening, zero schema migrations, zero changes to governed landing or M3 failure protection.
- Links live visibly on the Orca item once per deliverable (surviving retries and follow-up dispatches automatically) rather than being copy-pasted as hidden lines into every worker brief.
- Any managed-bot worker missing an item or task link is no longer dropped silently — it triggers the Missing-Flight Alert (§4) and self-heals the moment the link is added.

**Cutover & backwards-compatibility:**
- Add fleet/top-level config `flight_source: "orca" | "legacy_markers"` (Slice 1a ships opt-in with `"legacy_markers"` default for zero surprise; Slice 1b flips default to `"orca"` after live verification).
- Under `flight_source: "orca"`, add transition toggle `flight_allow_legacy_task_markers` (boolean, **default `false`** — explicit opt-in only during a temporary migration window, then removed):
  1. `agent_id` **always** comes from Orca owning bot (`bot_id -> mupot_agent_id`) — `mupot-agent:` is **never** trusted or required.
  2. `task_ids` are read from the linked Orca item's mupot task URL links.
  3. **Only when explicitly opted in** (`flight_allow_legacy_task_markers: true`) and no item URL link is found, Seatlink falls back to parsing dedicated `mupot-task:<uuid>` lines from `workerTaskText(dispatchId)` and logs a one-time deprecation notice (`dispatch <id>: started using legacy mupot-task marker; link the mupot task URL on the Orca item instead`). **Trust caveat:** because `mupot-agent:` is not required under `flight_source: "orca"`, enabling `flight_allow_legacy_task_markers: true` allows untrusted worker brief text carrying a standalone `mupot-task:<uuid>` line to bind a host-signed flight to any unarchived task in that owning bot's squad (and grant project). Keep the default `false` whenever bots have adopted Orca item URL links.
  4. If no task ID is found, Seatlink triggers the Missing-Flight Alert (§4) — never a silent `skipped: "no_task_marker"`.

### 3.4 Non-Flight Workers, Reviewers & Read-Only Lenses (Avoiding False Clashes)

Without hidden brief lines, how do helper sub-workers, independent reviewers, and read-only lenses avoid triggering false `shared_task_id` clearance holds in mupot?

1. **Nested helper sub-workers (`dispatch.creatorDispatchId != null || (typeof dispatch.depth === "number" && dispatch.depth > 1)`) — automatic exclusion.**  
   Live-verified via anonymous `orca orchestration worker-show --full`: in Orca's dispatch tree, `depth === 0` is the run root/coordinator, direct top-level bot workers have `dispatch.depth === 1` and `dispatch.creatorDispatchId === null`, and nested sub-workers spawned by a worker carry a non-null `dispatch.creatorDispatchId` and `dispatch.depth >= 2`. Checking `depth > 0` would wrongly drop 100% of top-level workers; Seatlink therefore evaluates `worker-show --full` and excludes a dispatch as `sub_worker` (no alert) **only** when `dispatch.creatorDispatchId != null || (typeof dispatch.depth === "number" && dispatch.depth > 1)`. Sub-workers execute under their parent worker's flight.
2. **Cross-bot item links — owner-scoped task inheritance.**  
   When an independent reviewer bot (`bot-beta`) links its review worker onto a builder bot's (`bot-alpha`) Orca item, Seatlink resolves the worker's owner via `bot work list` (`bot-beta`), sees `item.owner.botId !== bot-beta`, and does **not** inherit `bot-alpha`'s build task IDs.
3. **Dedicated reviewer / observer bot seats — omitted from explicit seat opt-in (or `flight_reporting: false`).**  
   A bot whose role is issuing independent mupot verdicts (`task_verdict`) or read-only audits without holding its own build flights simply omits seat-level `"flight_reporting": true` (or sets `"flight_reporting": false`) in `fleets.json`. Its workers are out of flight scope and never clash or alert. If a reviewer bot *does* execute dedicated review tasks in mupot, it opts in with `"flight_reporting": true` and links its own review task URL on its own Orca item — distinct `task_id`, zero clash.
4. **Same-bot concurrent read-only / review workers on the same Orca item — fail loud, never guess from titles.**  
   Current Orca CLI (`worker-start --help`, `worker-show --full`) does **not** expose a structured worker role/mode enum (`projection.role` is always `"worker"`). Seatlink **must not** guess "this looks like a reviewer" from title regexes or prompt text (brittle and spoofable).
   - **Today (Slice 1):** A bot that wants a read-only second lens on an active item either (a) spawns it as a sub-dispatch of the active worker (`creatorDispatchId != null`, `depth >= 2`), (b) tracks it on a separate Orca item/task (no shared `task_id`), or (c) runs it via a dedicated reviewer bot seat (not opted in to `flight_reporting`). If the same bot mistakenly starts a second concurrent top-level worker (`depth === 1`) linked to the same item while a flight for that `task_id` is already live, Seatlink attempts `start`, mupot clearance returns `status: "held", live: false`, and Seatlink immediately alerts (`flight_held`) — surfacing genuine double-work instead of hiding it.
   - **Optional Orca CLI follow-up:** If Orca later adds a structured non-execution flag (e.g., `orca orchestration worker-start --role reviewer|observer`, exposed as `projection.role` in `worker-list --full` / `worker-show --full`), Seatlink can cleanly skip flight start whenever `projection.role !== "worker"` without hidden markers or heuristics.

---

## 4. Missing-Flight & Held-Flight Alert Contract ("A Missing Flight Alerts Me")

### 4.1 Zero Silent Drops Invariant

For every local dispatch on this host, Seatlink's decision tree is exhaustive:

1. **Out of scope (no flight, no alert):** human/unowned dispatch (`unowned_by_bot`), unmanaged bot (`unmanaged_bot`), wake-only `grant_reload` seat or seat without explicit `flight_reporting: true`, or nested sub-worker (`creatorDispatchId != null || depth > 1`).
2. **In scope & healthy:** managed flight-enabled bot + valid `task_ids` -> flight started (`live: true`) and tracked through governed landing.
3. **In scope & missing / held / refused / unreadable:** **MUST alert.** The legacy silent `skipped: "not_this_seat"` path is eliminated for all workers belonging to a managed flight-enabled bot.

### 4.2 Exact Trigger Conditions

| Reason code | Trigger condition | Grace / retry before alert | Persisted in `flights.json`? | Self-heals? |
|---|---|---|---|---|
| `missing_item_link` | Live local worker (`outcome === "in_progress"`) owned by a managed flight-enabled bot has no matching Orca item owned by that bot (and no legacy task marker if enabled). | `flight_missing_grace_ms` (default `60_000` ms, min `30_000` ms) from persisted `firstSeenAt`, spanning ≥ 2 ticks (absorbs the brief window between `worker-start` and `bot item link`). | Yes: `{ bot_id, agent_id, firstSeenAt, alerts: { missing_item_link: { ... } } }` — **not** marked permanently `skipped` while `in_progress`. | **Yes.** If the bot links the item + task while the worker is still running, the next tick starts the flight and clears the open alert. |
| `missing_mupot_task` | Live local worker owned by a managed bot is linked to ≥ 1 Orca item owned by that bot, but none carries a valid mupot task URL on `config.mupot_api_url`'s origin (and no legacy marker if enabled). | Same grace window (`60_000` ms, ≥ 2 ticks). | Same — stays retryable while `in_progress`. | **Yes.** Linking the mupot task URL on the item starts the flight on the next tick. |
| `settled_without_flight` | A managed bot's worker reaches a terminal outcome (`succeeded`, `failed`, `stopped`, `abandoned`, `cancelled`) before any flight was ever started (for example, a fast worker that finished inside the 60s grace window without linking a task). | Immediate on first terminal observation without a `flight_id`. | Yes: `{ bot_id, agent_id, skipped: "settled_without_flight", at, alerts: { ... } }`. | No (worker already ended); ensures short-lived untracked workers cannot slip past the grace window unnoticed. |
| `flight_held` | Mupot `start` returns `200`/`201` with `live: false` (`status: "held"` by clearance). | Immediate (terminal held flight created in mupot). | Yes: `{ bot_id, agent_id, flight_id, skipped: "held", at, alerts: { flight_held: { ... } } }`. | No (per `mupot` `hold-recovery.ts`, a held attempt never resumes). |
| `flight_start_refused` | Mupot `start` returns a permanent refusal (`retry: false`), e.g. `not_granted` (missing `flight_control = 1`), `flight_task_not_found`, `flight_task_project_mismatch`, `flight_task_already_landed`, `flight_task_already_done`, `task_archived`, `client_request_id_conflict`, `bad_request`. | Immediate on permanent refusal. | Yes: `{ bot_id, agent_id, skipped: "refused:<code>", at, alerts: { flight_start_refused: { ... } } }`. | No (permanent for this dispatch; requires operator/bot action). |
| `flight_start_retry_exhausted` | Transient start failure (`5xx`, `network`, `timeout`, `grant_check_unavailable`, `agent_check_unavailable`, `replay`) persists past `flight_retry_alert_ms` (default `300_000` ms / 5 min) while worker is still `in_progress`. | 5 min continuous failure (retries continue on 30s..10m backoff). | Yes: `alerts.flight_start_retry_exhausted`. | **Yes** when a later retry succeeds. |
| `flight_land_refused` | Mupot `land` returns a permanent refusal (`retry: false`, excluding governed `pending` 409s), e.g. `not_granted`, `flight_not_found`, `flight_budget_policy_mismatch`. | Immediate on permanent refusal. | Yes: `landed: "refused"`, `alerts.flight_land_refused`. | No. |
| `ownership_conflict` | `bot work list` and run-created `worktree.botOwner.botId` disagree, or two managed bots claim the same `dispatchId`. | Immediate (fail closed). | Yes: `skipped: "ownership_conflict"`, `alerts.ownership_conflict`. | No. |
| `duplicate_bot_mapping` | Two configured seats/fleets on this host map the same `bot_id`. | Immediate on startup or `grant_reload`. | In-memory `alerter` episode key `flights:dup-bot:<bot_id>`. | **Yes** on config fix + reload/restart. |
| `orca_records_unreadable` | `orca.listWorkers()`, `orca bot work list`, or `orca bot item list` fails consecutively past `flight_orca_read_alert_ms` (default `300_000` ms / 5 min). | 5 min continuous read failure. | In-memory `alerter` episode key `flights:orca-unreadable` (6h repeat cap, cleared on first clean tick). | **Yes** on first successful tick. |

### 4.3 Delivery Channels, Escalation & Deduplication

Seatlink uses **only** its existing delivery mechanisms — zero new credentials, zero new daemons:

1. **Layer 1 — Owning Bot Mail (`orca.sendBotMail`):**
   - Sent to `--to bot:<bot_id> --from mupot-seatlink --type handoff` (same durable runtime socket path used by `lib/bot-seat.mjs`).
   - Using `type: "handoff"` wakes the owning bot's Home Chat so it can either self-heal (link the missing item or mupot task URL) or report the blockage to its human owner on the item/chat.
   - **Payload rules (metadata only, never prompt text or secrets):**
     - Subject: `Seatlink flight alert: <dispatchId> (<reason>)`
     - Body (capped ≤ 1,500 chars, all dynamic strings sanitized via `cleanText` + token clamping): `dispatchId`, workspace/repo label, linked Orca item `#N` (if any), `flight_id` (if held/refused), exact machine reason code + bounded mupot refusal code, and one concrete remediation line (e.g., *"Link the mupot task URL to Orca item #101 with `orca bot item link 101 https://mupot.example.com/tasks/<uuid>`, or notify your owner if this worker cannot carry a flight."*).
   - If `sendBotMail` fails (`!accepted` or throws), do **not** record `botSentAt`; retry on backoff **and** immediately escalate to Layer 2 so a dead bot chat never hides a missing flight.

2. **Layer 2 — Operator Alert (`lib/alerts.mjs` + `lib/operator-notify.mjs`):**
   - Calls `alerter.alert(key, text)`, which always writes an `ALERT ...` line to `seatlink.log` and — when `MUPOT_SEATLINK_ALERT_NOTIFY=1` and a valid `operator_notify_script` is configured — pushes directly to the human operator.
   - **Immediate escalation** for structural, held, refused, or post-settlement failures:
     - `flight_held`, `flight_start_refused`, `flight_land_refused`, `ownership_conflict`, `duplicate_bot_mapping`, `orca_records_unreadable`, `settled_without_flight`, `flight_start_retry_exhausted`.
   - **Delayed escalation** for self-healable live missing links (`missing_item_link`, `missing_mupot_task`):
     - Layer 1 (`sendBotMail`) fires at `firstSeenAt + flight_missing_grace_ms` (default 60s).
     - If the worker is still without a flight after `flight_alert_escalate_ms` (default `600_000` ms / 10 min; configurable to `0` for immediate human alert), OR as soon as the worker settles without a flight, Layer 2 fires `alerter.alert(...)`.
     - Result: a bot gets a short window to self-heal a forgotten link without paging the human, while any unresolved missing flight **always** reaches the human owner.

3. **Durable Deduplication (`flights.json`):**
   - Each dispatch entry records:
     ```json
     "ctx_000000000001": {
       "bot_id": "00000000-0000-4000-8000-000000000003",
       "agent_id": "00000000-0000-4000-8000-000000000002",
       "firstSeenAt": 1795280000000,
       "alerts": {
         "missing_mupot_task": {
           "botSentAt": 1795280065000,
           "botMessageId": "msg_000000000001",
           "escalatedAt": null
         }
       }
     }
     ```
   - Keyed by `(dispatchId, reason)`: once `botSentAt` (or `escalatedAt`) is written via atomic `writeJson` (mode `0600`), service restarts never re-spam the bot or operator.
   - Retention matches existing `RETAIN_MS` (7 days after settlement, never pruned while the dispatch still appears in `worker-list`).
   - Note on `alerter` in-memory `open` map: because `flights.json` guards per-dispatch alerts (`alerts[reason].escalatedAt`), a restart cannot re-emit a dispatch alert even though `makeAlerter`'s `Map` resets on restart. Host-wide alerts (`orca_records_unreadable`, `duplicate_bot_mapping`) intentionally re-evaluate after restart and remain deduplicated by `makeAlerter`'s 6h `repeatMs`.

---

## 5. Security & Public-Repo Hygiene

### 5.1 Authority Boundaries

- **No authority widening.** Seatlink uses only its existing host Ed25519 key (`fleet-flight:v1`) and existing read-only anonymous `orca` CLI commands plus `sendBotMail` (`--from mupot-seatlink`). It never reads bot bearer/OAuth tokens, never alters task statuses, and never submits verdicts.
- **Orca owns local bot attribution; mupot owns flight/gate authority.**
  - Untrusted worker brief text can never supply or override `agent_id`, and under the default `flight_source: "orca"` (`flight_allow_legacy_task_markers: false`) brief text is never consulted for `task_ids` either.
  - Mupot task URL extraction enforces an exact origin match against `config.mupot_api_url` and a strict UUID path regex, preventing cross-origin URLs or arbitrary prose links from injecting task IDs.
  - Mupot independently enforces `seat_event_grants` (`flight_control = 1`), `origin_grant_id` pinning on land/task-status, squad/project membership, clearance collision holds, governed landing, and M3 `flight_tasks_complete`.
- **No prompt/body leakage in alerts or logs.** Alert mail bodies, `ALERT` log lines, and `operator_notify_script` arguments carry only sanitized IDs, item numbers, repo labels, and bounded machine reason codes — never worker specs, terminal tails, mail bodies, tokens, or host keys.
- **Serve-lock fencing preserved.** Every `orca.sendBotMail`, `callFlightEndpoint`, and `flights.json` write runs behind the existing `fence()` check (`lib/serve-lock.mjs`), so a retiring process cannot double-start flights or double-send alerts.

### 5.2 Public-Repo Hygiene

`Mumega-com/seatlink` is a public/packaged repository. All design docs, code comments, tests, fixtures, and PR descriptions must observe:

- Zero real user/operator/bot names or private handles — use neutral synthetic names (`bot-alpha`, `bot-beta`, `example-org/example-repo`).
- Zero real agent, bot, task, host, or installation UUIDs in repository files — use synthetic RFC 4122 placeholders (`00000000-0000-4000-8000-000000000001`).
- Zero local machine home paths, hostnames, IP addresses, or private domain names outside the already-documented default URL (`https://mupot.mumega.com` or `https://mupot.example.com`).
- Zero tokens, keys, cookies, or private incident transcripts.

---

## 6. Phased Build Plan

### Slice 1 — `seatlink`-only (Smallest Shippable PR; Zero `mupot` or `orca` Changes)

Delivers full Orca-record flight attribution, Orca-item mupot task binding (Option A), sub-worker exclusion, and the missing/held/refused alert contract behind a safe config switch.

#### Config surface (`fleets.json`, backwards-compatible `config_version: 1`)
- Top-level or fleet-level `flight_source`: `"legacy_markers"` (default in Slice 1a) | `"orca"` (flipped to default in Slice 1b after live verification).
- `flight_allow_legacy_task_markers`: boolean (**default `false`** in `"orca"` mode; explicit opt-in only during migration, with the brief-trust caveat documented in §3.3; logs a one-time deprecation warning when used; never reads `mupot-agent:`).
- `flight_missing_grace_ms`: number (default `60_000`, min `30_000`).
- `flight_alert_escalate_ms`: number (default `600_000`; `0` = immediate operator alert alongside bot mail).
- `flight_retry_alert_ms`: number (default `300_000`, min `60_000`).
- Seat-level `flight_reporting`: boolean (**explicit `"flight_reporting": true` required per seat in `fleets.json` for Slice 1**; seats without it — including reviewer/observer seats and dynamic `grant_reload` wake-only seats — are excluded from `botToFlightAgent` and produce no flight attempts or alerts).

#### Exact files to change in `Mumega-com/seatlink`
1. **`lib/orca.mjs`**
   - Add read-only anonymous wrappers (all `cwd: "/"`, `env: anonymousEnv()`):
     - `listBotWork(botId)` -> `orca bot work list --bot <botId> --json`
     - `listBotItems(botId, { all, link, limit, cursor })` -> `orca bot item list --bot <botId> ... --json`
     - `showWorktree(selector)` -> `orca worktree show --worktree <selector> --json`
     - `workerShow(dispatchId, { full })` -> `orca orchestration worker-show --dispatch <dispatchId> [--full] --json`
   - Because concise `worker-list` omits `runId`, `dispatch.depth`, and `dispatch.creatorDispatchId`, Slice 1 explicitly calls `workerShow(dispatchId, { full: true })` (or `listWorkersFull()` for `runId` plus `workerShow(dispatchId, { full: true })` for dispatch lineage) before evaluating `isChildDispatch` and before comparing `worktree.workspaceLineage?.orchestrationRunId === runId`.
2. **`lib/flights.mjs`**
   - Add pure helpers:
     - `extractMupotTaskUrls(links, mupotApiUrl)` — strict origin + UUID path parser over `item.links[]`.
     - `isChildDispatch(workerDetail)` — checks `dispatch.creatorDispatchId != null || (typeof dispatch.depth === "number" && dispatch.depth > 1)` (preserving top-level `depth === 1, creatorDispatchId === null` bot workers).
     - `resolveDispatchOwner({ dispatchId, worker, botWorkByBot, showWorktree, workerShow })` — primary `bot work list`, secondary run-created `worktree.botOwner.botId` (comparing against `workerDetail.dispatch.runId` from `workerShow(..., { full: true })`), fail-closed conflict detection.
   - Refactor `makeFlightReporter` to accept a multi-bot target resolver (`targetsForBot: () => Map<botId, target>` so revoked seats are dropped immediately on `grant_reload`), `alerter`, and `flightSource` options.
   - Implement the alert state machine (`missing_item_link`, `missing_mupot_task`, `settled_without_flight`, `flight_held`, `flight_start_refused`, `flight_start_retry_exhausted`, `flight_land_refused`, `ownership_conflict`, `orca_records_unreadable`) with durable `flights.json` dedupe (`alerts[reason]`), `orca.sendBotMail` Layer 1, and `alerter.alert` Layer 2 escalation.
   - Preserve all existing landing guarantees: `FAILED_GRACE_MS`, `task-status` check before failed land, `409 flight_tasks_complete` recovery, `409` governed pending retries, runtime `harness`/`model` 400 retry, and `fence()` checks.
3. **`lib/service.mjs`**
   - Build the per-host `botId -> flightTarget` map across enabled bot seats on `flight_reporting: true` fleets that carry explicit seat-level `flight_reporting: true` in `fleets.json`; detect and fail closed on `duplicate_bot_mapping` with an immediate `alerter.alert`.
   - In `applyReload` (`grant_reload: true`), remove flight targets when a seat is dropped/revoked, and **do not** auto-enroll newly added dynamic `grant_reload` seats into `botToFlightAgent` without positive `flight_control: true` from `whoami` (Slice 2).
   - Pass `alerter` into `makeFlightReporter`.
4. **`REFERENCE.md`**
   - Document `flight_source: "orca"`, item-link format, explicit seat-level `flight_reporting: true` opt-in (and why dynamic wake-only `grant_reload` seats are excluded), `flight_allow_legacy_task_markers` (default `false`), and the missing/held-flight alert contract.
5. **Unit tests (`test/flights-orca-records.test.mjs` + updates to `test/flights.test.mjs`)**
   - Multi-bot routing: two managed bots with explicit seat-level `flight_reporting: true` on one host each fly under their own `mupot_agent_id` without `mupot-agent:` markers.
   - Wake-only `grant_reload` safety: a dynamically added `grant_reload` seat (no `flight_reporting: true` in `fleets.json`, no `flight_control: true` from `whoami`) is **not** enrolled in `botToFlightAgent` and produces zero flight start attempts and zero alerts.
   - Anti-impersonation & brief isolation: a brief containing `mupot-agent:<other-uuid>` is ignored; under default `flight_source: "orca"` (`flight_allow_legacy_task_markers: false`), a brief containing `mupot-task:<uuid>` with no Orca item URL link is **ignored** (triggers missing-flight alert, never binds a task from prompt text); explicit `flight_allow_legacy_task_markers: true` enables the migration fallback.
   - Ownership fail-closed cases: human/unowned worker (no flight, no alert), unmanaged bot (no flight, no alert), duplicate `bot_id` config (fail closed + `ALERT`), `bot work list` vs `worktree.botOwner` mismatch (`ownership_conflict` + alert), `--worktree current` borrowed worktree rejected as secondary fallback, secondary fallback uses `workerShow(..., { full: true })` `dispatch.runId` when concise `worker-list` omits `runId`.
   - Task resolution & depth semantics: strict origin match on `mupot_api_url` (cross-origin URL ignored), cross-bot item links ignored (`item.owner.botId !== bot_id`), top-level bot worker (`depth === 1, creatorDispatchId === null`) **is** flight-tracked, and nested `sub-worker` (`creatorDispatchId != null || depth > 1`) is skipped without alert.
   - Alert contract: grace window prevents false alarm when item link arrives within 60s; missing link past grace sends `sendBotMail` once and escalates to `alerter` after escalation window; self-healing when link appears later starts flight and clears alert; fast worker settling without flight alerts immediately (`settled_without_flight`); `live: false` (`held`) and final start/land refusals alert immediately; `flights.json` persistence prevents re-spam across restarts; `sendBotMail` failure escalates immediately to `alerter`; consecutive `orca` read failures raise `orca_records_unreadable` after threshold and clear on recovery.

### Slice 2 — Optional Follow-Ups (Only If Needed; Off by Default)

None of the items below blocks Slice 1; each ships behind a safe default only if needed:

1. **Expose `flight_control` on `mupot` `POST /api/fleet/events/whoami` (for dynamic `grant_reload` flight enrollment):**
   - Add optional boolean `flight_control` to each `granted[]` entry returned by `src/fleet/key-whoami.ts` (reflecting `seat_event_grants.flight_control = 1`) and parse it in `lib/host-identity.mjs`.
   - Once present, `lib/service.mjs` may enroll dynamic `grant_reload` seats into `botToFlightAgent` **only** when `grant.flight_control === true` and `fleets.json` does not set `"flight_reporting": false` on that seat.
2. **Optional `mupot` observed-dispatch endpoint (behind a pot feature flag, default OFF):**
   - Only if operators need purely Orca-local bot workers (with no mupot task) to appear on the flight board without creating dummy tasks.
   - Rather than relaxing `FlightMetaV1.task_ids` on governed flights, add an explicitly segregated flight class or `POST /api/fleet/flights/observe` carrying `external_ref: { kind: "orca_dispatch", dispatch_id, orca_item_uid?, repo?, pr_url? }` that cannot satisfy task gates, cannot land as a governed task flight, and is labeled `observed_only` on the board.
3. **Optional `orca` CLI worker role metadata:**
   - Expose a structured non-execution role on `worker-start` (e.g. `--role reviewer|observer`, surfaced on `worker-list --full` `projection.role`) so a single bot spawning a read-only lens on its own active item can opt that worker out of governed flight tracking through Orca's own record instead of a separate bot seat or sub-dispatch.
