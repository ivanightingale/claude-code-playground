// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
//
// Blast Radius: holds a risky Bash command and shows what it would change.
//
// tool.call (Bash): if the command is risky, work out its blast radius, open a
// pane with Proceed and Cancel, and hold the call until one is pressed.
// ui.render (Pane): draws the report. If the surface won't place the pane (a
// narrow terminal), the same report is drawn in the AbovePrompt band instead.
//
// Holding: a hook has 10 s of its own time, but time spent inside a `$` call is
// free. So the hold loop waits on a short `$.process.run(["sleep", ...])` until
// a button's onPress sets the decision.
//
// The host reads `on(...)` and `$.noun.method(...)` from source, so they are
// spelled literally, and helpers that take `$` are top-level functions.

const PANE_ID = "blast-radius";
const POLL_SECONDS = "0.25";
const HOLD_LIMIT_MS = 10 * 60 * 1000;
const LIST_MAX = 10;
// Claude Code places a pane a mod opens by itself only in a terminal this wide.
const PANE_COLUMNS = 144;
// How long a band hold waits to be drawn before saying it can't be seen.
const BAND_WAIT_MS = 2000;

// The call being held, or null. One at a time: Bash calls in a turn run in order.
let held = null;

export function register(on) {
  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    const risk = classify(String(e.command ?? ""));
    if (risk === null) {
      return next(e);
    }
    // One hold at a time. If another risky call is already held (a subagent's,
    // say), wait until it is answered. `held` is claimed with no await between
    // the check and the claim, so two waiting calls can't both get through.
    while (held !== null) {
      if (next.signal.aborted) {
        return { deny: "Blast Radius held this command and did not run it: the turn was interrupted. Do not retry it unless the user asks you to." };
      }
      await $.process.run(["sleep", POLL_SECONDS], { timeoutMs: 5000 });
    }
    const mine = { command: String(e.command), risk, report: null, decision: null, where: "pane", bandDrawn: false };
    held = mine;

    let decision;
    let summary = risk.label;
    try {
      // Measure where the command will run: the session folder, moved by any
      // `cd dir &&` or `git -C dir` earlier in the same command line.
      const sessionCwd = await $.session.cwd();
      const lookup = makeLookup($, risk.vars);
      const where = risk.dir ? await resolveDir($, sessionCwd, risk.dir, lookup) : { cwd: sessionCwd };
      mine.report = where.cwd === null
        ? { summary: `${risk.label} (could not measure it)`, lines: [], note: where.note }
        : await measure($, risk, where.cwd, lookup);
      summary = mine.report.summary;

      const opened = await $.ui.open({ id: PANE_ID, title: "Blast Radius", focus: true, rows: paneRows(mine.report) });
      if (!opened.isPlaced) {
        mine.where = "band";
      }
      $.ui.invalidate("ui.render");

      const startedAt = await $.clock.now();
      let warned = false;
      while (mine.decision === null) {
        // The band may not redraw for one invalidate sent as the tool call
        // starts, so keep asking until it has drawn and settled.
        const waited = (await $.clock.now()) - startedAt;
        if (mine.where === "band" && (!mine.bandDrawn || waited < BAND_WAIT_MS)) {
          $.ui.invalidate("ui.render");
        }
        // Another mod may have the band, so nothing shows. Say so, and keep holding:
        // widening the terminal places the waiting pane.
        if (!warned && mine.where === "band" && !mine.bandDrawn && waited > BAND_WAIT_MS) {
          warned = true;
          $.ui.toast(`Blast Radius is holding a command: widen the terminal to ${PANE_COLUMNS} columns to answer, or turn off the mod that uses the band above the prompt.`);
        }
        if (next.signal.aborted) {
          mine.decision = "interrupted";
          break;
        }
        if ((await $.clock.now()) - startedAt > HOLD_LIMIT_MS) {
          mine.decision = "timeout";
          break;
        }
        await $.process.run(["sleep", POLL_SECONDS], { timeoutMs: 5000 });
      }
    } catch {
      mine.decision = "error"; // anything unexpected refuses the command
    } finally {
      decision = mine.decision;
      // Close this call's pane before releasing the hold, so the next call's
      // pane can't be the one that gets closed.
      // Close it even if it was never placed, or it would open, empty, when the
      // terminal is widened later.
      try {
        await $.ui.close({ id: PANE_ID });
      } catch {
        // the pane is already gone
      }
      if (held === mine) {
        held = null;
      }
      $.ui.invalidate("ui.render");
    }

    if (decision === "proceed") {
      $.ui.toast("Blast Radius: running it");
      return next(e);
    }
    const why = {
      cancel: "the user pressed Cancel",
      timeout: "no answer within 10 minutes",
      interrupted: "the turn was interrupted",
      error: "Blast Radius hit an error while holding it",
    }[decision] ?? "no answer was recorded";
    return {
      deny: `Blast Radius held this command and did not run it: ${why}. It would have: ${summary}. Do not retry it unless the user asks you to.`,
    };
  });

  on("ui.render", { component: "Pane" }, ($, e, next) => {
    if (e.requestId !== PANE_ID || held === null || held.report === null) {
      return next(e);
    }
    return draw($.ui.resolve(e), held);
  });

  on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
    if (held === null || held.report === null || held.where !== "band") {
      return next(e);
    }
    held.bandDrawn = true;
    return draw($.ui.resolve(e), held);
  });
}

