// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
//
// Token Weather: a live forecast of the context window, above the prompt.
//
// turn.complete: after each main-loop turn, read the context window's fill
// from $.session.usage() (the same figures the status line shows) and keep
// the last HISTORY readings, one per turn.
// tool.call: during a turn, refresh that turn's reading after each tool.
// classic.SessionStart: start over for every session the process runs (start,
// /clear, resume), from the resumed transcript's size when there is one.
// session.compact: show the size after a compaction straight away.
// ui.render (AbovePrompt): one line: icon, forecast word, percent, tokens
// used of the window, and a block-character chart of the recent turns.
//
// The host reads on(...) and $.noun.method(...) from source, so they are
// spelled literally, and helpers that take $ are top-level functions.

const HISTORY = 12;
const BARS = "▁▂▃▄▅▆▇█";

// Forecast bands, by percent of the window used.
const FORECAST = [
// Single-width text symbols, not emoji: they line up in every terminal font.
  { upTo: 25, icon: "☀", word: "Clear", color: "yellow" },
  { upTo: 50, icon: "☁", word: "Cloudy", color: "cyan" },
  { upTo: 75, icon: "☂", word: "Showers", color: "blue" },
  { upTo: 90, icon: "☇", word: "Storm", color: "magenta" },
  { upTo: Infinity, icon: "↯", word: "Compact soon", color: "red" },
];

// Readings: { tokens, window, percent }, oldest first.
let readings = [];
// True from a turn's start until its first reading, which adds a bar; later
// readings in the same turn replace it.
let isNewTurn = true;

export function register(on) {
  // Fires for every session the process runs, not only the first. For a
  // resumed session $.session.usage() has no figure until it answers, and
  // after a /clear it still holds the old session's, so use the event's.
  on("classic.SessionStart", async ($, e, next) => {
    const result = await next(e);
    if (e.source !== "compact") {
      readings = [];
      isNewTurn = true;
      await record($, e.context_tokens ?? 0, false);
    }
    return result;
  });

  // Compaction isn't a turn, and usage() still reports the response before it.
  on("session.compact", async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId && e.trigger !== "precompute" && !result?.skip && typeof result?.tokensAfter === "number") {
      await record($, result.tokensAfter, false);
    }
    return result;
  });

  on("turn.start", ($, e, next) => {
    if (!e.agentId) {
      isNewTurn = true;
    }
    return next(e);
  });

  on("tool.call", async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId) {
      await takeReading($);
    }
    return result;
  });

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (e.agentId) {
      return result;
    }
    await takeReading($);
    return result;
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.hasSurvey || readings.length === 0) {
      return next(e);
    }
    // The forecast can wait: if another mod draws in the band (Blast Radius
    // holding a command, say), show that instead.
    // `{ type: "engine" }` means nothing below drew and core would draw its own.
    const other = await next(e);
    if (other && other.type !== "engine") {
      return other;
    }
    const { Box, Text } = $.ui.resolve(e);
    return band(Box, Text, e.bodyColumns ?? 80);
  });
}

// A reading from usage(): a turn's first adds a bar, later ones replace it.
async function takeReading($) {
  await record($, null, !isNewTurn);
  isNewTurn = false;
}

// tokens: null reads them from usage().
async function record($, tokens, replace) {
  try {
    const { context } = await $.session.usage();
    if (!context || !context.window) {
      return;
    }
    tokens ??= context.tokens ?? 0;
    const window = 200_000;
    // const percent = Math.round(context.percent ?? (tokens / context.window) * 100);
    const percent = Math.round((tokens / window) * 100);
    // A new session's reading is 0 before any response; drop it once real readings arrive.
    readings = readings.filter((r) => r.tokens > 0);
    if (replace) {
      readings.pop();
    }
    // readings.push({ tokens, window: context.window, percent });
    readings.push({ tokens, window, percent });
    if (readings.length > HISTORY) {
      readings = readings.slice(-HISTORY);
    }
    $.ui.invalidate("ui.render");
  } catch {
    // No reading this time; the band keeps the last one.
  }
}

function band(Box, Text, columns) {
  const now = readings[readings.length - 1];
  const f = forecastFor(now.percent);
  const trend = trendWord();
  const parts = [
    Text({ color: f.color, bold: true, children: `${f.icon}  ${f.word}` }),
    Text({ children: `  ${now.percent}% of context` }),
    Text({ dimColor: true, children: `  ${short(now.tokens)} / ${short(now.window)}` }),
  ];
  if (columns >= 60) {
    parts.push(Text({ dimColor: true, children: "   last turns " }));
    parts.push(Text({ color: f.color, children: chart() }));
    if (trend) {
      parts.push(Text({ dimColor: true, children: `  ${trend}` }));
    }
  }
  return Box({ flexDirection: "row", paddingX: 1, children: parts });
}

function forecastFor(percent) {
  return FORECAST.find((band) => percent < band.upTo) ?? FORECAST[FORECAST.length - 1];
}

// Bars scale to the busiest reading shown, so growth shows at any fill level.
function chart() {
  const top = Math.max(...readings.map((r) => r.tokens), 1);
  const bars = readings.map((r) => BARS[Math.min(BARS.length - 1, Math.floor((r.tokens / top) * (BARS.length - 1)))]);
  return bars.join("");
}

function trendWord() {
  if (readings.length < 2) {
    return "";
  }
  const delta = readings[readings.length - 1].tokens - readings[readings.length - 2].tokens;
  if (delta > 0) return `▲ +${short(delta)} last turn`;
  if (delta < 0) return `▼ ${short(-delta)} last turn`;
  return "steady";
}

function short(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}k`;
  return String(n);
}
