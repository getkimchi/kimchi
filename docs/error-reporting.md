# Error reporting

Kimchi can send small, content-free error reports to Sentry. Reports cover model requests that remain failed after retries, recovery, and queued continuations; uncaught exceptions; unhandled rejections; fatal session-start failures; CLI startup failures; inline extension load failures; and extension handler failures. A user abort or a model failure recovered by a retry or compaction is not reported. Startup failures are `issue` reports only for `TypeError`, `ReferenceError`, `RangeError`, and `AssertionError`; everything else, including expected network, TLS, timeout, abort, and user-input failures, is `handled`.

The binary build reads `KIMCHI_SENTRY_DSN` and embeds its DSN. Builds without the variable stay dark and send nothing, and setting the variable at run time has no effect. Tests and local replays use a file sink instead. No real Sentry project is needed for development.

## What a report contains

Each versioned record has a declared site and reason, an `issue` or `handled` class, a timestamp, and optional session and trace IDs. Process facts can include the harness version and channel, OS, architecture, run mode, and validated ACP client name. Model-request values are limited to an HTTP status, retryability, attempt count, subagent and third-party flags, and catalogue IDs for Kimchi's own provider and models. Names from custom providers are omitted, and custom-provider failures are always `handled` rather than `issue`. Every report also carries system facts from a fixed list: the kernel release, processor count, installed memory in whole gigabytes, the runtime and its version, the process's uptime and memory use, and the terminal size. Issue reports send them as Sentry contexts and handled reports as log attributes.

Crash reports identify the failure kind. Extension reports identify a stable inline extension name, or `third_party` for file and built-in extensions, and a handler error can include its allowlisted lifecycle event. They do not use numbered inline positions. Extension load and handler failures leave the process running and report without persistence. A crash is sent as an unhandled error and its run is counted as crashed. An extension error carries its message only when the message is one of Kimchi's own fixed texts.

A report names the organisation it came from by its id, so issues can be counted per organisation. It also carries facts about the session from a fixed list (the catalogue id of a Kimchi model, whether another provider is in use, the thinking level, and counts of turns, tool runs, tool failures and compactions, and how full the context is). An issue report adds the session's last 50 steps as breadcrumbs. A step is one of a fixed list of kinds (a turn started, a run settled, a tool ran, the provider answered, the model changed, a compaction ran or failed, an earlier report was made) with enum, number and boolean values only. A tool is named only when it is on Kimchi's written list of its own tools; an MCP tool is recorded as `mcp`, a tool from the binary that is not on the list as `other`, and any other tool as `third_party`. Steps hold no arguments, output, prompts, paths or names of other people's tools, models or servers.

Kimchi also counts its runs so that Sentry can show what share of them crashed. When a run ends with reporting allowed, it writes one small file to `report-runs` in the agent directory with the hour, the release, the channel and how the run ended (normally, with an issue report, or with a crash). It sends nothing at that moment. The counts are added up per hour and sent later, together with reports that were waiting from an earlier run, or on their own at most once a day, with the organisation id. A run that ends while the policy is unknown or forbids reporting is not counted.

Reports never include prompts, model output, file contents, raw provider errors, exception messages other than Kimchi's own fixed texts, URLs, email addresses, IP addresses, credentials, or full paths. Error facts, when a site supplies them, contain only an allowlisted type and code plus up to 50 validated stack frames from Kimchi's compiled binary. The binary is built with source maps, so a frame carries its original file and line. A frame names a file of Kimchi's own source by its repository path, which must be on the list of source files the build embeds, or a bundled dependency by its package path; a frame from any file on disk is omitted. All other frames and frame-like message lines are omitted. In Sentry an exception event is titled with the report's static site and reason, for example `model_request: bad_request`, and its detail holds only the error's class name and code, so issues can be found by name and errors from different sites do not share a title. Third-party code contributes neither a frame nor an error type: a foreign first stack frame reduces the type to `Error`, and all foreign frames are omitted. An error's message is sent only when it is exactly one of the messages written out in full in Kimchi's source code; the binary build collects that list, and a message built from a variable can never match it. The Sentry transport rebuilds every event and log from allowlisted fields as a second privacy check. User information and SDK automatic integrations stay disabled. Each report tells Sentry not to read the sender's IP address; the Sentry project must also be configured not to store IP addresses or location. Handled-report logs carry the record's original `occurredAt` time, including when delivery happens in a later process.

