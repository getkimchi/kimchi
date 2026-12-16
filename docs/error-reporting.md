# Error reporting

Kimchi can send small, content-free error reports to Sentry. The first source is a model request that remains failed after retries, recovery, and queued continuations have finished. A user abort or a failure recovered by a retry or compaction is not reported.

The binary build reads `KIMCHI_SENTRY_DSN` and embeds its DSN. Builds without the variable stay dark and send nothing, and setting the variable at run time has no effect. Tests and local replays use a file sink instead. No real Sentry project is needed for development.

## What a report contains

Each versioned record has a declared site and reason, an `issue` or `handled` class, a timestamp, and optional session and trace IDs. Process facts can include the harness version and channel, OS, architecture, run mode, and validated ACP client name. Model-request values are limited to an HTTP status, retryability, attempt count, subagent and third-party flags, and catalogue IDs for Kimchi's own provider and models. Names from custom providers are omitted, and custom-provider failures are always `handled` rather than `issue`.

Reports never include prompts, model output, file contents, raw provider errors, URLs, email addresses, IP addresses, credentials, or full paths. Error facts, when a site supplies them, use allowlisted types and codes, scrubbed messages, and basename-only stack frames. The Sentry transport rebuilds every event and log from allowlisted fields as a second privacy check. User information and SDK automatic integrations stay disabled. Each report tells Sentry not to read the sender's IP address; the Sentry project must also be configured not to store IP addresses or location.

The first failure with the same site, reason, and class is sent once per session. Repeats are counted and become a summary when the session ends. Caps, a rolling handled-report limit, and a short duplicate cooldown bound the volume.

## Who controls sending

The rules apply in this order:

1. A client explicitly registered as excluded receives no automatic reports.
2. The user's `KIMCHI_ERROR_REPORTING` switch and `telemetry.enabled` setting form the user choice. Setting either one off is an opt-out under `USER_CHOICE`.
3. If organization policy is not known, nothing is sent. User-enabled records are held; user-disabled records are dropped.
4. Once policy is known, the organization decision wins in both directions. `FORCE_OFF` drops reports even when the user opted in. `FORCE_ON` permits them even when the user opted out through the environment, the telemetry setting, or both.

Before policy is known, records only stay in memory. At shutdown they move to uniquely named files in the agent directory's `pending-reports` folder. Each file holds at most 20 records for seven days, is capped at 256 KB, and is written with mode `0600`; the folder keeps the newest 20 report files. A later allowed process claims each file by rename before sending, and a denied process clears them. A waiting report is sent only under the account that made it: its account hash stays outside the report, and another account drops it.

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
