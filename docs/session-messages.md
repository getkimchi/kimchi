# Message subagents and other Kimchi sessions

An interactive Kimchi session (the TUI) can list and message its own subagents and the
other sessions running on the same machine. ACP sessions take part when their client opts
in (see [Studio and other ACP clients](#studio-and-other-acp-clients)). Print and RPC runs
take no part, so a program driving Kimchi never sees a turn it did not start.

## Turn it on

Messages between sessions are off until you allow them. Kimchi asks once, on the first `@`
tag or the first `message_agent` or `watch_session` call:

```text
Message @shop-shipping?
Yes lets your sessions message each other from now on. /session-messages changes it.
```

`message_agent` asks `Message Checkout rounding [e50820]?` and `watch_session` asks
`Watch Checkout rounding [e50820]?`, with the same second line.
Your answer is saved in your profile's `session-messages.json` and applies to every
session; a no is remembered too, so Kimchi does not ask again. Change it any time:

```text
/session-messages enable
/session-messages disable
/session-messages        # the settings menu in the TUI; elsewhere, the current settings
```

Sessions that are already running pick up the change after their current turn. After a
no, `steer_subagent` and `resume_subagent` still reach your subagents.

## Use it

Ask in plain words, for example:

```text
Ask @web-app to run its tests and reply to me.
```

The agent uses three tools:

- `list_agents` shows this session's subagents first (ID, type, status, task, start time),
  then each other session as `name [ref]`, idle or busy, with its branch, folder, start time,
  whether it works in the same repository, and its `@tag`. Sessions the agent can message
  directly (active sessions with user input, plus sessions linked by a user) are listed apart
  from fresh sessions with no user input yet. Before messages are enabled, `list_agents`
  still lists live sessions read-only; after a no, it lists subagents and points to
  `/session-messages enable`.
  A session's name is its session name (set with `/name` or picked after the first turn)
  or, before that, the folder name. The ref normally uses the last six characters of the
  session id. If you resume an open session in another terminal, the second terminal gets
  a temporary ref so replies go to the terminal that sent the message. Both terminals
  still share one saved conversation. Use `/branch <name>` for a separate conversation.
- `message_agent` takes `to` and the text. `to` is a subagent ID, a session name or tag, or
  `name [ref]` when two sessions share a name. A subagent ID wins over a session name.
- `watch_session` takes a session and sends one notice back when that session finishes its
  current work or exits, so "tell me when the shipping session is done" needs no polling.

### Tag sessions with @

Type `@` in the prompt. Without a `/` in the active `@` text, live sessions come first, each
with its branch, state and folder, followed by closed sessions and files. When the active text
contains a `/`, files come first, followed by live sessions and closed sessions. Typing narrows
live sessions by name, folder or branch (separators like `-`, `_`, `/` and spaces match
interchangeably, so `@checkout-rounding` matches `Checkout rounding`).

```text
@api                    feat/v2-endpoint · busy · ~/code/shop-api
@checkout-rounding      "Checkout rounding" · fix/rounding · idle · ~/code/shop
src/
```

- **Tags at the start** send the rest of the prompt straight to those sessions, as your own
  words: `@api use the v2 endpoint instead` reaches the api session as your instruction, and
  the sending session only shows it. A busy session reads it when its current step ends. An
  idle session starts a turn. Answers come back to the sending session.
- **Tags anywhere else** leave it to the agent: `ask @api and @web to agree on the endpoint
  shape`. It sends each session its part and tells them about each other, so they can work
  it out as a team.

Agents can message any active session (one that already has user input) by name without an
`@tag`. Fresh sessions with no user input yet take no message from an agent until a user
links them with `@` (or sends a leading tag directly to them); sessions tagged in one prompt
can message each other as a team.
Spaced session names become unquoted hyphenated tags when unique (such as `@checkout-rounding` for
`Checkout rounding`); names with quotes, backslashes or punctuation use JSON quoting, as in
`@"Checkout \"VAT\" fix"`. Two sessions with one name fall back to their folder name or ref, as in
`@"shop [e50820]"`. You can still type in either session.

### Subagents

- A running subagent reads the message when its current step ends, like `steer_subagent`.
- A finished subagent resumes in the background with the message as its next instruction,
  within the default turn limit of a new subagent. Its result arrives as the usual
  completion notification.
- A stopped subagent takes no messages.

### Sessions

The other session sees the text as
`<cross-session-message from="name [ref]">…</cross-session-message>`, followed by a line
saying it comes from another session's agent, not from its user, so it cannot approve
anything: the agent stays within what its own user asked and asks them before pushing,
publishing or deleting. The line also tells it to answer with `message_agent` when asked
something and to send no thanks or acknowledgements, since every message wakes the other
session. Its user sees
"Message from name [ref]" and the first line; ctrl+o shows the rest. A busy session reads
it when its current step ends; an idle one starts a turn. A reply finds the sender by its
ref, so it arrives even after the sender's name has changed.

Each session keeps the highest hop count it has received since its user last wrote, there
or through a tag. After 8 hops, sending waits until the user writes again. One count per
session (not per conversation) stops a loop among three sessions too.
`/session-messages limit 20` changes the number for every session of the profile;
`limit off` removes it, so agents keep messaging each other until you write in a session
or press Esc. The receiver refuses an exact repeat from the same sender for 10 seconds;
tagged user instructions are exempt.

### Settings

These settings apply to every session of the profile. The middle three decide who answers a session while it
works on another session's request.

| Setting | Choices | Default | What it changes |
| --- | --- | --- | --- |
| Messages between sessions | On, Off | Not asked yet | Whether sessions can message each other. |
| Questions from requests | Agent decides, Session that asked, Me | Agent decides | Agent decides: the first questionnaire is held, the agent sends its questions with `message_agent` to that session or to the one the request names, and its next questionnaire opens here. Session that asked: every questionnaire is held until the wait runs out. Me: nothing is held. |
| Tool approvals | Me, Asking agent, its user for risky calls, Asking agent alone | Me | Who answers permission prompts. With the middle choice, the asking session's user decides risky calls in a dialog: shell commands and other tools unless the classifier rated them low risk, anything it rated medium or high, and writes outside this session's folder. Its agent decides the rest. |
| Wait before asking here | 1 min, 2 min, 5 min, Never | 2 min | How long a question or approval sent away waits before you are asked here. Never waits until an answer or a message from you. |
| Messages in a row | 4, 8, 16, 32, any number, No limit | 8 | Hops before sending waits for a user; with No limit, agents go on until you write or press Esc. Approvals do not count. |

In the TUI, `/session-messages` opens these as a menu, and each change saves at once. Elsewhere it shows them,
and `limit <number>|off`, `questions agent|requester|me`, `approvals me|agent|requester` or `wait 1|2|5|never` after it
changes one.

An approval sent away carries the whole call, the session's folder and the classifier's risk and reason. Only a
reply from that session that starts with APPROVE or DENY and the approval's code decides it; every other reply is
a normal message. Each decision shows here. Writing here, turning messages off or no answer in time shows the
prompt here and closes the other session's dialog; Esc stops the call. Approvals go only to the session whose
request the current turn works on, never for what you wrote, and ask here once a second session sends work, until
you write. A session on an older Kimchi build is never asked. A forwarded answer approves nothing.

## Permission modes

The one question is whether sessions may message each other. Once that is yes, an active
session (or a fresh session linked by a user's `@tag`) takes messages without asking again,
in any permission mode. What its agent then does follows that session's own mode: in default
or auto mode it still asks before the tools it always asks about. Subagents follow their
parent session's mode.

## Studio and other ACP clients

An ACP session takes part only when its client opts in at `initialize`. The harness
advertises the same flag under `agentCapabilities._meta["kimchi.dev"]`:

```json
{
  "clientCapabilities": {
    "_meta": {
      "kimchi.dev": {
        "sessionMessages": true,
        "backgroundRuns": true
      }
    }
  }
}
```

Without both flags nothing changes: no inbox, tools, tags or question. With them:

- A solicited agent reply can start a run between the
  `_kimchi.dev/background_run_start` and `background_run_end` notifications.
- `_kimchi.dev/live_sessions` with `{ "sessionId": "…" }` returns
  `{ "sessions": [{ "tag", "name", "ref", "branch", "state", "cwd", "sameRepository" }] }`
  for the client's `@` list; put `tag` into the prompt. It returns no sessions after a no.
- Tags work as in the TUI, except that the agent also passes on leading tags, so its reply
  shows in the client.
- The client can initiate conversations and watch sessions. It takes only the reply to
  its own message, which arrives when both sessions run in the same permission mode;
  other messages are refused.

## How it works

Each session listens on a Unix socket, `~/.config/kimchi/live-sessions/<ref>.sock`; the
folder is readable only by you. `list_agents` asks every socket in that folder who it
is, so a session is listed only while it answers. A socket left behind by a session that
crashed is removed the next time anyone lists. Quitting removes the session's socket.

Discovery also reports the messaging protocol version. Restart an older session with the
current build before sending messages or registering a watch.

Each connection carries one newline-delimited JSON request (`info`, `delegate`, `message`, or
`watch`) and an acknowledgment. A session accepts approval requests only from peers it delegated
work to, verified by a 36-character `delegation` token issued when sending the task and echoed on
approval frames. An external orchestrator or spawn helper that delivers a worker's first task
directly over the socket registers that delegation first with `{ "protocol": 2, "type": "delegate",
"ref": "<worker-ref>" }` on the coordinator's socket, then includes the returned `delegation` token
on the initial task frame sent to the worker. A watch keeps its connection open for one final
outcome. Losing a live watch connection reports the peer's exit, including
an abrupt process stop. Fresh connections cannot post notices. Each frame can contain
up to 65,536 UTF-16 code units of JSON, excluding its newline. For longer messages,
send a file path.
