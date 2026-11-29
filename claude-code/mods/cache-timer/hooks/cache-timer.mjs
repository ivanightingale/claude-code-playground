// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
//
// Cache Timer: time since the main loop's last model request, and how long
// the prompt cache likely holds it, drawn as a row of the status line.
//
// turn.step: each main-loop request notes when it was sent (a cache lifetime
// counts from the request's start) and, from its usage, the lifetime the
// cache gave what it wrote: 5m or 1h (the shorter when both).
// session.start: a one-second ticker redraws the line when its text changes.
// ui.render (StatusLine): the line: a stage (Hot, Warm, Cooling, Cold) in its
// color, and the minutes since the request and left in the cache.
// classic.SessionStart: a new or cleared conversation has no cached prefix
// yet, so the timer clears; a resumed one picks up the last request this mod
// saw for it, kept in $.store under the session id across restarts.
// classic.UserPromptSubmit: after a hot reload, learn the session id there.
// session.compact: the compacted conversation is a new prefix, so it clears.

const TTL_MS = { "5m": 5 * 60_000, "1h": 60 * 60_000 };
// Stages, by the share of the cache lifetime used since the last request.
// Single-width text symbols, not emoji: they line up in every terminal font.
// `sgr` is the color as an escape code, for a status line command's output.
const STAGES = [
  { upTo: 0.4, icon: "♨", word: "Hot", color: "red", sgr: 31 },
  { upTo: 0.8, icon: "☼", word: "Warm", color: "yellow", sgr: 33 },
  { upTo: 1, icon: "≋", word: "Cooling", color: "cyan", sgr: 36 },
  { upTo: Infinity, icon: "❄", word: "Cold", color: "blue", sgr: 34 },
];

// The last main-loop request that read or wrote the cache; null before one.
let cache = null;
let shown;
let ticker = null;
// The session the timer is for, from classic.SessionStart; $.store keys by it.
let sessionId = null;

const STORE_PREFIX = "session:";
// Saved timers older than this are dropped at each session start.
const KEEP_MS = 7 * 24 * 60 * 60_000;

export function register(on) {
  on("session.start", async ($, e, next) => {
    const result = await next(e);
    // Clears the plain status an earlier version of this mod pinned.
    $.ui.status(undefined);
    ticker?.cancel();
    ticker = $.clock.every(1000, () => {
      void draw($);
    });
    return result;
  });

  on("turn.step", async function* ($, e, next) {
    if (e.agentId) {
      return yield* next(e);
    }
    const sentAt = await $.clock.now();
    const result = yield* next(e);
    if (noteCache(sentAt, result?.usage ?? null)) {
      await draw($);
      await save($);
    }
    return result;
  });

  on("classic.SessionStart", async ($, e, next) => {
    const result = await next(e);
    if (e.source === "compact") {
      return result;
    }
    sessionId = e.session_id ?? null;
    cache = e.source === "resume" ? await load($) : null;
    await draw($);
    await prune($);
    return result;
  });

  // A hot reload runs no SessionStart, so the reloaded copy learns the session
  // from the next prompt, and takes back the timer it saved before the reload.
  on("classic.UserPromptSubmit", async ($, e, next) => {
    if (!sessionId && e.session_id) {
      sessionId = e.session_id;
      cache ??= await load($);
      await draw($);
    }
    return next(e);
  });

  // The status line's row. With no status line command the row is the mod's
  // own, in color; under a command's output it is a line of escape codes.
  on("ui.render", { component: "StatusLine" }, async ($, e, next) => {
    if (!cache) {
      shown = undefined;
      return next(e);
    }
    const parts = segments(cache, await $.clock.now());
    shown = plain(parts);
    if (e.props.text == null) {
      if (e.props.maxRows < 1) {
        return next(e);
      }
      const { Box, Text } = $.ui.resolve(e);
      const row = Box({
        flexDirection: "row",
        children: parts.map((p) => Text({ ...p.props, children: p.text })),
      });
      // What other mods draw on the status line stays, above the timer.
      return Box({ flexDirection: "column", children: [await next(e), row] });
    }
    return next({ ...e, props: { ...e.props, text: `${e.props.text}\n${escaped(parts)}` } });
  });

  on("session.compact", async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId && e.trigger !== "precompute" && !result?.skip) {
      cache = null;
      await draw($);
      await save($);
    }
    return result;
  });
}

