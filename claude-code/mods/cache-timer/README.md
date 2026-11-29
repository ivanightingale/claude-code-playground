# Cache Timer

A Claude Code mod that puts a timer on the status line: how long since Claude's last model request, and how long the prompt cache likely has left. We're sharing it as a small example of a mod that keeps a clock running between turns.

## What this shows

```text
♨ Hot · 1m since last request · cache 4m left (5m)
☼ Warm · 3m since last request · cache 2m left (5m)
≋ Cooling · 4m since last request · cache <1m left (5m)
❄ Cold · 7m since last request · cache likely expired (5m)
```

The prompt cache holds the start of the conversation for a set time after each request: five minutes or one hour. A prompt sent after that is billed for writing the cache again, and waits for it. The line tells you whether coming back now is cheap.

- **The timer counts from when the request was sent**, because the cache's lifetime counts from the request's start, not from when the response finished.
- **The lifetime comes from the request's own usage.** Usage reports cache writes split into five-minute and one-hour parts (`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`). When a request wrote both, the shorter one counts. A request that only read the cache keeps the last lifetime it was given.
- **It shows whole minutes, rounded down**, so the time left never reads longer than it is. Past 24 hours it shows `>24h`. It checks once a second but only updates the line when the text changes, about once a minute.

The stage is the share of the cache's lifetime used since the last request, so a one-hour cache stays Hot for 24 minutes:

| Lifetime used | Stage     | 5m cache | 1h cache |
|---------------|-----------|----------|----------|
| under 40%     | ♨ Hot     | 0–2m     | 0–24m    |
| 40–79%        | ☼ Warm    | 2–4m     | 24–48m   |
| 80–99%        | ≋ Cooling | 4–5m     | 48–60m   |
| 100% up       | ❄ Cold    | 5m up    | 1h up    |

Each stage has its own color: Hot red, Warm yellow, Cooling cyan, Cold blue. The time left is dim.

| Hook | What it does |
|------|--------------|
| `session.start` | Starts the one-second ticker. |
| `ui.render` (`StatusLine`) | Draws the timer as its own row of the status line, under anything other mods draw there. With a `statusLine` command set, adds it as a line under the command's output, colored with escape codes. |
| `turn.step` | Notes when each main-loop request was sent, and its cache lifetime. Subagent requests are skipped. |
| `classic.SessionStart` | Clears the timer for a new session and after `/clear`. On resume, picks up the session's last request from `$.store`, so the timer survives quitting and resuming. |
| `classic.UserPromptSubmit` | After a hot reload, learns the session id from the next prompt and takes back the saved timer. |
| `session.compact` | Clears the timer after a compaction, because the compacted conversation starts a new cache. |

## Demo

No screenshot yet. The line is drawn on the status line under the prompt, beside Claude Code's own notices.

## How it was built

- **Model:** built with Claude Opus 5.5 in Claude Code. The mod itself doesn't call a model.
- **Prompt(s):**

  > The Claude Code VS Code extension shows a timer since the last interaction to indicate whether the prompt cache may have expired or not. Add a similar functionality to token-weather

  followed by:

  > Actually, it doesn't have to be in token-weather. I just want something that displays it

  > If you implement a standalone mod, you can still put the source code in this repo

  > can you not show the seconds?

  > Let's also add something similar to token-weather that shows different stages of the elapsed time (like from hot to cold). You can come up with something that can be accompanied by emojis, again like token-weather.

  > it would be nice if quitting the claude cli and resuming to a session still shows the timer...is that possible?

  > Add different colors for the different states, similar to token-weather. Also, for all time beyond 24 hours, just show >24 hours.

- **Transcript:** not shared.
- **Iterations:**
  - The first version was added to Token Weather's band above the prompt. Only one mod can draw that band at a time, and Token Weather hides when another mod draws there. Moving the timer to its own mod on the status line lets the two run side by side.
  - The timer first counted from the end of each turn. The cache's lifetime starts when a request is sent, and a turn sends one request per tool round, so the mod now counts from each request's start in `turn.step`.
  - The first line counted in minutes and seconds, which changed every second and was more than the question needs. It now shows whole minutes, rounded down.
  - Stages from Hot to Cold, after Token Weather's forecast, make the state readable at a glance. They use single-width text symbols rather than emoji, for the same reason as Token Weather: emoji aren't in every terminal font.
  - The timer first cleared on resume, so quitting and resuming lost it until the next prompt. Each request's time is now saved in `$.store` under the session id, and a resume reads it back.
  - Showing a fixed five-minute lifetime would be wrong for sessions that cache for an hour, so the mod reads the lifetime from each request's usage.
  - The first lines were plain text set with `$.ui.status`, which takes no color. The mod now draws its own status line row through `ui.render`, so each stage has a color, after Token Weather's. Times past a day read `>24h`: by then the exact time no longer matters.

## Run it

**Requirements:**

- Claude Code 2.1.287 or later, where mods load by default.

No environment variables or configuration.

**Steps:**

1. Clone this repository and go to this folder's parent:

   ```bash
   git clone https://github.com/anthropics/claude-code-playground.git
   cd claude-code-playground/claude-code/mods
   ```

2. Check the plugin:

   ```bash
   claude plugin validate ./cache-timer
   claude plugin test ./cache-timer
   ```

3. Try it for one session:

   ```bash
   claude --plugin-dir ./cache-timer
   ```

   Or install it from the local marketplace in this folder (see the [mods README](../README.md)):

   ```bash
   claude plugin marketplace add ./
   claude plugin install cache-timer@claude-code-playground-mods --scope user
   ```

4. Send a prompt. The timer appears after Claude's first request.

## Notes / limitations

- **It's an estimate.** The mod times from the client side. The server decides when an entry expires. Other requests that reuse the same prefix, such as a progress summary, can renew the cache without the timer seeing them.
- **Only the main conversation is timed.** Subagents have their own caches and are ignored.
- **A resumed session picks up where it left off** only if the mod saw its last request. A session from before the mod was installed, or a forked one (`--fork-session`), shows nothing until its first request.
- **A resumed session's cache may already be gone** even when the timer says Hot or Warm: if something in the prompt changed while you were away (another model, an edited `CLAUDE.md`), the next request won't match what was cached.
- **After a compaction the timer clears.** The part of the prompt before the conversation (system prompt and tools) may still be cached, but the conversation itself is not.
- **It draws in the terminal only.** The status line it draws on is the terminal's, so the IDE extensions' chat panels don't show it.
- **If prompt caching is off**, no request reads or writes the cache, so the line never appears.
- **The timer clears when the plugin reloads** mid-session, and comes back with the next prompt.
- **Saved timers live in the mod's `$.store`**, one small entry per session, and are dropped a week after their last request.

## Dependencies

| Name | Version | License (SPDX) | Source |
| --- | --- | --- | --- |
| None | | | |

## Third-party notices

None.

---

Shared as-is as part of claude-code-playground. Not an official Anthropic product; no support or maintenance is implied. See the root README and LICENSE.
