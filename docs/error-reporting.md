# Error reporting

Kimchi can send small, content-free error reports to Sentry. The first source is a model request that remains failed after retries, recovery, and queued continuations have finished. A user abort or a failure recovered by a retry or compaction is not reported. A gateway request-validation error is reported as an `issue` with reason `request_validation_failed`: the gateway rejected a field of the request body before any model ran. None of its error text is sent, including field paths, validation types and messages, or input values. The reason `invalid_request_payload` instead means only the shared classifier's "tools must not be an empty array" case.

The binary build reads `KIMCHI_SENTRY_DSN` and embeds its DSN. Builds without the variable stay dark and send nothing, and setting the variable at run time has no effect. Tests and local replays use a file sink instead. No real Sentry project is needed for development.

## What a report contains

Each versioned record has a declared site and reason, an `issue` or `handled` class, a timestamp, and optional session and trace IDs. Process facts can include the harness version and channel, OS, architecture, run mode, and validated ACP client name. Model-request values are limited to an HTTP status, retryability, attempt count, subagent and third-party flags, and catalogue IDs for Kimchi's own provider and models. Names from custom providers are omitted, and custom-provider failures are always `handled` rather than `issue`. Every report also carries system facts from a fixed list: the kernel release, processor count, installed memory in whole gigabytes, the runtime and its version, the process's uptime and memory use, and the terminal size. Issue reports send them as Sentry contexts and handled reports as log attributes.

A report names the organisation it came from by its id, so issues can be counted per organisation. It also carries facts about the session from a fixed list (the catalogue id of a Kimchi model, whether another provider is in use, the thinking level, and counts of turns, tool runs, tool failures and compactions, and how full the context is). An issue report adds the session's last 50 steps as breadcrumbs. A step is one of a fixed list of kinds (a turn started, a run settled, a tool ran, the provider answered, the model changed, a compaction ran or failed, an earlier report was made) with enum, number and boolean values only. A tool is named only when it is on Kimchi's written list of its own tools; an MCP tool is recorded as `mcp`, a tool from the binary that is not on the list as `other`, and any other tool as `third_party`. Steps hold no arguments, output, prompts, paths or names of other people's tools, models or servers.

An issue report can also include up to 30 recent console lines as log breadcrumbs, merged with those steps by time. The process remembers only its last 100 console lines in memory. The build collects log texts written directly in Kimchi's own source, and Kimchi's own `logTuiNotice` notices count as console lines. A report line contains only that source's fixed text, time and console level. Every variable part becomes `<…>` unless it is a plain bounded number or `true` / `false`. Repeated renderings are folded with a count. A line that matches none of Kimchi's own log texts is never sent; only the number of such lines is reported. A report never contains the raw log. The full log leaves the machine only through a `/report` for which the user explicitly answered "Yes". Handled reports and run counts contain no console lines.

Kimchi also counts its runs so that Sentry can show what share of them crashed. A run is a process, not a session: a terminal, IDE-client, print, JSON or RPC session run counts once when its process ends, and an IDE client that hosts many sessions is still one run. Subcommands, help and version exits are not counted. When a session run ends with reporting allowed, it writes one small file to `report-runs` in the agent directory with the hour, the release, the channel and how the run ended (normally, with an issue report, or with a crash). It sends nothing at that moment. A run that ends while the policy is unknown or forbids reporting is not counted, and a known policy denial deletes the current account's stored count files without touching other accounts.

The counts are added up per hour and sent later with the organisation id, either together with reports that were waiting from an earlier run or on their own. Counts sent with waiting reports have no daily limit. A counts-only delivery is attempted at most once every 24 hours, whether the preceding attempt succeeded or failed. Count claims are deleted only after their own requests all succeed; failure of their own request puts them back, while another report request's outcome does not affect them. A process never waits at exit for a run-count request: its exit flush covers queued and waiting reports only.

Reports never include prompts, model output, file contents, raw provider errors, exception messages other than Kimchi's own fixed texts, URLs, email addresses, IP addresses, credentials, or full paths. Error facts, when a site supplies them, contain only an allowlisted type and code plus up to 50 validated stack frames from Kimchi's compiled binary. The binary is built with source maps, so a frame carries its original file and line. A frame names a file of Kimchi's own source by its repository path, which must be on the list of source files the build embeds, or a bundled dependency by its package path; a frame from any file on disk is omitted. All other frames and frame-like message lines are omitted. In Sentry an exception event is titled with the report's static site and reason, for example `model_request: bad_request`, and its detail holds only the error's class name and code, so issues can be found by name and errors from different sites do not share a title. An error's message is sent only when it is exactly one of the messages written out in full in Kimchi's source code; the binary build collects that list, and a message built from a variable can never match it. The Sentry transport rebuilds every event and log from allowlisted fields as a second privacy check. User information and SDK automatic integrations stay disabled. Each report tells Sentry not to read the sender's IP address; the Sentry project must also be configured not to store IP addresses or location. Handled-report logs carry the record's original `occurredAt` time, including when delivery happens in a later process.

The first failure with the same site, reason, and class is sent once per session. Repeats are counted and become a summary when the session ends unless the pair's organization-policy revision changed. The summary carries the sanitized declared values and session facts of the latest occurrence, but no steps, console lines, or error. Session facts are remembered per pair so shutdown cleanup cannot erase them before the summary is built. Records denied by policy create no deduplication pair. Model failures carry the policy epoch captured when their request began, so a run that settles after an account switch is not reported under the new account. Caps, a rolling handled-report limit, and a short duplicate cooldown bound the volume.

## Who controls sending

The rules apply in this order:

1. A client explicitly registered as excluded receives no automatic reports.
2. The user's `KIMCHI_ERROR_REPORTING` switch and `telemetry.enabled` setting form the user choice. Setting either one off is an opt-out under `USER_CHOICE`.
3. If organization policy is not known, nothing is sent. User-enabled records are held; user-disabled records are dropped.
4. Once policy is known, the organization decision wins in both directions. `FORCE_OFF` drops reports even when the user opted in. `FORCE_ON` permits them even when the user opted out through the environment, the telemetry setting, or both.

Before policy is known, records only stay in memory. At shutdown they move to uniquely named files in the agent directory's `pending-reports` folder. The folder keeps at most 20 files of up to 20 reports each, capped at 256 KB and written with mode `0600`. Records and files expire after seven days, abandoned temporary files are removed after one hour, and the limits also cover claimed files.

Waiting delivery starts once immediately before a terminal, ACP, print, JSON, or RPC session run; subcommands and help/version exits do not claim files. A process claims a file by rename but does not remove it there. Records belonging to other accounts are immediately written into new waiting files, and up to 20 reports for the current account are queued after that account filter. Confirmed 2xx delivery of the whole batch with an empty destination buffer deletes the claims. Any failure, timeout, or uncertainty renames them back for a later session. An unfinished claim becomes eligible for takeover after ten minutes rather than being deleted.

A waiting report is sent only under the account that made it; its account hash stays outside the report and foreign entries are retained. A denied gate deletes only the current account's reports and run counts and only when organization policy is known. A user's own opt-out while policy is unknown deletes nothing. Report requests made for a flush share its remaining time budget and are aborted when that budget expires. Run-count requests have their own deadlines, and exit does not wait for them.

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
