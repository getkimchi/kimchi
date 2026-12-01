# Message subagents and other Kimchi sessions

A Kimchi session in the terminal can message its subagents, other sessions on this or other
machines, and A2A agents. ACP sessions take part when their client opts in; print and RPC
runs never do, so a program driving Kimchi never sees a turn it did not start.

## Turn it on

Messages between sessions are off until you allow them. Kimchi asks once: when you first tag
a session, or the agent is about to start a subagent while another session works in the same
repository:

```text
Ask your other session instead?
“Checkout rounding” is open in this repository and may already know this work.
Yes lets your sessions message each other from now on. /session-messages changes it.
```

A tag asks `Message @shop-shipping?`. For a subagent, yes stops it so the agent can send the
work to that session. The answer is saved in your profile's `session-messages.json`:

```text
/session-messages enable
/session-messages disable
/session-messages        # the settings menu in the TUI; elsewhere, the current settings
```

Running sessions pick up the change after their current turn.

## Use it

Use `list_agents` to find an address, `message_agent` to write, and `watch_session` for a
native session. A session's address is `name [ref]`: its `/name` or folder, and the last six
characters of its session id. A subagent ID wins over a session name. A bare name waits for
every bridge and is refused when two peers share it; a ref does not wait.

### Tag sessions with @

Type `@` in the prompt. Sessions and A2A peers come first, then files; typing narrows the
list by name or branch. A silent bridge can hold this list up to 600 ms; slower ones are left
out, as are A2A peers in an ACP client's list, but `message_agent` still reaches them.

```text
@api                    feat/v2-endpoint · busy · ~/code/shop-api
@"Checkout rounding"    fix/rounding · idle · ~/code/shop
@ci                     A2A · http://127.0.0.1:4100/
src/
```

- **Tags at the start** send the rest of the prompt straight to those sessions as your own
  words: `@api use the v2 endpoint instead`. Answers come back here.
- **Tags anywhere else** leave it to the agent, which sends each its part and names the
  others, and still finds untagged sessions the request covers.

Names with spaces or quotes use JSON quoting; two sessions with one name get their ref
(`@"shop [e50820]"`).

### What arrives

A running subagent reads a message when its current step ends; a finished one resumes with
it. Another session sees `<cross-session-message from="name [ref]">…</cross-session-message>`
and a line saying it comes from another session's agent, which approves nothing for its user.
Its user sees "Message from name [ref]"; ctrl+o shows the rest. An idle session starts a turn.

After 8 messages between sessions with no user writing, sending waits for a user. An exact
repeat from the same sender within 10 seconds is refused, except your tagged words and
answers to messages this session sent.

### Settings

These apply to every session of the profile, except the A2A endpoint. Once messages are on,
a session takes every message in any permission mode; what its agent then does follows its
own mode. The middle three decide who answers a session while it works on another session's
request.

| Setting | Choices | Default | What it changes |
| --- | --- | --- | --- |
| Messages between sessions | On, Off | Not asked yet | Whether sessions can message each other. |
| Questions from requests | Agent decides, Session that asked, Me | Agent decides | Agent decides: the first questionnaire is held and the agent sends its questions to the asking session; its next questionnaire opens here. Session that asked: every questionnaire is held until the wait runs out. Me: nothing is held. |
| Tool approvals | Me, Asking agent, its user for risky calls, Asking agent alone | Me | Who answers permission prompts. With the middle choice, the asking session's user decides risky calls in a dialog (shell commands and other tools unless rated low risk, anything rated medium or high, writes outside the folder); its agent decides the rest. |
| Wait before asking here | 1 min, 2 min, 5 min, Never | 2 min | How long a question or approval sent away waits before you are asked here. |
| Messages in a row | 4, 8, 16, 32, any number, No limit | 8 | Hops before sending waits for a user. Approvals do not count. |
| A2A endpoint | Off, On | Off | This session's [A2A endpoint](#a2a), terminal only; shows its address while on. Not saved. |

Outside the TUI, `limit <number>|off`, `questions agent|requester|me`,
`approvals me|agent|requester` or `wait 1|2|5|never` after `/session-messages` changes one.

An approval sent away carries the whole call, the folder it runs in and the classifier's
risk and reason. Only a reply from that session starting with APPROVE or DENY and the
approval's code decides it. Each decision shows here.
Writing here, turning messages off or no answer in time shows the prompt here and closes
the other session's dialog. Approvals go only to the session whose request the current turn
works on, and ask here once a second session sends work. A subagent's prompts follow this
setting only when it started during a turn working on that request; remote workers' prompts
ask in this session first. A2A clients and sessions on older builds are never asked.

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

Without both flags nothing changes. With them:

- A solicited agent reply can start a run between the
  `_kimchi.dev/background_run_start` and `background_run_end` notifications.
- `_kimchi.dev/live_sessions` with `{ "sessionId": "…" }` returns
  `{ "sessions": [{ "tag", "name", "ref", "branch", "state", "cwd", "sameRepository" }] }`
  for the client's `@` list; put `tag` into the prompt. It returns nothing after a no.
- Tags work as in the TUI, except that the agent also passes on leading tags, so its reply
  shows in the client.
- The client takes only the reply to its own message, in the same permission mode.

## Sessions on other machines

