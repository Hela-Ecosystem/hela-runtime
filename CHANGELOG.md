## [1.8.0] - 2027-01-02

### Security
- A token's concurrency slot is held until the work it started has ended. A client that disconnected, or whose call timed out, freed its slot while the cell was still working, so `HELA_MAX_CONCURRENT` did not bound concurrent work. (`hela-runtime#18`)

### Changed
- A client disconnect cancels the call: the cell gets `notifications/cancelled`, `hela.pipe` and the native agent start no further step, and a running Needle process is stopped.
- `HELA_CANCEL_DRAIN_MS` limits how long a cancelled call that the cell never answers keeps its slot (default: the call's own timeout).
- JSON-RPC batches over HTTP are refused with `400`; one batch used to count as one request against every limit.

## [1.7.1] - 2027-01-02

### Fixed
- A payload whose top-level `status` is `"failed"` is now a failed call. It was classified as success, so `hela.pipe` ran the next step on it. Failure wins over a contradictory `ok: true`; `status: "degraded"` is unchanged, and nested data is never inspected.
- `hela.pipe` declares `onError` inside `inputSchema.properties`. It sat beside `properties`, where schema-driven clients could not see it. Behaviour and default (`stop`) are unchanged.
- A pipe step that throws reports `status: "failed"` like every other failed step.
- `tools/list` forwards a cell's tool annotations, from the cached catalog and from live cells. Only well-typed hints are forwarded; unreadable effect hints are dropped.
- Refreshed `flake.nix` `npmDepsHash` for the 1.7.1 lockfile.

### Added
- `verify_dataset_integrity` (membrane 3.1.0) counts as read-only for `readOnly` tokens, the console confirmation gate and the native agent.

## [1.7.0] - 2026-12-28

### Security
- A scoped token could reach any cell through `hela-mitosis` (`workflow_orchestrator`, `agent_run`), whose callback endpoint is unscoped. Restricted tokens now get only that cell's read-only tools.
- The console's confirmation gate now asks for every tool not known to be read-only; it previously let `session_spawn` and most unannotated tools run unconfirmed.

### Fixed
- `/admin/v1/logs` and `/admin/v1/audit` returned a single entry when no `limit` was given.

- The runtime did not exit while a console log stream was open, so service restarts hung.

### Added
- `readOnly` token scope; `POST /admin/v1/cells/:id/start`; `readOnly` flag on admin catalog entries.

### Changed
- Unauthenticated HTTP calls are audited as `anonymous` (callbacks from cells as `cell`) with the client address, instead of `stdio`.

## [1.6.3] - 2026-12-24

### Fixed
- A `tools/call` that exceeds its call timeout no longer kills the cell. The runtime sends `notifications/cancelled`, rejects only that request, and probes the cell with MCP `ping` (bounded to `min(timeout, 5s)`); only a cell that fails to answer the ping is recycled. Timeouts on other methods (initialize, tools/list) still recycle it.
- Per-call timeout honours a numeric `timeout` or `timeoutMs` argument only when the live tool schema declares it (`number` or `integer`), plus 5 s grace, capped at 615 s (300 s for native-agent calls). Absent, zero, invalid, or undeclared values keep the base timeout. `hela-nucleus` `execute_command` accepting up to 600000 ms no longer races the 60 s default. Applied to direct calls, `hela.pipe` steps, and native-agent dispatch.
- Successful tool calls reset the per-cell restart budget, so spaced restarts over a daemon's lifetime no longer mark a healthy cell dead after three attempts.
- Cell tool routes persist through crash windows and dead state instead of being deleted on restart; routes are replaced only by what a successful boot lists (`registerRoutes` keeps the existing owner on duplicate exposed names). `POST /admin/v1/cells/:id/restart` now revives a dead cell without restarting the daemon, and the restart window reports `Cell not ready` rather than `Unknown tool`.
- The native agent no longer retries timed-out shell/exec tools (`execute_command`, `shell_exec`, `session_spawn`, `agent_spawn`, etc.) as transient reads, avoiding duplicate long-running commands.

### Tests
- Updated timeout supervision tests for the new semantics and added regressions for declared/capped timeouts, cancellation plus ping-probe recycling, restart-window `not ready`, lifetime restart-budget reset, dead-cell revival (flat and namespaced), and no transient retry for shell tools. Full suite: 433/433.

## [1.6.2] - 2026-12-20

### Fixed
- Refreshed `flake.nix` `npmDepsHash` for the 1.6.x lockfile so pinned Nix builds of the runtime succeed again (`nix build .`, ecosystem CI "Clean pinned Nix runtime installation"). The 1.6.0/1.6.1 hashes were stale after the version lockfile update.

## [1.6.1] - 2026-12-20

### Fixed
- A busy admin API port no longer aborts the HTTP runtime: `--admin-port` bind failure logs a warning and the runtime continues serving `/mcp` without the admin API (previously an `EADDRINUSE` on 8091 crashed startup, which also broke local install/doctor HTTP probes when another runtime already held that port).
- `--no-auth --admin-port 0` local probe launches are verified by the ecosystem installer/doctor (see ecosystem 1.16.4).

## [1.6.0] - 2026-12-20

### Added
- Hosted HTTP control plane: bearer-token authentication on `/mcp` (`hlk_<keyId>_<secret>`, SHA-256 hash stored at rest in `tokens.json` 0600 under the state dir, default `~/.local/state/hela-runtime` via `--state-dir` / `HELA_STATE_DIR`). Tokens support labels, expiry, revocation, `allowedCells` and `allowedRuntimeTools` scopes (null = all in profile). Scope is enforced on `tools/list`, direct `tools/call`, every `hela.pipe` step and native-agent dispatch, plus `agentCatalog` filtering. Revocation and expiry take effect on the next request; raw tokens and tool arguments never reach logs or audit rows.
- Per-token limits: `HELA_MAX_BODY_BYTES` (default 1 MiB, `413`), `HELA_RATE_PER_MINUTE` (default 120, `429` + `Retry-After`), `HELA_MAX_CONCURRENT` (default 20, `429`).
- Local admin API (`--admin-port`, default 8091, `0` disables; `--admin-host`, default `127.0.0.1`; authenticated with `X-Admin-Token` from `<state-dir>/admin.token` 0600 or `HELA_ADMIN_TOKEN`): status, health, cells, config, catalog (search/cell/limit/cursor), token CRUD, audit, logs, SSE events, cell restart, tool invoke with destructive-call confirmation, updates check/apply.
- Runtime event ring buffer and subscribers; per-cell counters, `healthSnapshot()`, `cellsSnapshot()`, `catalogSnapshot()` and `restartCell()` backing the admin API and `/healthz` detail.
- `deploy/` Docker Compose + Caddy TLS recipe for runtime + console + domain (see `deploy/README.md`).
- `--allow-insecure-no-auth` (`HELA_ALLOW_INSECURE_NO_AUTH=1`): explicit, warned opt-in for running `--no-auth` on a non-loopback host for compatibility with older open HTTP deployments.

### Changed
- HTTP transport now binds `127.0.0.1` by default (was `0.0.0.0`) and requires bearer auth by default. `--no-auth` / `HELA_AUTH=off` / `--auth=off` are accepted on loopback, and refused on any non-loopback host unless `--allow-insecure-no-auth` is given. Stdio transport is unchanged and requires no token.
- `/healthz` on an auth-enabled HTTP listener returns only `{"status":"ok"}` without a valid bearer; the detailed payload (version, profile, counters, cells) needs `Authorization: Bearer …`.
- The Mitosis internal callback endpoint stays loopback-only with a random capability path and does not accept user tokens.

### Tests
- `tests/auth-control.test.mjs`: control store hashing/revocation/expiry/audit redaction, 401/health gating/path guards, 413/429 limits, scoped list/direct/pipe dispatch with denied audit, revocation, admin API lifecycle/invoke/confirmation/updates, SSE stream, CLI non-loopback refusal, insecure opt-in, and CLI admin token file (10 tests; full suite 425).

## [1.5.4] - 2026-12-15

### Fixed
- `hela.catalog.search`/`list` match a full cell id as a unit and index only the distinctive cell name for keywords, so an unknown or specific cell id no longer returns unrelated tools or inflates `count` (RT-14).
- The stdio runtime shuts down and reaps its cells when the client closes stdin, instead of staying alive as an orphan still running a cell (RT-15).
- `extractDomain` scans each token once instead of comparing every dotted token against every TLD suffix: 10,000 and 20,000 repetitions of "Node.js." complete in about 7 ms instead of 5.7 s or more (RT-20).
- `resolveFilePath` resolves explicit `./` and `../` paths against the task cwd and keeps the sibling-source heuristic only for bare `cell/src/...` forms; a backticked command under a non-English ban is refused even when the task also asks for an explanation (RT-21).
- `--transport http` owns `HELA_HTTP_PORT` instead of colliding with the optional daemon health server on the same port, which left `/mcp` answering 404 while `/healthz` looked healthy; the HTTP adapter now rejects its start promise when the listener cannot bind (ISS-50).

## [1.5.3] - 2026-12-04

### Security
- `memory_edit` deletes only what the task asks to delete (RT-19). Before this, any task that allowed a write also allowed the model to pick `delete_entities`, `delete_observations` or `delete_relations` on any entity, so "Remember that /tmp/src.md is canonical" could delete an unrelated entity. Now:
  - A deletion needs an order to delete: a clause that opens with `delete`, `remove`, `forget` or another file-delete word, after fillers such as "please", outside bans and quoted text. A deletion word in a description does not count: "Remember that operators sometimes delete project:foo", "Remember that we never delete project:foo".
  - Every entity the deletion touches must be named whole in the task: each `entityNames` entry, each `deletions[].entityName`, and both ends of each relation. A quoted multi-word name counts, and curly quotes match straight ones. A prefix does not: `project:hela` does not match `project:hela-dev`, and `projekt:m` does not match `projekt:müller` (letters, marks and digits in any script, `_`, `:` and `-` continue a name). A missing, empty or malformed target list is refused.
  - Only entity names are bound. Which observation text is removed, and which relation type between two named entities, are not checked against the task.
  - The check runs at dispatch on the live arguments.
- When a task tells the memory to keep something (a sentence opening with "Remember", "Memorize" or "Keep in mind"; "… and remember the last result" inside a sentence does not count) and gets a deletion it did not ask for, the call is repaired into the note the task asked for (`add_observations`). Any other unrequested deletion is refused, so a file-only task never gains a memory write.
- Agent history entries carry the runtime's argument repairs as `repairs` for every call the runtime repaired: dispatched, failed in the cell, rejected by validation, refused by the permission gate, or skipped as a repeat of a failed call. A rewritten call is visible in the result. The screenshot `mark_elements` default is recorded as a repair too.
- A `memory_edit` call whose `action` is not a string is refused. It is never coerced or rewritten into a note.

### Known limits
- Delete requests are read in English only, as with RT-12. "Hapus entity X" is refused, which fails closed.
- Writes are not bound to the task's entities. Choosing among several named targets in general is RT-18.

## [1.5.2] - 2026-12-03

### Fixed
- `hela.pipe` no longer reports `ok: true` for a step that names a tool its cell does not expose. Such a step fails as `Unknown tool: <tool> is not exposed by <cell>` before the cell is called, and `onError` applies as for any failed step. Some cells answer an unknown name with plain text rather than an error, which the pipe used to pass on as clean output (hela-mcp-ecosystem#11).
- A `hela.pipe` step whose cell is outside the profile, will not start, or is missing from the step now fails only that step. Under `onError: "continue"` the pipe goes on and the earlier results are kept. Before, the whole call returned one error text. A step that is not an object fails the same way (RT-23).
- The cell loader reads every `tools/list` page (`nextCursor`), so a tool on a later page is listed and callable. A cell that repeats a cursor or sends more than 64 pages fails to start with a protocol error instead of holding boot (RT-24).

### Changed
- With namespaced names (`HELA_NAMESPACE_TOOLS` not `0`), calling a cell-local name such as `palette` still fails with `-32601`. When the name is made of letters, digits, `_`, `.` and `-` and exactly one `hela_<cell>_<name>` appears in this endpoint's `tools/list`, the error now names it (`hela_phenotype_palette`), so a client can retry with the advertised name. The runtime does not dispatch to the suggested name, and names hidden from the listing are never suggested (hela-mcp-ecosystem#11).
- Unknown tool names, whether called directly or through a pipe, are logged as `unknown-tool` events on stderr. A name made only of letters, digits, `_`, `.` and `-` (at most 100 characters) is logged as sent, so the name a client used can be read from the service journal; any other name is logged as `unknown`, and an empty or missing one as `missing`.

## [1.5.1] - 2026-12-03

### Security
- A shell command written by the model runs only when the task opens with an order to run something (`run`, `execute`, `exec`, `launch`, `invoke`, after fillers such as "please" and after English bans). A later mention, label or quotation does not count: "Explain this label: run the formatter", "Jangan run command apa pun", "Terjemahkan “run the linter”". Backticked commands and the runtime's own commands (`npm test`, `git status`, disk usage) are unchanged. The permission gate reads English only, so a task it could not classify was treated as unrestricted: "Jangan ubah file apa pun, tampilkan status" ran the model's `touch`. Now the call fails with a missing command (RT-12).
- When a task protects its own input ("without modifying the original/source/input"), a `write_file`, `delete_file` or `move_file` call, or a `copy_file` destination, aimed at a path that already exists is refused. The original always exists, and the runtime cannot reliably tell from wording which named file it is. A relative path is refused under such a ban, because the cell resolves it from its own directory, which the runtime cannot check. Quoted text in the task is content, not a ban. The check looks at the directory entry itself (a dangling symlink counts) and runs again just before dispatch, after the cell has booted.

### Fixed
- `create_directory` uses the path the task names, quoted or not: "Create a directory at /tmp/hela-smoke" ran on the installation root (RT-11). A scope ("under /tmp/reports") keeps the model's child path.
- `write_file` takes its path from the task only when the task names exactly one path. With several, the model's choice stands, so "Summarise /tmp/src.md into /tmp/out.md" is no longer forced onto the first file named. `delete_file`, `copy_file` and `move_file` keep the model's arguments, as before.
- An absolute filename keeps its leading `/`: paths through hidden directories (`/home/u/.local/…/README.md`) and `/tmp/report.txt` were resolved under the workspace (RT-13). A filename prefix is no longer taken for the file (`/tmp/foo.txt.bak` is not `/tmp/foo.txt`).
- Sentence punctuation no longer ends up in an extracted path (`…/NOTICE.`), and a file without an extension named by an absolute or `./` path (`/tmp/NOTICE`, `./NOTICE`) is read, not listed (#11, RT-16). A bare `NOTICE` with no path is not detected.
- Search and expected-text terms end at `.`, `,` or `;` only before whitespace or the end of the text, so `Node.js`, `Python 3.12` and `example.com` stay whole (#12, RT-17).

### Behaviour changes
- A task that does not open with a run order gets no command the model made up. Examples: "Fix the build", "Use git to …", and "Check the repo and run the tests" (which still runs the runtime's own `npm test`). Open with the run order, or put the command in backticks.

### Known limits
- The protected-input check is not atomic: a file created in the moment between the last check and the cell's write can still be overwritten. A no-clobber write needs support in the filesystem cell.
- The runtime does not check which named path a mutating call targets. A model that picks the wrong named file is not caught unless the protected-input rule applies. Tracked as RT-18.

## [1.5.0] - 2026-11-27

### Added
- Passive mode for external DAG coordinators (chaining-mcp#30). With `MITOSIS_EXTERNAL_ORCHESTRATOR` set, `hela.agent.run`, `hela.pipe` and the Mitosis tools outside the allow-list are not listed, and direct calls return `MITOSIS_PASSIVE_MODE` with `isError: true`. Mitosis gets no `HELA_RUNTIME_URL`, cached manifests are kept apart from autonomous ones, and `/healthz` adds `mode` and `externalOrchestrator`. `hela.agent.plan` and `hela.catalog.*` stay, since they only read. Unset, behaviour is unchanged. Needs Mitosis 3.2.0 for the same guarantees inside the cell.

## [1.4.5] - 2026-11-26

### Security
- One permission gate now covers retrieval, planning and dispatch in `hela.agent.run`. A task that bans writes, or only asks to find something out, is restricted to read-only tools: a tool is accepted through a published `readOnlyHint: true` or the explicit allow-list, and in either case only with no veto (`destructiveHint: true`, `readOnlyHint: false`, malformed annotations, a change verb in the tool name, an action the task bans, or arguments that give it effects, such as a non-HTTP URL or page JavaScript in `browser_assert`). Everything else is refused, apart from the pinned shell diagnostic described under Behaviour changes. A banned action ("do not click") is refused on every task. Before this release, with canonical tool names, "Inspect the repository configuration. Do not modify any files." could run a model-written shell command, and "Do not click Delete" could still click it.
- Paths, URLs and bare filenames are treated as data, not intent, so `/tmp/opencode/...` or `delete.md` no longer pull destructive tools into the shortlist (#9).
- The gate is re-checked against the booted cell's tool annotations before each call; malformed annotations are refused.

### Fixed
- A ban written beside "do not modify the original" now holds, commas glued to a path separate clauses, and plans use the same annotation-aware gate as execution.
- Namespaced catalogs (the default) work: planning, intent matching, hints, boosts and argument repair use the cell tool name, execution uses the exposed name, and the model is shown cell tool names, so its picks no longer depend on the naming mode (#8).
- A time question opens with the read-only tool that names it when the model's pick shares no word with the task (#4).
- In runs without a deterministic plan, a lookup is no longer reported as having made the change a task asked for. Planned runs are not checked this way.
- `hela.catalog.search` and `hela.catalog.list` match the cell name as well as the tool name. Queries are searched as written, with no path stripping and no task-intent boosts; words are still split, filtered for stop words, singularised and widened with synonyms.

### Behaviour changes
- A ban on any change a shell could make (writing, deleting, moving, copying, stopping, installing, uninstalling, importing, archiving, extracting, uploading or sending), or on running commands, closes the shell: "Check disk usage. Do not modify any files." now fails. Page-action bans such as "do not click" do not close it. With no such ban, a read-only task may run only the runtime's own pinned diagnostic, with model arguments stripped.
- "Check that npm test passes" counts as a lookup and no longer runs the tests.
- Memory lookups no longer plan `memory_edit`.
- Cell tool annotations are passed through to the agent catalog.

### Known limits
- Ban and read-only detection understand English only. A task the gate cannot classify (another language, an unlisted lookup verb) is unrestricted, including model-written shell commands.
- `create_directory` can ignore the requested path, use the workspace root and still report `ok` (present before this release).
- "Read X then delete it" can end `ok` after only the read.
- Identical model picks do not guarantee an answer: some metadata tasks end `failed` with no call.
- One inherited quadratic scan remains in retrieval for very long repetitive input.
- "Do not modify the original or the copy" still exempts other writes (behaviour from 1.4.4).
- `read_file` argument repair can turn `/tmp/report.txt` into a workspace-relative path (present before this release).

### Tests
- Suite 333/333, safety cases run against both bare and namespaced catalogs. Model behaviour is stubbed in the suite; the issue repros were also run with the real Needle engine and record-only dispatch.

## [1.4.4] - 2026-11-25

### Fixed
- `hela.agent.run` no longer ends a run as "single action complete" after one non-failing call to a tool that does not address the task. A call counts as answering when the tool name overlaps the task wording (ignoring "do not …" clauses) or its result repeats a distinctive task word; otherwise the run keeps trying other tools and ends `degraded` if none answers. The `hela-runtime#4` repro ("current time in Asia/Jakarta, do not modify any files") no longer finishes `ok:true` on `watch_file` (RT-07).
- A write ban scoped to the task's own input ("without modifying the original") no longer drops a permitted action: that task now plans `copy_file`. A ban naming a concrete file or path stays a full ban (RT-03).
- A read-only tool that fails with a timeout-like error gets one bounded retry; permanent errors and mutating tools are never retried (RT-04).
- A plan cut short by `maxToolCalls` reports `status: "degraded"` with a `pendingSteps` list instead of `ok` (RT-05), and early exits (missing task, empty catalog, engine unavailable, planner throw) return `status: "failed"` (RT-06).

### Known limits
- RT-07 is a heuristic; a tool with neither name overlap nor task words in its result ends `degraded`, not `ok`.
- `write_file` arguments embed a timestamp, so the duplicate-call key differs each attempt and a failing write is retried up to the iteration cap.

### Tests
- `tests/agent-rt-fixes.test.mjs`: one regression per row plus the concrete-path ban. Suite 86/86.

## [1.4.3] - 2026-11-25

### Fixed
- Mitosis workflow steps that target another cell work out of the box. The runtime now gives the Mitosis cell `HELA_RUNTIME_URL`: a loopback-only endpoint (`127.0.0.1`, ephemeral port) whose path is a random 128-bit capability, so no other local process can call tools through it without being handed the URL. An operator-set `HELA_RUNTIME_URL` still wins, other cells never receive it, and the listener closes with the runtime. Previously every non-Mitosis step failed with `No runtime transport bound for server '…'` unless the variable was set by hand (chaining-mcp#28, ISS-61).

### Added
- `bootCell` accepts a per-cell `env` layered over the runtime's environment; `HttpAdapter` accepts a `secretPath` and reports its `boundPort`.

### Tests
- `tests/runtime-url.test.mjs`: the Mitosis cell receives a loopback capability URL that serves MCP, `/mcp` and `/` are refused on that listener, the endpoint closes on shutdown, other cells see nothing, and an operator-set URL is preserved. Suite 76/76.

## [1.4.2] - 2026-11-25

### Fixed
- `hela.agent.run` no longer reports a clean success when the tool it called returned `success: false`, `ok: false` or `isError: true`. Failed payloads and thrown errors are recorded as failed in `history`, an identical failing call is skipped instead of retried verbatim, and the result carries `ok`, `status`, `failedCalls`, `degraded` and `decision.action: "failed"` (hela-runtime#4).
- A task that forbids modification is enforced on the final tool selection, not only on retrieval: the deterministic plan no longer treats the word "edit" inside "Do not edit any files" as a write request, and the run loop filters mutating tools after the shortlist is built. If no permitted tool remains, the run stops with `no permitted tools` instead of writing (hela-runtime#5, RT-01).
- `classifyToolResult` now honours `isError` on results that carry `structuredContent` but no `content` array, and reads failure/degradation from `structuredContent` before the text summary. `hela.pipe` is fail-closed again for that shape (hela-runtime#5, RT-02).
- The failure classifier is shared by `hela.pipe` and the native agent, so both paths agree on what a failed or degraded call is (hela-mcp-ecosystem#8).

### Tests
- Five regressions cover the read-only plan, the stubbed-write override, structured `isError`, structured degradation and the ordinary write plan; the full suite is 74/74.

## [1.4.1] - 2026-11-22

### Added
- `hela.pipe` reports the ecosystem response contract: a top-level `status` of `ok` / `degraded` / `failed`, a per-step `status`, and a `degraded` array naming the step and the reasons. A step whose payload marks `degraded`, `partial`, `truncated`, `status: "degraded"` or `warnings` makes the pipe `degraded` while `ok` stays true and `isError` stays unset. Documented in `docs/response-contract.md` (hela-mcp-ecosystem#8).

## [1.4.0] - 2026-11-22

### Changed
- **Breaking default for `hela.pipe`:** a failing step now makes the pipe fail. `ok` reflects every step (plus `failedStep`), `onError` defaults to `stop`, and each result carries its own `ok`. Previously the top-level verdict said `ok: true` while a middle step had failed (hela-runtime#3).

### Fixed
- A failed step is no longer piped onward as data. `{{prev}}` used to receive the previous step's result even when that step failed, so a downstream tool produced a confident answer computed from an error string. On failure with `onError: "continue"` the next step now sees no previous value, so it fails loudly instead.
- Cell failures are detected from the payload (`success: false` / `ok: false`) as well as the transport, because cells report failure inside a text content block rather than as an MCP protocol error.

## [1.3.7] - 2026-11-19

### Changed
- **Breaking for clients that pin tool names:** namespacing is now on by default, so cells advertise `hela_nucleus_execute_command` instead of `execute_command`. A bare name collides with whatever the host already exposes and a collision is settled by whichever server connected last, which is the tool-shadowing failure class clients cannot see. `HELA_NAMESPACE_TOOLS=0` restores the previous surface; `HELA_NAMESPACE_TOOLS=1` is still accepted and is now the default. The manifest cache key already includes the namespace mode, so a switched client rebuilds its fingerprints once instead of reusing the stale identity.
- The prompt, resource and pipe paths address cells by their real tool names, so a namespaced call still reaches the same cell tool; a test asserts the cell reports its own name back.

## [1.3.6] - 2026-11-19

### Changed
- The cell RPC boundary is typed instead of `any`: `request` resolves a `JsonRpcEnvelope`, `callTool` resolves a validated MCP tool result, and a payload that is not one (or a JSON-RPC error answer) raises a named `CellProtocolError` naming the offending keys rather than flowing on as `undefined`. A cell that answers `tools/call` with a JSON-RPC error now surfaces as a tool error instead of a success-shaped blob containing the error.
- Cell directory resolution no longer guesses from `process.cwd()`. Only the caller's root and its parent are searched (installed layouts keep cells under the installation dir, a dev checkout keeps them beside the runtime), and when neither exists `CellDirectoryError` names the root and every path tried instead of returning a path that later fails as a spawn `ENOENT`.

### Fixed
- A corrupted response no longer costs the caller a full timeout. A line that is not JSON stays ignored, as a cell logging to stdout is normal; a line that fails to parse yet carries `jsonrpc`, or parses onto a pending id without being a JSON-RPC response, is counted on the handle, logged once with a truncated sample, and rejects the pending request immediately.

## [1.3.5] - 2026-11-19

### Fixed
- Exclude Mitosis's cell-local `agent_run` from the aggregated tool surface and expose only the runtime-native `hela.agent.run` entry.

## [1.3.4] - 2026-11-19

### Fixed
- A cell rebuilt on a different host hashes differently, so its catalog manifest no longer matched and the runtime silently dropped that cell from the tool surface (on servy: 209 instead of 240 tools, and calls answered "Unknown tool"). Missing or mismatched cells are now named on startup with the regeneration command, probed once so their real tools are advertised, and reported per cell in `/readyz`.

### Added
- `npm run nix:hash` refreshes the flake's fixed-output npm dependency hash by probing the mismatch, writing the value and rebuilding; it leaves the file untouched when Nix is unavailable.

## [1.3.3] - 2026-11-19

### Changed
- `npm audit fix` clears two moderate advisories; the fixed-output npm dependency hash moves with the refreshed lockfile.

# Changelog

## 1.3.4 - 2026-11-19

- Recover missing or digest-mismatched cell manifests by probing only those cells at startup; report manifest source and regeneration guidance.
- Add `npm run nix:refresh-hash` to refresh and verify the fixed-output Nix dependency hash after lockfile changes.

## 1.3.2 - 2026-11-18

- Guard the package-derived runtime version against drift with a test.

## 1.3.1 - 2026-11-18

- Add redacted structured lifecycle and tool logs plus per-cell counters to `/healthz`.
- Separate process liveness from manifest-based readiness with `/livez` and `/readyz`.
- Keep restart, failure, and tool latency counters in memory for the process lifetime.

## 1.3.0 - 2026-11-14

- Expose read-only `hela.update.check` and confirmation-gated `hela.update.apply` controls through the runtime and native agent catalog.
- Route update requests through the managed snapshot controller with rollback reporting and an explicit restart-required result.
- Keep automatic update checks opt-in and check-only; the runtime never grants the agent arbitrary installer shell access.

## 1.2.1 - 2026-11-13

- Make runtime cleanup platform-neutral through a Node script and discover Windows Needle executables (`needle3.exe` / `needle.exe`) automatically.
- Add a runtime-native Needle 3 agent behind `agent_run` / `hela.agent.run`. It retrieves from the full aggregated catalog, plans with the bundled model, repairs arguments against each JSON Schema, and executes cell tools in-process without an OpenRouter key.
- Add `hela.agent.plan`, `hela.catalog.list`, and `hela.catalog.search` for inspection.
- Preserve the legacy Mitosis `hela.agent.run` alias when Needle assets are missing or `HELA_NATIVE_AGENT=false`.
- Document native-agent workspace, memory, and Needle environment settings.

## 1.2.0

- Start cells on first invocation only, share concurrent startup attempts, and avoid all-cell scanning on unknown calls. Discovery uses a generated ecosystem catalog without starting cells.
- Invalidate schema caches by root/profile/namespace, declared and actual revisions, build contents, effective tool features, and declared environment configuration; publish caches atomically without environment values.
- Reject stale catalog entries; retain explicit `hela.pipe` bootstrap for uncatalogued cells. Preserve standalone servers and the `dev-workspace` default.
- Expand isolated regressions to cover lazy startup, concurrency, cache changes, profile switching, and cold/warm measurements. Runtime version surfaces now derive from package metadata.

### Included reliability fixes

- Reap hung cells with SIGTERM/SIGKILL, reject pending RPCs, and restart after actual exit, including calls through `hela.pipe`.
- Cancel scheduled/in-flight boots and restarts during shutdown; bound retries per cell/runtime.
- Restrict cached tool discovery and routing to the selected profile; reject unknown profiles.
- Add isolated fault-injection tests and reproducible Node 22 Nix packaging with pinned inputs and fixed-output npm dependencies.

## 1.1.0

- Background staggered cell startup, manifest caching, and Streamable HTTP transport. Background startup is not true on-demand ignition.