The first failure with the same site, reason, class, and declared distinguishing values is sent once per session. Crash records skip this once-per-session rule because each crash ends its process. Repeats are counted and become a summary when the session ends unless the pair's organization-policy revision changed; extension repeat summaries retain the extension and event names. Problems without a session share a process-wide bucket, and `flushReporting` ends that bucket so their repeat summary is sent too. Records denied by policy create no deduplication pair. Model failures carry the policy epoch captured when their request began, so a run that settles after an account switch is not reported under the new account. Caps, a rolling handled-report limit, and a short duplicate cooldown bound the volume.

## Who controls sending

The rules apply in this order:

1. A client explicitly registered as excluded receives no automatic reports.
2. The user's `KIMCHI_ERROR_REPORTING` switch and `telemetry.enabled` setting form the user choice. Setting either one off is an opt-out under `USER_CHOICE`.
3. If organization policy is not known, nothing is sent. User-enabled records are held; user-disabled records are dropped.
4. Once policy is known, the organization decision wins in both directions. `FORCE_OFF` drops reports even when the user opted in. `FORCE_ON` permits them even when the user opted out through the environment, the telemetry setting, or both.

Before policy is known, ordinary records only stay in memory. At shutdown they move to uniquely named files in the agent directory's `pending-reports` folder. Crash reports use the same folder but are written synchronously before the dying process exits, including when policy is already known; “saved for the next start” means a later allowed process sends those records instead of trying to delay the current exit to send them. The folder keeps at most 20 files of up to 20 reports each, capped at 256 KB and written with mode `0600`. Records and files expire after seven days, abandoned temporary files are removed after one hour, and the limits also cover claimed files.

Waiting delivery starts once immediately before a terminal, ACP, print, JSON, or RPC session run; subcommands and help/version exits do not claim files. A process claims a file by rename but does not remove it there. Records belonging to other accounts are immediately written into new waiting files, and up to 20 reports for the current account are queued after that account filter. Confirmed 2xx delivery of the whole batch with an empty destination buffer deletes the claims. Any failure, timeout, or uncertainty renames them back for a later session. An unfinished claim becomes eligible for takeover after ten minutes rather than being deleted.

A waiting report is sent only under the account that made it; its account hash stays outside the report and foreign entries are retained. A denied gate deletes only the current account's records and only when organization policy is known. A user's own opt-out while policy is unknown deletes nothing. Network requests made for a flush share its remaining time budget and are aborted when that budget expires, so Sentry cannot keep a shutting-down process alive.

A CLI startup failure that happens before organization policy has been looked up has no account, so it is not stored for a later start. Reporting hooks still run in dark builds so the terminal is restored after an unhandled TUI rejection, but they write no pending reports and send nothing. A rejected broken-pipe `EPIPE` or `ECONNRESET` is handled by the existing broken-pipe guard and is not a crash report.

## Adding a reporting source

Declare the site, its closed reason list, and each permitted value in `src/reporting/sites.ts`. Types reject undeclared sites, reasons, and value keys. Send through `reportProblem` from a small lifecycle observer; do not pass raw messages as values. Use `modelFailureClass` as the example of making the issue/handled decision explicit for every reason.

Add focused tests for the lifecycle, attempted content seeds, and the raw serialized sink. Keep the reporting import-graph test green: core reporting modules must not statically reach the Pi SDK, and only `sentry.ts` may import Sentry.

## Capturing reports locally

Set both the test-harness gate and a sink path. The transport writes each would-be request body to that file and performs no Sentry network request:

```sh
KIMCHI_TEST_HARNESS=1 \
KIMCHI_E2E_REPORT_SINK=/tmp/kimchi-reports.ndjson \
pnpm run dev -- --print "exercise the local failure fixture"
```

The normal user and organization gates still apply. A sink path alone does not bypass them. Outside a test harness, the sink environment variable is ignored.