Put a forwarded socket in `~/.config/kimchi/remote-sessions/`, named after the remote
session's ref; Kimchi lists and messages it like a local one, with 5 seconds per request
instead of 600 ms, and `list_agents` marks it "on another machine". For replies, forward this
session's socket into the other machine's `remote-sessions` too. A restarted session has a
new ref, so forward again then.

With tailcat, on the remote machine (ref `e50820`):

```sh
tailcat serve --allow=nodekey:<your key> ~/.config/kimchi/live-sessions/e50820.sock
# 🐈 Server listening with new address: tcXXXXXXXXX
```

and here:

```sh
tailcat forward tcXXXXXXXXX 47100
socat UNIX-LISTEN:$HOME/.config/kimchi/remote-sessions/e50820.sock,fork,mode=600 TCP:127.0.0.1:47100
```

With SSH, both directions in one command (this session's ref is `a1b2c3`):

```sh
ssh -N \
  -L $HOME/.config/kimchi/remote-sessions/e50820.sock:/home/me/.config/kimchi/live-sessions/e50820.sock \
  -R /home/me/.config/kimchi/remote-sessions/a1b2c3.sock:$HOME/.config/kimchi/live-sessions/a1b2c3.sock \
  build-box
```

Whoever reaches a forwarded socket can message that session and, if it sent them work,
answer its questions and approvals. `tailcat serve` must use `--allow`, and `tailcat forward`
listens on 127.0.0.1, which every user of this machine can reach; SSH's sockets keep your
file permissions.

## A2A

A terminal session can also speak [A2A](https://a2a-protocol.org) v1.0 (JSON-RPC, text
only, polled), as an endpoint and as a client.

**Endpoint.** `/session-messages a2a on` or the menu row opens one on `127.0.0.1` at a free
port and shows its address; `a2a off`, turning messages off or closing the session closes
it. Clients send `A2A-Version: 1.0` and `Authorization: Bearer <token>`, the token from
`~/.config/kimchi/a2a-token` (made on first use; refused unless only you can read it). The
card at `/.well-known/agent-card.json` needs no token. `SendMessage` hands the text to the
agent as another agent's words. The agent's reply completes the task as an artifact; its
held questions leave it `TASK_STATE_INPUT_REQUIRED`, answered with `SendMessage` and the
`taskId`. `CancelTask` tells the agent to stop. Requests are capped at 65,536 characters;
streaming, push notifications, files and `ListTasks` are not offered.

**Peers.** Kimchi contacts only the agents listed in `session-messages.json`:

```json
{
  "a2aPeers": [{ "name": "ci", "url": "http://127.0.0.1:4100/", "tokenEnv": "CI_A2A_TOKEN" }]
}
```

Names must be unique; a repeated one is skipped. `url` is the agent's JSON-RPC address; the
token comes from the variable `tokenEnv` names, and goes over plain http only to this
machine. Each agent has one open task: a second message waits until its answer arrives,
unless it answers `ci`'s questions. Kimchi checks the task every 2 seconds; a failed task comes
back as its answer, five failed checks as a notice. An answer the session cannot take is
reported to you alone. Messages carry
`metadata.kimchi.hops` and `metadata.kimchi.from.name`, so a Kimchi endpoint keeps the hop
count and sender; other clients show as "A2A client". Approvals never go over A2A.

## Message format

Each session listens on `~/.config/kimchi/live-sessions/<ref>.sock`, in a folder only you can
read. A connection carries one JSON request with `protocol: 2` and one reply, each one line of
at most 65,536 UTF-16 code units.

| Request | Fields | Reply |
| --- | --- | --- |
| `info` | — | `{ ok, info: { protocol, name, ref, cwd, repository, branch, state, startedAt, approvals } }` |
| `message` | `from` (`name [ref]`), `ref`, `mode`, `text`, `hops`, `replyToken` | `{ ok: true }` or `{ ok: false, error }` |
| `watch` | — | `{ ok, idle }` when idle; else `{ ok, watching }`, then one `{ outcome: "idle" }`, or the connection closes when the session exits |

A message may also carry `inReplyTo` (the `replyToken` it answers), `questions: true` (it
carries held questions), `approval` (a 12-hex code; `human: true` asks the user in a dialog)
and `withdrawn: true` (that approval needs no answer). `hops` is 0 for a user's own words and
one more per agent message. A verdict is a message starting `APPROVE <code>` or `DENY <code>`.

| | Native frames | ACP | Pi RPC | A2A |
| --- | --- | --- | --- | --- |
| Message | `message` | `session/prompt` | `prompt` (`steer`, `follow_up` while busy) | `SendMessage` |
| Reply | `message` with `inReplyTo` | `session/update` | events | completed task, artifact (`GetTask`) |
| Questions | `message` with `questions` | `elicitation/create` | `extension_ui_request` / `extension_ui_response` | `TASK_STATE_INPUT_REQUIRED`, then `SendMessage` with `taskId` |
| Approval | `message` with `approval`; `APPROVE`/`DENY <code>` | `session/request_permission` | `extension_ui_request` `confirm` | none: stays local |
| Withdraw | `message` with `withdrawn` | `session/cancel` | `abort`, or a dialog `timeout` | none |
| Thread | `ref` and `replyToken` | `sessionId` | one process | `taskId` |
