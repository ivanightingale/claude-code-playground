// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

import { expect, mock, test } from "claude-code/testing";

const SESSION = "s1";
const NOW = 1_000_000_000;

const STATUS_LINE = {
  plugin: "cache-timer",
  surface: "terminal",
  component: "StatusLine",
  props: { text: null, isManaged: false, isWorking: false, maxRows: 5, columns: 100 },
} as const;

async function resumed($, on, at: number) {
  on("classic.SessionStart", () => ({}));
  const clock = mock.clock(on, { now: NOW });
  mock.store(on, { [`session:${SESSION}`]: { at, ttl: "5m" } });
  await $.classic.SessionStart({ source: "resume", session_id: SESSION });
  return clock;
}

test("a resumed session shows its stage in color", async ($, on) => {
  await resumed($, on, NOW - 3 * 60_000);
  const ui = await $.ui.mount(STATUS_LINE);
  const stage = await ui.find({ type: "Text", text: "☼ Warm" });
  expect(stage?.props.color).toBe("yellow");
  expect(await ui.find({ type: "Text", text: /3m since last request/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /cache 2m left \(5m\)/ })).toBeDefined();
});

test("each stage has its own color", async ($, on) => {
  const clock = await resumed($, on, NOW);
  const seen: Array<[string, unknown]> = [];
  for (const [ms, word] of [[0, "Hot"], [2 * 60_000, "Warm"], [2 * 60_000, "Cooling"], [60_000, "Cold"]] as const) {
    await clock.advance(ms);
    const ui = await $.ui.mount(STATUS_LINE);
    const stage = await ui.find({ type: "Text", text: new RegExp(word) });
    seen.push([word, stage?.props.color]);
    await ui.unmount();
  }
  expect(seen).toEqual([["Hot", "red"], ["Warm", "yellow"], ["Cooling", "cyan"], ["Cold", "blue"]]);
});

test("past a day the time reads >24h", async ($, on) => {
  await resumed($, on, NOW - 3 * 24 * 60 * 60_000);
  const ui = await $.ui.mount(STATUS_LINE);
  expect(await ui.find({ type: "Text", text: /❄ Cold/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: / · >24h since last request/ })).toBeDefined();
});

test("under a status line command it adds a colored line", async ($, on) => {
  let text: string | null = null;
  on("ui.render", { component: "StatusLine" }, async (_, e, next) => {
    text = e.props.text;
    return next(e);
  });
  await resumed($, on, NOW - 60_000);
  await $.ui.mount({ ...STATUS_LINE, props: { ...STATUS_LINE.props, text: "main" } });
  expect(text).toBe("main\n\x1b[1;31m♨ Hot\x1b[0m · 1m since last request\x1b[2m · cache 4m left (5m)\x1b[0m");
});

test("a new session shows nothing", async ($, on) => {
  on("classic.SessionStart", () => ({}));
  mock.clock(on, { now: NOW });
  mock.store(on, { [`session:${SESSION}`]: { at: NOW, ttl: "5m" } });
  await $.classic.SessionStart({ source: "startup", session_id: SESSION });
  const ui = await $.ui.mount(STATUS_LINE);
  expect(await ui.find({ type: "Text", text: /since last request/ })).toBeUndefined();
});