// ---- What counts as risky -------------------------------------------------

// sudo options that take a value, so the value isn't read as the command.
const SUDO_VALUE_OPTIONS = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"]);
// Commands that only read, so a bare word "migrate" in them isn't a migration.
const READ_ONLY = new Set(["ls", "cat", "echo", "printf", "grep", "rg", "find", "less", "head", "tail", "cd", "git"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * A folder is the list of `cd` targets (words) taken so far, worked out when
 * measuring, because a target may hold a $VAR. null in the list is a `cd -`
 * or an empty popd, which depends on the shell's history.
 */
function joinDir(dir, arg) {
  return [...(dir ?? []), arg === undefined ? [{ text: "~", quote: "none" }] : arg];
}

/** Variables set by `NAME=value` or `export NAME=value` words, each kept with the variables it can see. */
function assign(vars, words) {
  const next = { ...vars };
  for (const word of words) {
    const at = word[0].text.indexOf("=");
    const value = [{ text: word[0].text.slice(at + 1), quote: word[0].quote }, ...word.slice(1)];
    next[word[0].text.slice(0, at)] = { word: value, scope: vars };
  }
  return next;
}

/** The first risky segment of a shell command, or null. */
function classify(command) {
  let dir = null; // where a `cd` earlier on the line moved to; null means the session folder
  let vars = {}; // variables set earlier on the line
  const scopes = []; // dir and vars to restore when a ( subshell ) closes
  const pushed = []; // pushd stack, for popd
  for (const raw of splitCommand(command)) {
    const opens = (raw.match(/^\s*\(+/)?.[0].trim().length) ?? 0;
    // Trailing redirects and & don't hide a closing ) : `(cd sub && make) > log`.
    const tail = raw.replace(/(?:\s*(?:\d*>>?|&>>?|<)\s*\S+|\s*&)+\s*$/, "");
    const closes = (tail.match(/\)+\s*$/)?.[0].trim().length) ?? 0;
    for (let k = 0; k < opens; k += 1) {
      scopes.push([dir, vars]);
    }
    const risk = classifySegment(raw, dir, pushed);
    if (risk?.set !== undefined) {
      vars = assign(vars, risk.set);
    } else if (risk !== null && risk.cd === undefined) {
      return { ...risk, vars };
    } else if (risk !== null) {
      dir = risk.cd; // a cd, pushd or popd moved the folder
    }
    for (let k = 0; k < closes && scopes.length > 0; k += 1) {
      [dir, vars] = scopes.pop(); // a cd inside ( ... ) doesn't outlive it
    }
  }
  return null;
}

/**
 * Splits a command line on &&, ||, ;, | and line breaks, the way the shell
 * would: not inside quotes, and not inside a heredoc's body, so the text of a
 * commit message or a file written with `cat <<EOF` isn't read as commands.
 */
function splitCommand(command) {
  const segments = [];
  const heredocs = []; // delimiters of heredocs started on the current line, in order
  let current = "";
  let i = 0;
  const cut = () => {
    segments.push(current);
    current = "";
  };
  while (i < command.length) {
    const c = command[i];
    if (c === "\\") {
      current += command.slice(i, i + 2);
      i += 2;
    } else if (c === "'" || c === '"') {
      // Find the closing quote; inside "...", a backslash escapes the next character.
      let j = i + 1;
      while (j < command.length && command[j] !== c) {
        j += c === '"' && command[j] === "\\" ? 2 : 1;
      }
      current += command.slice(i, j + 1);
      i = j + 1;
    } else if (command.startsWith("<<", i) && command[i + 2] !== "<") {
      // A bare number after << is read as a shift, as in $(( 1 << 2 )).
      const m = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s\d;&|<>()'"][^\s;&|<>()'"]*))/.exec(command.slice(i));
      if (m === null) {
        current += "<<";
        i += 2;
      } else {
        heredocs.push({ word: m[2] ?? m[3] ?? m[4], tabs: m[1] === "-" });
        current += m[0];
        i += m[0].length;
      }
    } else if (c === "\n") {
      cut();
      i += 1;
      // Skip each heredoc's body, up to the line that is its delimiter.
      for (const { word, tabs } of heredocs.splice(0)) {
        while (i < command.length) {
          const end = command.indexOf("\n", i);
          const line = command.slice(i, end === -1 ? command.length : end);
          i = end === -1 ? command.length : end + 1;
          if ((tabs ? line.replace(/^\t+/, "") : line) === word) {
            break;
          }
        }
      }
    } else if (command.startsWith("&&", i) || command.startsWith("||", i)) {
      cut();
      i += 2;
    } else if (c === ";" || c === "|") {
      cut();
      i += 1;
    } else {
      current += c;
      i += 1;
    }
  }
  segments.push(current);
  return segments;
}

// Words that can come before the real command without changing what it does.
const PREFIXES = new Set(["command", "exec", "env", "nohup", "time", "then", "do", "else", "!"]);

/** One segment: a risk, { cd } for a folder change, { set } for variable assignments, or null. */
function classifySegment(segment, dir, pushed) {
  {
    // Only ever shortened from the front, so the last words.length of lexed line up with words.
    // A closing } only ends a { group } as a word of its own, so ${D} keeps its brace.
    const lexed = lex(segment.trim().replace(/^[({]+\s*/, "").replace(/(?:\s*\)+|(?:^|\s+)\}+)$/, ""));
    const words = lexed.map(plain);
    while (words.length > 0 && ASSIGNMENT.test(words[0])) {
      words.shift(); // leading VAR=value
    }
    if (words.length === 0) {
      return lexed.length > 0 ? { set: lexed } : null; // a line of its own, so it sets shell variables
    }
    if (words[0] === "sudo") {
      words.shift();
      while (words.length > 0 && words[0].startsWith("-")) {
        const option = words.shift();
        if (SUDO_VALUE_OPTIONS.has(option)) {
          words.shift();
        }
      }
    }
    while (words.length > 0 && (PREFIXES.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
      words.shift();
    }
    if (words[0] === "nice") {
      words.shift();
      if (words[0] === "-n") {
        words.splice(0, 2);
      } else if (/^-\d+$/.test(words[0] ?? "")) {
        words.shift();
      }
    }
    const [first, ...args] = words;
    if (first === undefined) {
      return null;
    }
    const argWords = lexed.slice(lexed.length - args.length);
    const cmd = first.replace(/^\\/, ""); // \rm skips aliases; it's still rm
    if (cmd === "export") {
      return { set: argWords.filter((w, k) => ASSIGNMENT.test(args[k])) };
    }
    if (cmd === "cd") {
      return { cd: args[0] === "-" ? joinDir(dir, null) : joinDir(dir, argWords[0]) };
    }
    if (cmd === "pushd") {
      pushed.push(dir);
      return { cd: joinDir(dir, argWords[0]) };
    }
    if (cmd === "popd") {
      return { cd: pushed.length > 0 ? pushed.pop() : joinDir(dir, null) };
    }
    if (cmd === "rm" || cmd.endsWith("/rm")) {
      const flags = args.filter((a) => a.startsWith("-"));
      const recursive = flags.some((f) => f === "--recursive" || (/^-[^-]/.test(f) && /[rR]/.test(f)));
      const force = flags.some((f) => f === "--force" || (/^-[^-]/.test(f) && f.includes("f")));
      if (recursive || force) {
        const kept = args.flatMap((a, k) => (!a.startsWith("-") || a === "-" ? [k] : []));
        const targets = kept.map((k) => args[k]);
        const targetWords = kept.map((k) => argWords[k]);
        return { kind: "rm", label: `rm ${flags.join(" ")}`.trim(), targets, targetWords, dir };
      }
    }
    if (cmd === "git") {
      // Git's own options come before the subcommand; -C moves where it runs.
      let gitDir = dir;
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) {
        if (args[i] === "-C" && i + 1 < args.length) {
          gitDir = joinDir(gitDir, argWords[i + 1]);
          i += 2;
        } else if (args[i] === "-c" && i + 1 < args.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      if (sub === "reset" && rest.includes("--hard")) {
        return { kind: "git-reset", label: "git reset --hard", args: rest, dir: gitDir };
      }
      if (sub === "clean") {
        return { kind: "git-clean", label: "git clean", args: rest, dir: gitDir };
      }
      if (sub === "push" && rest.some((a) => a === "--force" || a === "-f" || a.startsWith("--force-with-lease") || /^\+/.test(a))) {
        return { kind: "git-push-force", label: "git push --force", args: rest, dir: gitDir };
      }
      const stagedOnly = sub === "restore" && rest.includes("--staged") && !rest.includes("--worktree") && !rest.includes("-W");
      if ((sub === "checkout" || sub === "restore") && rest.includes(".") && !stagedOnly) {
        return { kind: "git-checkout", label: `git ${sub} -- .`, args: rest, dir: gitDir };
      }
    }
    const joined = words.join(" ");
    if (/\balembic\s+upgrade\b/.test(joined)) {
      return { kind: "migrate", tool: "alembic", label: "alembic upgrade", dir };
    }
    if (/\bdb:migrate(?!:status\b)/.test(joined)) {
      return { kind: "migrate", tool: "rails", label: "db:migrate", dir };
    }
    if (/\bprisma\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "prisma", label: "prisma migrate", dir };
    }
    if (/\bmanage\.py\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "django", label: "manage.py migrate", dir };
    }
    // Any other tool: `migrate` as its subcommand (`flyway migrate`, `php artisan migrate`).
    if (!READ_ONLY.has(cmd) && args.filter((a) => !a.startsWith("-")).slice(0, 2).includes("migrate")) {
      return { kind: "migrate", tool: "unknown", label: "migrate", dir };
    }
  }
  return null;
}

// Checks a folder exists and gives its real path. The folder is passed as an
// argument, never as source.
const CD_SCRIPT = `unset CDPATH; cd -- "$1" 2>/dev/null && pwd -P`;

/** { cwd } for the folder the command runs in, or { cwd: null, note } if it can't be worked out. */
async function resolveDir($, sessionCwd, dir, lookup) {
  let path = sessionCwd;
  for (const word of dir) {
    if (word === null) {
      path = null; // `cd -` and an empty popd depend on the shell's history
      continue;
    }
    const { fields, problems } = await expandWord(word, lookup);
    if (problems.length > 0) {
      return { cwd: null, note: `Couldn't work out the folder it runs in: ${problems.join("; ")}.` };
    }
    const target = fields[0]?.text ?? "";
    path = target.startsWith("/") ? target : path === null ? null : `${path}/${target}`;
  }
  if (path === null) {
    return { cwd: null, note: "The command moves with cd - or popd first, so I can't tell which folder it runs in." };
  }
  const run = await $.process.run(["bash", "-c", CD_SCRIPT, "blast-radius", path], { cwd: sessionCwd, timeoutMs: 5000 });
  const out = run.stdout.trim();
  return run.exitCode === 0 && out !== ""
    ? { cwd: out }
    : { cwd: null, note: `Couldn't find the folder ${path}, so I couldn't measure what this would change.` };
}

/**
 * Splits one segment into words. Each word is a list of parts { text, quote },
 * where quote is "none", "double", or "single" (also used for a backslash-escaped
 * character), so `"$D"/*` stays one word and the shell's expansion rules can be
 * applied later. Good enough to read flags and paths.
 */
function lex(text) {
  const words = [];
  let word = null;
  const add = (t, quote) => {
    word ??= [];
    const last = word[word.length - 1];
    if (last !== undefined && last.quote === quote) {
      last.text += t;
    } else {
      word.push({ text: t, quote });
    }
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      if (word !== null) {
        words.push(word);
        word = null;
      }
      i += 1;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end === -1 ? text.length : end;
      add(text.slice(i + 1, stop), "single");
      i = stop + 1;
    } else if (c === '"') {
      add("", "double");
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length && '$`"\\'.includes(text[i + 1])) {
          add(text[i + 1], "single"); // \$ inside "..." is a literal $
          i += 2;
        } else {
          add(text[i], "double");
          i += 1;
        }
      }
      i += 1;
    } else if (c === "\\" && i + 1 < text.length) {
      add(text[i + 1], "single");
      i += 2;
    } else {
      add(c, "none");
      i += 1;
    }
  }
  if (word !== null) {
    words.push(word);
  }
  return words;
}