// $.store outlives the process, so a resumed session finds its last request.
async function save($) {
  if (!sessionId) {
    return;
  }
  try {
    if (cache) {
      await $.store.set(STORE_PREFIX + sessionId, cache);
    } else {
      await $.store.delete(STORE_PREFIX + sessionId);
    }
  } catch {
    // Not saved: a resume shows nothing until the next request.
  }
}

async function load($) {
  try {
    const saved = await $.store.get(STORE_PREFIX + sessionId);
    if (saved && typeof saved.at === "number" && (saved.ttl === "5m" || saved.ttl === "1h")) {
      return { at: saved.at, ttl: saved.ttl };
    }
  } catch {
    // Nothing to resume from.
  }
  return null;
}

// Drop other sessions' timers once they are long cold.
async function prune($) {
  try {
    const now = await $.clock.now();
    for (const key of await $.store.keys()) {
      if (!key.startsWith(STORE_PREFIX) || key === STORE_PREFIX + sessionId) {
        continue;
      }
      const saved = await $.store.get(key);
      if (!saved || typeof saved.at !== "number" || now - saved.at > KEEP_MS) {
        await $.store.delete(key);
      }
    }
  } catch {
    // Pruning can wait for the next session.
  }
}

// A request that read or wrote the cache restarts its lifetime. A write names
// the lifetime; a read alone keeps the last one written.
function noteCache(sentAt, usage) {
  if (!usage || usage.cache_read_input_tokens + usage.cache_creation_input_tokens === 0) {
    return false;
  }
  let ttl = cache?.ttl ?? "5m";
  if ((usage.ephemeral_5m_input_tokens ?? 0) > 0) {
    ttl = "5m";
  } else if ((usage.ephemeral_1h_input_tokens ?? 0) > 0) {
    ttl = "1h";
  }
  cache = { at: sentAt, ttl };
  return true;
}

// Redraws the row when its words change, about once a minute.
async function draw($) {
  const text = cache ? plain(segments(cache, await $.clock.now())) : undefined;
  if (text !== shown) {
    shown = text;
    $.ui.invalidate("ui.render");
  }
}

// The line in three parts: the stage in its color, then the time since the
// request, then the cache's time left, dim.
function segments(c, now) {
  const elapsed = Math.max(0, now - c.at);
  const lifetime = TTL_MS[c.ttl];
  const stage = STAGES.find((st) => elapsed / lifetime < st.upTo) ?? STAGES[STAGES.length - 1];
  const left = lifetime - elapsed;
  const cacheText = left > 0 ? `cache ${minutes(left)} left` : "cache likely expired";
  return [
    { text: `${stage.icon} ${stage.word}`, props: { color: stage.color, bold: true }, sgr: `1;${stage.sgr}` },
    { text: ` · ${minutes(elapsed)} since last request`, props: {}, sgr: "" },
    { text: ` · ${cacheText} (${c.ttl})`, props: { dimColor: true }, sgr: "2" },
  ];
}

function plain(parts) {
  return parts.map((p) => p.text).join("");
}

function escaped(parts) {
  return parts.map((p) => (p.sgr ? `\x1b[${p.sgr}m${p.text}\x1b[0m` : p.text)).join("");
}

// Whole minutes, rounded down: <1m, 4m, 1h 4m, and >24h past a day. The
// ticker still runs each second, but the line only changes when a minute passes.
function minutes(ms) {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  if (m >= 24 * 60) return ">24h";
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
