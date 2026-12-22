# Reply language

By default Kimchi answers in the language the user writes in (the `## Language` section of the system prompt, see `src/extensions/prompt-construction/system-prompt.ts`). That adaptive rule is ambiguous once a conversation mixes languages: after English → French → English, the context is mostly French and a model with weak instruction-following (observed with DeepSeek) keeps answering in French, and a mid-conversation "switch back to English" is often ignored. In sessions with a user present, the section also states that text the model reads (tool output, files, web pages, subagent reports) does not change the reply language. Headless runs (`--print`, `--mode json`) keep the two-line section so their prompt is unchanged, and `KIMCHI_DISABLE_LANGUAGE_TOOL_OUTPUT_RULE=1` removes the line.

Pinning the language removes the ambiguity: the prompt then says "always respond in X, whatever language the user writes in", and a request to switch languages inside the conversation is explicitly *not* an override.

The pin is enforced in two places. The `## Language` section of the system prompt is the static rule. In addition, every LLM request carries a hidden, one-line `<system-reminder>` right after the latest user message ("Reply in X. …", custom type `language_hint`, see `src/extensions/prompt-construction/language-hint.ts`). The system-prompt rule alone sits hundreds of lines above the generation point and was verified (with `--debug-prompts`) to be ignored by DeepSeek once the history is in another language; the reminder adjacent to the latest message is what such models follow. The reminder is injected at the `context` boundary and never written to the session: there is exactly one copy per request, it always states the *current* pin (so `/language fr` or `/language auto` takes effect immediately, with no stale "Reply in ko" lines left in the history), it does not accumulate, and it is not shown in the transcript. Within a turn it sits at the same position in every request, so the in-turn cache prefix holds; across turns the previous reminder disappears, the same trade-off the continuation nudges already make.

In-process subagents get a language section too. "append"-mode agents inherit it from the parent prompt. "replace"-mode agents receive it explicitly (`languageBlock` in `src/extensions/agents/prompt/prompts.ts`): the pinned section when a language is pinned, and otherwise a short adaptive one ("write your report in the language of the task you were given") in sessions with a user present. The adaptive section also says that text in tool output, files and web pages does not change that language. Headless runs (`--print`, `--mode json`) add nothing when no language is pinned, so their subagent prompts are unchanged. `KIMCHI_DISABLE_LANGUAGE_SUBAGENT_RULE=1` switches the adaptive section off.

```bash
kimchi config set language ko        # pin — any short name or code works ("Korean", "fr", "zh-Hant")
kimchi config set language auto      # unpin — mirror the user again
kimchi config get language           # show the effective value
```

Inside a session the same thing is `/language ko` and `/language auto`; `/language` alone shows the current value, and typing `/language ` (with a space) lists the current setting first, marked "(current)", ahead of the suggestions. Both surfaces (TUI and ACP) run the command; ACP advertises it in the command palette.

Or edit the config file directly:

```jsonc
// ~/.config/kimchi/config.json — or <project>/.kimchi/config.json (trusted projects win)
{ "language": "ko" }
```

Precedence: project config (trusted) > global config > unset (adaptive). `"auto"` (any case) is the explicit unpin on every surface, including a hand-edited file, so a trusted project can set `"language": "auto"` to get adaptive replies despite a global pin. `/language` and `kimchi config set` write the **global** config (`auto` removes the key); when a project config pins a different value the command says so instead of silently writing a no-op.

Values are trimmed, at most 40 characters, and may only contain letters (any script), spaces, hyphens, apostrophes and parentheses — enough for `ko`, `zh-Hant`, `pt-BR`, `Brazilian Portuguese`, `Português (Brasil)`, `한국어`. Digits, punctuation, angle brackets, control characters and Unicode separators are rejected and the prompt falls back to adaptive. The allowlist is the real guard: a trusted project config can be attacker-authored, so no marker text or instruction fragment ever reaches the prompt. As defence in depth the value is also passed through the steer-marker escape at both interpolation points (`pinnedLanguageSection`, `pinnedLanguageTurnHint`). The pin covers everything the user reads — todo items, plan titles, phase and step names, summaries, and commit messages — but not code, file paths or technical terms, exactly the scope of the adaptive rule.

The system prompt re-reads the config on every turn, so changes apply from the next message without a restart. The section is static for the whole session, so the prompt-cache prefix is as stable as before.

## Measuring drift

Every finished assistant message of the main session goes through an observe-only Chinese check (`src/extensions/language-drift/`). It looks for a reply written in Chinese when Chinese was not pinned, written by the user, or requested. A candidate needs at least 20 Han letters in the reply's own prose; kana above a small share makes the text Japanese instead, and a mostly English answer is only caught when its final section is Chinese. Code, inline code, URLs, blockquotes and quoted spans are ignored. Runs of Chinese repeated verbatim from user messages, tool results, output of `!` commands, messages injected by extensions, or compaction and branch summaries are also removed, so quoted documents do not cause an alarm.

The outcome is `ok`, `drift` or `unsure`. No user messages, a Chinese pin or a request for Chinese gives `ok`; translation requests also give `ok` unless they name another target language. Chinese user text gives `ok`. A mixed-language user history or an ambiguous mention such as "the note for our Chinese customers" gives `unsure`. With a non-Chinese pin, user text does not change the expected language. A separate standing-request rule remembers an earlier request for Chinese until a request for another language, but stops reading requests added after the session's first recorded drift.

A `drift` or `unsure` result writes a `language_drift` entry to the session file and publishes `language_drift:detected` on the in-process event bus (see `docs/event-bus.md`). The entry and event carry only the outcome, a Han-letter count, a coarse user-script category, a routed model id when present, and session-shape flags. The telemetry extension forwards the same allowlisted facts as a `language_drift.detected` record. Neither the session entry nor either record contains reply text, user text, file paths or the pinned language value. The check never changes what the model or user sees.

Known limits: an unquoted Chinese passage written from memory is flagged; a Japanese user whose messages so far contain only kanji and no kana looks like a Chinese writer, so Chinese is not flagged there; drift between Latin-script languages is out of scope; and request detection is a heuristic, so a missed request can produce a false record while a wrongly accepted request can hide drift. `KIMCHI_DISABLE_LANGUAGE_DRIFT_CHECK=1` switches the check off.