/** A word's text with the quotes taken off and nothing expanded. */
function plain(word) {
  return word.map((p) => p.text).join("");
}

// ---- Expanding variables --------------------------------------------------

// Reads one variable from the environment. The name is checked by the caller and
// passed as an argument; ${!1} reads it without running anything in its value.
const ENV_SCRIPT = `if [ -n "\${!1+x}" ]; then printf %s "\${!1}"; else exit 3; fi`;

/** A cached name -> { value, problems, blocked } lookup: line variables first, then the environment. */
function makeLookup($, vars) {
  const cache = new Map();
  return (name) => {
    if (!cache.has(name)) {
      cache.set(name, lookupVar($, vars ?? {}, name));
    }
    return cache.get(name);
  };
}

async function lookupVar($, vars, name) {
  const set = vars[name];
  if (set !== undefined) {
    // An assignment's value isn't split or globbed.
    const { fields, problems, blocked } = await expandWord(set.word, makeLookup($, set.scope), true);
    return { value: fields[0]?.text ?? "", problems, blocked };
  }
  const run = await $.process.run(["bash", "-c", ENV_SCRIPT, "blast-radius", name], { timeoutMs: 5000 });
  return { value: run.exitCode === 0 ? run.stdout : undefined, problems: [], blocked: false };
}

