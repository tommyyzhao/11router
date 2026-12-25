import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { normalizeToolResult } from "../../open-sse/rtk/index.js";
import { detectFilter } from "../../open-sse/rtk/autodetect.js";
import { goTest } from "../../open-sse/rtk/filters/goTest.js";
import { gitStatus } from "../../open-sse/rtk/filters/gitStatus.js";
import { ls } from "../../open-sse/rtk/filters/ls.js";
import { pytest } from "../../open-sse/rtk/filters/pytest.js";

// A backtracking regex blocks its thread, so vitest's own timeout cannot fire.
// Each shape runs in a child that is killed at the limit. Linear code needs
// milliseconds here; the quadratic patterns needed a minute or more.
const LIMIT_MS = 20_000;
const N = 300_000;
const RTK = new URL("../../open-sse/rtk/index.js", import.meta.url).href;
const row = "-rw-r--r--  1 user  staff  1 Jan 12 10:30 a.js\n";

// [text before the run, repeated unit, text after the run, tool name]
const SHAPES = {
  "ls: whitespace run inside a row": [`total 9\n${row}col`, " ", "end", "Bash"],
  "pytest: blank run before the last line": ["=== test session starts ===\n=== FAILURES ===\nE  x", "\n", "tail", "Bash"],
  "git status: whitespace run in a long-form row": ["On branch main\nmodified:", " ", "a\u2028b", "Bash"],
  "ANSI: OSC openers without a terminator": ["", "\x1b]", "", "Bash"],
};

function compressInChild(messages) {
  const code = `import { compressMessages } from ${JSON.stringify(RTK)};
    let s = ""; for await (const c of process.stdin) s += c;
    const body = { messages: JSON.parse(s) };
    if (!compressMessages(body, true)) process.exit(1);
    process.stdout.write("done");`;
  return execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], {
    input: JSON.stringify(messages), encoding: "utf8", timeout: LIMIT_MS, killSignal: "SIGKILL", cwd: fileURLToPath(new URL(".", import.meta.url)),
  });
}

const toolResult = (name, content) => [
  { role: "assistant", tool_calls: [{ id: "a", type: "function", function: { name, arguments: "{}" } }] },
  { role: "tool", tool_call_id: "a", content },
];

describe("RTK regexes stay linear on long runs", () => {
  for (const [title, [head, unit, tail, tool]] of Object.entries(SHAPES)) {
    it(title, () => {
      expect(compressInChild(toolResult(tool, head + unit.repeat(N) + tail))).toBe("done");
    }, LIMIT_MS + 10_000);
  }

  it("go test: newline run inside an event's output", () => {
    // The short first event keeps the stream detectable within the autodetect window.
    const events = [
      { Action: "run", Package: "p", Test: "T" },
      { Action: "output", Package: "p", Test: "T", Output: `a${"\n".repeat(N)}b` },
      { Action: "fail", Package: "p", Test: "T" },
    ].map((e) => JSON.stringify(e)).join("\n");
    expect(compressInChild(toolResult("Bash", events))).toBe("done");
  }, LIMIT_MS + 10_000);

  it("autodetect: many results that start with blank lines", () => {
    const blank = { role: "tool", tool_call_id: "a", content: `${"\n".repeat(1100)}x` };
    expect(compressInChild(Array(5_000).fill(0).map(() => blank))).toBe("done");
  }, LIMIT_MS + 10_000);
});

it("go test prints the output of a test that failed several times once", () => {
  const event = (Action, extra) => JSON.stringify({ Action, Package: "p", Test: "T", ...extra });
  const run = [event("run"), event("output", { Output: "boom\n" }), event("fail")];
  const out = goTest([...run, ...run, ...run].join("\n"));
  expect(out).toContain("3 failed");
  expect(out.match(/boom/g)).toHaveLength(3); // was 9: every failure repeated all output
});

describe("RTK linear regexes keep their output", () => {
  it("OSC: terminated sequences are removed, an unterminated tail is kept", () => {
    const pad = "x".repeat(400);
    const input = `${pad}\x1b]0;a\x07b\x1b]8;;u\x1b\\c\x1b]0;open \x1b]0;d\x07e\x1b]0;tail`;
    expect(normalizeToolResult(input)).toBe(`${pad}bce\x1b]0;tail`);
    expect(normalizeToolResult(`${pad}\x1b[1mz\x1b]0;tail`)).toBe(`${pad}z\x1b]0;tail`);
  });

  it("ls, pytest and git status parse padded rows as before", () => {
    expect(ls("-rw-r--r-- 1 u s 9 \t  Jan  12 10:30 a b.js")).toBe("a b.js  9B\n\nSummary: 1 files, 0 dirs (1 .js)");
    expect(pytest("=== FAILURES ===\n\n\nE x\n\n\n")).toBe("=== FAILURES ===\n\n\nE x");
    expect(gitStatus("On branch m\n\tmodified:  \t a b.js \n\tnew file:   c")).toBe("* m\n+ Staged: 1 files\n   c\n~ Modified: 1 files\n   a b.js");
  });

  it("build output is still detected behind blank or indented lines", () => {
    expect(detectFilter("\n\n \n\t Compiling foo v1\nbar")?.filterName).toBe("build-output");
    expect(detectFilter("x\n   Finished dev\nbar")?.filterName).toBe("build-output");
    expect(detectFilter("x Compiling foo\nbar")?.filterName).not.toBe("build-output");
  });
});
