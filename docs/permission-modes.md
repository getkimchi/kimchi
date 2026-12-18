# Permission modes: default and saved choice

A new session starts in **auto** mode: read-only and safe tool calls run without asking,
the permission classifier checks the rest, and anything it does not clear asks the user
(see [permission-classifier.md](permission-classifier.md)).

## The choice is kept

Changing the mode in the TUI saves it as `defaultMode` in the user's global
`~/.config/kimchi/harness/permissions.json`, and every new session starts in it, ACP
sessions included. These count as a change:

- shift+tab;
- `/permissions mode <default|plan|auto|yolo>`.

A mode an ACP client sets (the `permissions-mode` config option) applies to that session
only. An ACP client keeps its own default and sends it with each new session: Kimchi Studio
sends the mode from its Chat or Code settings at the first prompt. Saving that would
overwrite the mode picked in the TUI every time, so Studio users choose their default in
Studio's settings.

Mode changes Kimchi makes on its own are not saved: a start-as-ferment revert,
plan-approval release, questionnaire promotion, an org-policy clamp, and a revert after a
failed cloud-agent spawn. Subagents never save.

Resuming a session restores that session's own last mode, not the saved default.

## What wins at startup

Highest first:

1. A launch flag: `--plan`, `--auto`, `--yolo` or `--dangerously-skip-permissions`.
2. The `KIMCHI_PERMISSIONS` environment variable.
3. The resumed session's last mode.
4. `defaultMode` from a `--permissions-config` file, which replaces every other file;
   otherwise from `.kimchi/permissions.local.json`, then `.kimchi/permissions.json` (both
   only in a trusted project), then the user's global file.
5. The built-in default, `auto`.

A file that leaves `defaultMode` out does not hide one set in a lower file. A file that
cannot be read or is invalid is different: it might have set the mode, so when no file
above it sets one, the session starts in `default`, not in a lower file's mode or in
`auto`. A broken `--permissions-config` file counts as above every other file. When a saved
choice will not apply because something higher sets a different mode, or a broken file
forces `default`, Kimchi says which one, once per session.

The org policy can still refuse the result. The session then starts in the nearest allowed
mode and shows a warning, except when nobody chose the mode and the built-in default was
the one refused.

### Foreign session files

A session file from outside Kimchi must not turn on `yolo` by itself. There are two cases.

**A foreign file opened in place** does not restore a saved user-owned `yolo` entry. Kimchi
warns and records the safe mode once at the end of the file, so opening it again does not
repeat the warning. These files are foreign:

- an explicit file path passed to `--session`, even inside Kimchi's session store;
- a file opened with `/resume` or the RPC `switch_session` command from a folder outside
  the store. After a foreign open, `/resume` lists the files next to the foreign file;
- a file given to `/import` that is already in the current session folder.

**A copy of a foreign file** is cleaned: saved user-owned `yolo` entries are disabled in the
copy, and Kimchi shows a notice. The entries in the source file do not change, and other saved
modes stay. After that, the copy is a normal Kimchi session. Copies are made by:

- `--fork` with a file path, and `/import`;
- `/fork` and `/clone` in a foreign session. The new session does not keep a `yolo` chosen
  in the foreign session, so choose it again after the fork;
- the "Fork" choice for a foreign session whose saved folder is missing.

Managed ID, prefix, selector, recent, and ACP loads still restore their own saved `yolo`. A
session folder set with `--session-dir`, the environment or settings counts as managed. Files
that were put into the store by hand are trusted when they are opened from there. A `/fork`
from an early message of such a file can restore its saved `yolo`.

The launch flags, runtime or inherited `yolo`, `KIMCHI_PERMISSIONS=yolo`, and an explicit
mode change after opening remain fresh opt-ins. A configured `defaultMode: "yolo"` also
remains effective as an independent user choice, without a foreign-downgrade warning.

A runtime mode belongs to one session file. If another file with the same session ID is
opened in the same process, for example a shared copy that was sent back, it does not take
over the runtime `yolo`.

## Upgrading from the "default" default

Before auto, the built-in mode was `default`, and saving allow/deny rules wrote
`"defaultMode": "default"` into the user's file even when the user never chose it. On the
first start after upgrading, Kimchi removes that value once. Any other saved mode stays.

The first session with a UI after the upgrade tells the user that Kimchi now starts in
auto, unless the global file already chose `plan`, `auto` or `yolo`. That covers most
users, who never saved rules and so have no `permissions.json` at all: their starting mode
changes too. A fresh install is not told; it starts in auto from the first run.

The migration records that it ran
as `"permissionModeMigration": 1` in the harness `settings.json`, never in
`permissions.json`: older Kimchi builds reject unknown keys there, and a downgrade would
then drop the whole file, rules included. A fresh install gets the marker with its
first-run settings. After the migration, `default` chosen again is kept like any other
mode. An unreadable or invalid file is left unchanged with a warning, and the migration
runs again on the next start.

The migration never touches project files. Older Kimchi also wrote `"defaultMode":
"default"` into `.kimchi/permissions.json` when rules were saved to the project, and that
file outranks the user's choice and the built-in `auto`. Such a project keeps starting in
`default`. When the user changes the mode there, Kimchi names the file that overrides it.
To follow the user's choice instead, delete the `defaultMode` line from the project file.
Project files are often committed and shared, so Kimchi leaves that edit to the team.