/**
 * Expands a word the way the shell would: ~, $NAME and ${NAME}, then splitting
 * an unquoted value on spaces. Nothing is run. Returns { fields, problems, blocked }:
 * each field is { text, path, glob }, where path escapes the glob characters
 * that came from quotes, for compgen -G. problems lists what couldn't be
 * expanded, or a variable that's unset or empty; blocked means the value can't be
 * known at all ($(...), `...`, $1 and the like).
 */
async function expandWord(word, lookup, isAssignment = false) {
  const fields = [];
  const problems = [];
  let blocked = false;
  let cur = null; // pieces of the field being built: { s, active }, active = glob characters work
  const add = (s, active) => {
    cur ??= [];
    cur.push({ s, active });
  };
  for (const [k, part] of word.entries()) {
    let text = part.text;
    if (part.quote === "single") {
      add(text, false);
      continue;
    }
    const unquoted = part.quote === "none" && !isAssignment;
    if (part.quote === "double") {
      add("", false); // "" is still a word
    }
    if (k === 0 && part.quote === "none" && /^~(?=\/|$)/.test(text)) {
      const home = await lookup("HOME");
      if (!home.value) {
        problems.push("~ needs $HOME, which is not set here");
      }
      add(home.value ?? "", false);
      text = text.slice(1);
    }
    const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|\$[({0-9@*#?$!-]|`[^`]*`?/g;
    let at = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > at) {
        add(text.slice(at, m.index), unquoted);
      }
      at = re.lastIndex;
      const name = m[1] ?? m[2];
      if (name === undefined) {
        blocked = true;
        problems.push(`${m[0].startsWith("`") ? "`...`" : `${m[0]}...`} can't be expanded without running it`);
        continue;
      }
      const found = await lookup(name);
      problems.push(...found.problems);
      blocked ||= found.blocked;
      if (!found.value) {
        problems.push(`$${name} is ${found.value === undefined ? "not set" : "empty"} here`);
      }
      const value = found.value ?? "";
      if (!unquoted) {
        add(value, false);
        continue;
      }
      // An unquoted value is split on spaces, and its glob characters work.
      value.split(/[ \t\n]+/).forEach((piece, n) => {
        if (n > 0 && cur !== null) {
          fields.push(cur);
          cur = null;
        }
        if (piece !== "") {
          add(piece, true);
        }
      });
    }
    if (at < text.length) {
      add(text.slice(at), unquoted);
    }
  }
  if (cur !== null) {
    fields.push(cur);
  }
  return {
    fields: fields.map((pieces) => {
      const glob = pieces.some((p) => p.active && /[*?[]/.test(p.s));
      return {
        text: pieces.map((p) => p.s).join(""),
        path: pieces.map((p) => (glob && !p.active ? p.s.replace(/[\\*?[\]]/g, "\\$&") : p.s)).join(""),
        glob,
      };
    }),
    problems,
    blocked,
  };
}

// ---- Measuring the blast radius -------------------------------------------

/** { summary, lines, note } for the pane. Never throws: a failed read is said, not hidden. */
async function measure($, risk, cwd, lookup) {
  try {
    if (risk.kind === "rm") {
      return await measureRm($, risk, cwd, lookup);
    }
    if (risk.kind === "migrate") {
      return await measureMigrations($, risk, cwd);
    }
    return await measureGit($, risk, cwd);
  } catch (error) {
    return { summary: `${risk.label} (could not measure it)`, lines: [], note: `Could not measure: ${String(error?.message ?? error).slice(0, 200)}` };
  }
}

// The paths are passed to bash as arguments, never as source, so nothing in
// them runs. Each is marked g: (a glob, expanded with compgen -G, which doesn't
// run command substitutions) or l: (a literal path).
const RM_SCRIPT = `
shopt -s nullglob dotglob
paths=()
for a in "$@"; do
  p="\${a#?:}"
  if [[ "$a" == g:* ]]; then
    while IFS= read -r m; do paths+=("$m"); done < <(compgen -G "$p")
  elif [[ -e "$p" || -L "$p" ]]; then
    paths+=("$p")
  fi
done
if (( \${#paths[@]} == 0 )); then echo "0 0 0"; exit 0; fi
# A relative path gets ./ in front, so find never reads a name like -delete as an action.
for i in "\${!paths[@]}"; do case "\${paths[$i]}" in /*) ;; *) paths[$i]="./\${paths[$i]}";; esac; done
files=$(find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | wc -l | tr -d ' ')
kb=$(du -skc "\${paths[@]}" 2>/dev/null | tail -n1 | cut -f1)
echo "$files $(( \${kb:-0} * 1024 )) \${#paths[@]}"
find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | head -n ${LIST_MAX}
`;

async function measureRm($, risk, cwd, lookup) {
  if (risk.targets.length === 0) {
    return { summary: "rm with no paths", lines: [], note: "No paths to expand." };
  }
  // A target whose variables can't be worked out isn't measured, and the pane
  // says so, rather than reporting that it would delete nothing.
  const args = [];
  const shown = [];
  const problems = [];
  for (const [k, word] of risk.targetWords.entries()) {
    const { fields, problems: found, blocked } = await expandWord(word, lookup);
    if (found.length > 0) {
      const becomes = blocked ? "" : `, so ${risk.targets[k]} becomes ${fields.map((f) => f.text).join(" ") || "nothing"} unless the shell has it set`;
      problems.push(`${found.join(", ")}${becomes}`);
      continue;
    }
    for (const f of fields) {
      if (f.text !== "") {
        args.push(`${f.glob ? "g" : "l"}:${f.path}`);
        shown.push(f.text);
      }
    }
  }
  const unmeasured = problems.length > 0 ? ` Not measured: ${problems.join("; ")}.` : "";
  const more = problems.length > 0 ? ", or more" : "";
  if (args.length === 0) {
    return problems.length > 0
      ? { summary: `${risk.label}: could not measure it`, lines: [], note: unmeasured.trim() }
      : { summary: "rm with no paths", lines: [], note: "No paths to expand." };
  }
  const run = await $.process.run(["bash", "-c", RM_SCRIPT, "blast-radius", ...args], { cwd, timeoutMs: 15000 });
  const [head, ...rest] = run.stdout.split("\n").filter((l) => l !== "");
  const [files, bytes, found] = (head ?? "0 0 0").split(" ").map(Number);
  if (!found) {
    return problems.length > 0
      ? { summary: `${risk.label}: could not measure it`, lines: [], note: `No file matches ${shown.join(" ")}.${unmeasured}` }
      : { summary: `delete nothing: no file matches ${shown.join(" ")}`, lines: [], note: "The paths don't exist, so rm has nothing to remove." };
  }
  if (!files) {
    return { summary: `delete ${found} ${found === 1 ? "path" : "paths"} with no files in ${found === 1 ? "it" : "them"}${more}`, lines: [], note: `Paths: ${shown.join(" ")}.${unmeasured}` };
  }
  return {
    summary: `delete ${files} ${files === 1 ? "file" : "files"} (about ${size(bytes)})${more}`,
    lines: rest.map((l) => l.replace(/^\.\//, "")),
    more: Math.max(0, files - rest.length),
    note: `Paths: ${shown.join(" ")}.${unmeasured}`,
  };
}

async function measureGit($, risk, cwd) {
  if (risk.kind === "git-push-force") {
    return await measurePush($, risk, cwd);
  }
  if (risk.kind === "git-clean") {
    const flags = [];
    const paths = [];
    for (let i = 0; i < risk.args.length; i += 1) {
      const a = risk.args[i];
      if (a === "--") {
        paths.push(...risk.args.slice(i + 1));
        break;
      }
      if (a === "-e" || a === "--exclude") {
        flags.push(a, risk.args[i + 1] ?? "");
        i += 1;
      } else if (a.startsWith("--exclude=") || /^-e./.test(a)) {
        flags.push(a);
      } else if (/^-[a-zA-Z]+$/.test(a)) {
        const kept = a.replace(/[finq]/g, ""); // -n is added below; -f, -i and -q would change the dry run
        if (kept !== "-") {
          flags.push(kept);
        }
      } else if (!a.startsWith("-")) {
        paths.push(a);
      }
    }
    const run = await $.process.run(["git", "clean", "-n", ...flags, "--", ...paths], { cwd, timeoutMs: 15000 });
    if (run.exitCode !== 0) {
      return { summary: "git clean (could not dry-run it)", lines: [], note: run.stderr.trim().slice(0, 200) };
    }
    const gone = run.stdout.split("\n").filter((l) => l.startsWith("Would remove ")).map((l) => l.slice(13));
    return {
      summary: gone.length === 0 ? "remove nothing: no untracked files match" : `remove ${gone.length} untracked ${gone.length === 1 ? "path" : "paths"}`,
      lines: gone.slice(0, LIST_MAX),
      more: Math.max(0, gone.length - LIST_MAX),
      note: "From git clean -n. Untracked files are not in git, so they can't be recovered.",
    };
  }
  const status = await $.process.run(["git", "status", "--porcelain"], { cwd, timeoutMs: 15000 });
  if (status.exitCode !== 0) {
    return { summary: `${risk.label} (not a git repo here?)`, lines: [], note: status.stderr.trim().slice(0, 200) };
  }
  const rows = status.stdout.split("\n").filter((l) => l.length > 3 && !l.startsWith("??"));
  // reset --hard drops staged and unstaged changes; checkout -- . drops unstaged ones.
  const lost = risk.kind === "git-reset" ? rows : rows.filter((l) => l[1] !== " ");
  const stat = await $.process.run(["git", "diff", "--shortstat", risk.kind === "git-reset" ? "HEAD" : "--"], { cwd, timeoutMs: 15000 });
  return {
    summary: lost.length === 0 ? "discard nothing: no uncommitted changes" : `discard uncommitted changes in ${lost.length} ${lost.length === 1 ? "file" : "files"}`,
    lines: lost.slice(0, LIST_MAX).map((l) => `${l.slice(0, 2)} ${l.slice(3)}`),
    more: Math.max(0, lost.length - LIST_MAX),
    note: stat.stdout.trim() !== "" ? `${stat.stdout.trim()}. Uncommitted changes can't be recovered.` : "From git status --porcelain.",
  };
}

async function measurePush($, risk, cwd) {
  const positional = risk.args.filter((a) => !a.startsWith("-"));
  const remote = positional[0] ?? "origin";
  // A refspec is src:dst. With no colon, the local branch of the same name is pushed.
  const spec = (positional[1] ?? "").replace(/^\+/, "");
  let [source, branch] = spec.includes(":") ? spec.split(":") : [spec, spec];
  branch = (branch ?? "").replace(/^refs\/heads\//, "");
  if (!branch) {
    const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
    branch = head.stdout.trim();
    source = "HEAD";
  } else if (branch === "HEAD") {
    // `git push origin HEAD` pushes the current branch to its namesake.
    const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
    branch = head.stdout.trim();
    source = "HEAD";
  }
  source = source || "HEAD";
  const ref = `${remote}/${branch}`;
  const known = await $.process.run(["git", "rev-parse", "--verify", "--quiet", ref], { cwd, timeoutMs: 10000 });
  if (known.exitCode !== 0) {
    return { summary: `force-push to ${ref}`, lines: [], note: `No local copy of ${ref}, so I can't tell which commits the push would drop. Run git fetch first.` };
  }
  const log = await $.process.run(["git", "log", "--oneline", "--no-decorate", `${source}..${ref}`], { cwd, timeoutMs: 15000 });
  const dropped = log.stdout.split("\n").filter((l) => l !== "");
  return {
    summary: dropped.length === 0 ? `force-push to ${ref}: drops no commits` : `force-push to ${ref}: drops ${dropped.length} ${dropped.length === 1 ? "commit" : "commits"}`,
    lines: dropped.slice(0, LIST_MAX),
    more: Math.max(0, dropped.length - LIST_MAX),
    note: `Commits on ${ref} that ${source} doesn't have, as of the last fetch.`,
  };
}

const MIGRATION_LISTERS = {
  django: { argv: ["python3", "manage.py", "showmigrations", "--plan"], pending: (l) => l.startsWith("[ ]"), strip: (l) => l.slice(4) },
  alembic: { argv: ["alembic", "history", "-r", "current:head"], pending: (l) => l.includes("->"), strip: (l) => l },
  rails: { argv: ["bin/rails", "db:migrate:status"], pending: (l) => /^\s*down\b/.test(l), strip: (l) => l.trim() },
  prisma: { argv: ["npx", "--no-install", "prisma", "migrate", "status"], pending: (l) => /^\s{2}\S/.test(l), strip: (l) => l.trim() },
};

async function measureMigrations($, risk, cwd) {
  const lister = MIGRATION_LISTERS[risk.tool];
  if (lister === undefined) {
    return { summary: "run migrations", lines: [], note: "I can't list the pending migrations for this tool, so the list is not shown." };
  }
  let run;
  try {
    run = await $.process.run(lister.argv, { cwd, timeoutMs: 20000 });
  } catch (error) {
    run = { exitCode: -1, stdout: "", stderr: String(error?.message ?? error) };
  }
  if (run.exitCode !== 0) {
    return { summary: `run ${risk.label}`, lines: [], note: `Couldn't list pending migrations (${lister.argv.join(" ")} failed).` };
  }
  const pending = run.stdout.split("\n").filter(lister.pending).map(lister.strip);
  return {
    summary: pending.length === 0 ? `run ${risk.label}: nothing pending` : `apply ${pending.length} pending ${pending.length === 1 ? "migration" : "migrations"}`,
    lines: pending.slice(0, LIST_MAX),
    more: Math.max(0, pending.length - LIST_MAX),
    note: `From ${lister.argv.join(" ")}.`,
  };
}

function size(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${bytes || 0} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = -1;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

// ---- Drawing --------------------------------------------------------------

function paneRows(report) {
  return Math.min(24, 9 + report.lines.length + (report.more ? 1 : 0));
}

function draw(t, state) {
  const { Box, Text, Button } = t;
  const { report } = state;
  const list = report.lines.map((line, i) => Text({ key: `l${i}`, children: `  ${line}`, wrap: "truncate-end" }));
  if (report.more) {
    list.push(Text({ key: "more", dimColor: true, children: `  + ${report.more} more` }));
  }
  // The buttons answer the call this pane was drawn for, never whichever one is held now.
  const decide = (choice) => () => {
    if (state.decision === null) {
      state.decision = choice;
    }
  };
  return Box({
    flexDirection: "column",
    borderStyle: "round",
    borderColor: "yellow",
    paddingX: 1,
    children: [
      Text({ key: "title", bold: true, color: "yellow", children: `⚠ Blast Radius · ${state.risk.label}` }),
      Text({ key: "cmd", children: [Text({ dimColor: true, children: "Command  " }), Text({ bold: true, children: state.command })], wrap: "truncate-end" }),
      Text({ key: "sum", children: [Text({ dimColor: true, children: "Would    " }), Text({ color: "red", bold: true, children: report.summary })] }),
      Box({ key: "list", flexDirection: "column", marginTop: 1, children: list }),
      report.note ? Text({ key: "note", dimColor: true, italic: true, children: report.note, wrap: "wrap" }) : null,
      Box({
        key: "buttons",
        marginTop: 1,
        gap: 2,
        children: [
          Button({ key: "proceed", label: "Proceed", hotkey: "1", plain: true, onPress: decide("proceed") }),
          Button({ key: "cancel", label: "Cancel", hotkey: "2", plain: true, autoFocus: true, onPress: decide("cancel") }),
          Text({ key: "hint", dimColor: true, children: "Claude is waiting on your answer" }),
        ],
      }),
    ],
  });
}
