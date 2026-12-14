// Run the real Pi CLI in independent child processes, with TTY I/O over pipes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { link, mkdtemp, mkdir, readdir, readFile, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const [cliArg] = process.argv.slice(2);
if (!cliArg) throw new Error("Usage: node test.mjs <Pi 1.10.0 dist/bundle/cli.js>");
const cli = resolve(cliArg);
const intercom = fileURLToPath(new URL("./node_modules/pi-intercom/index.ts", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "pi-stage-test-"));
const agent = join(root, "agent");
const bootstrap = join(root, "terminal.mjs");
const audit = join(root, "audit.ts");
const stageExtension = fileURLToPath(new URL("./index.ts", import.meta.url));
await mkdir(agent);
await writeFile(bootstrap, `
import { pathToFileURL } from 'node:url';
Object.assign(process.stdin, { isTTY: true, isRaw: false, setRawMode(value) { this.isRaw = value; return this; } });
Object.assign(process.stdout, { isTTY: true, columns: Number(process.env.PI_STAGE_FIXTURE_COLUMNS || 105), rows: 28 });
process.argv.splice(1, 1);
await import(pathToFileURL(process.argv[1]).href);
`);

// Exercise Pi's actual provider stream and abort path against a loopback fixture.
const scripts = new Map();
const unexpectedRequests = [];
let step = 0;
const server = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    const response = req.url === "/v1/chat/completions" && scripts.get(model)?.shift();
    if (!response) throw new Error("Unscripted fixture request");
    const chunk = (delta, finish_reason) => `data: ${JSON.stringify({
      id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const tool_calls = [{ index: 0, id: `call_fixture_${++step}`, type: "function", function: { name: "stage_ready", arguments: "{}" } }];
    res.write(chunk(response.ready ? { role: "assistant", tool_calls } : { role: "assistant", content: response.text }, null));
    if (!response.pause) res.end(chunk({}, response.ready ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  } catch {
    unexpectedRequests.push("Unscripted fixture request");
    res.writeHead(400).end();
  }
});
function checkProgressRender(render, visibleWidth, stripVTControlCharacters) {
  const colors = { border: 1, dim: 2, warning: 3, accent: 4, success: 5, text: 6 };
  const fg = (color, text) => `\x1b[38;5;${colors[color]}m${text}\x1b[39m`;
  const theme = { fg };
  const phases = [
    ["starting", "Запуск", "dim"], ["waiting", "Ждёт ввода", "dim"],
    ["working", "В работе", "accent"], ["tool", "Инструмент", "accent"],
    ["ready", "Итог готов", "success"], ["stale", "Нет связи", "warning"],
  ];
  const box = (row, width, extra = 0) => {
    const lines = render([row], extra, width, theme);
    for (const [i, line] of lines.entries()) {
      assert.equal(visibleWidth(line), width);
      const [left, right] = i === 0 ? "┌┐" : i === lines.length - 1 ? "└┘" : "││";
      const plain = stripVTControlCharacters(line);
      assert.ok(plain.startsWith(left) && plain.endsWith(right));
    }
    return lines;
  };
  const name = "界👩‍💻e\u0301";
  for (const [phase, status, color] of phases) {
    const row = { name, phase };
    const normal = box(row, 32, 2);
    assert.equal(normal.length, 4);
    assert.equal(normal[1], fg("border", "│") + " " + fg(color, "●") + " " + fg("text", name) +
      " ".repeat(26 - visibleWidth(name) - visibleWidth(status)) + fg(color, status) + " " + fg("border", "│"));
    assert.ok(normal[2].includes(fg("dim", " +2")));
    const narrow = box(row, 16);
    assert.equal(narrow.length, 4);
    assert.ok(narrow[1].includes(fg(color, "●") + " " + fg("text", name)));
    assert.ok(narrow[2].includes(fg(color, status)));
    assert.match(stripVTControlCharacters(narrow[2]), / +│$/u);
  }
  const row = { name: name.repeat(8), phase: "working" };
  const normal = box(row, 32);
  const narrow = box(row, 16);
  assert.match(stripVTControlCharacters(normal[1]), /^│ ● 界👩‍💻e\u0301.*\.{3} {2,}В работе │$/u);
  assert.match(stripVTControlCharacters(narrow[1]), /^│ ● 界👩‍💻e\u0301.*\.{3} +│$/u);
  for (let width = 4; width < 16; width++) box(row, width);
  assert.equal(stripVTControlCharacters(box({ name: "А", phase: "ready" }, 5)[1]), "│● А│");
  assert.deepEqual(render([row], 0, 3, theme), []);
}

async function checkPreviewFocus(preview, showPreview, visibleWidth) {
  for (const mode of ["missing", "non-callable", "restored", "changed", "none"]) {
    const editor = {}, neighbor = {};
    let focus = mode === "none" ? null : editor;
    let widget, listener;
    const changes = [];
    const tui = {
      terminal: { rows: 28 }, requestRender() {},
      setFocus(component) { changes.push(component); focus = component; },
    };
    if (mode === "non-callable") tui.getFocusedComponent = false;
    else if (mode !== "missing") tui.getFocusedComponent = function () { assert.equal(this, tui); return focus; };
    const ctx = { ui: {
      setWidget(_key, factory) {
        widget?.dispose();
        widget = factory?.(tui, { fg: (_color, text) => text });
      },
      onTerminalInput(fn) { listener = fn; return () => { listener = undefined; }; },
    } };
    const onlyInput = mode === "missing" || mode === "non-callable";
    for (const action of ["default", "escape", "send", "abort"]) {
      const previous = focus;
      const controller = new AbortController();
      const result = preview(ctx, Array.from({ length: 60 }, (_, i) => 'LINE_' + i).join('\n'),
        "fixture", "Передать итог", undefined, controller.signal);
      assert.equal(focus, onlyInput ? previous : widget);
      const press = (key) => assert.deepEqual(listener(key), { consume: true });
      assert.match(widget.render(60).join(' '), /LINE_0 /);
      press('\x1b[6~');
      assert.doesNotMatch(widget.render(60).join(' '), /LINE_0 /);
      if (mode === "changed") focus = neighbor;
      if (action === "escape" || action === "send") press('\t');
      if (action === "abort") controller.abort();
      else press(action === "escape" ? '\x1b' : '\r');
      assert.equal(await result, action === "send");
      assert.equal(focus, mode === "changed" ? neighbor : previous);
      assert.equal(listener, undefined);
      assert.equal(widget, undefined);
    }
    assert.equal(changes.length, onlyInput ? 0 : mode === "changed" ? 4 : 8);
  }

  let widget, listener;
  const ctx = { ui: {
    setWidget(_key, factory) {
      widget?.dispose();
      widget = factory?.({ terminal: { rows: 16 }, requestRender() {} }, { fg: (_color, text) => text });
    },
    onTerminalInput(fn) { listener = fn; return () => { listener = undefined; }; },
  } };
  for (const [title, notes, labels, key, expected] of [
    ["Как открыть чат этапа в Zellij?", [], ["Авто", "Стек", "Сплит справа", "Сплит снизу", "Вкладка"], "\x1b", undefined],
    ["Перевести ввод в чат этапа?", ["Zellij может сменить фокус при создании панели."], ["Открыть и перейти", "Открыть в фоне"], "\r", "Открыть в фоне"],
  ]) {
    const help = "↑↓ Navigate · Enter Select · Esc Cancel";
    const result = showPreview(ctx, { title, notes, help, actions: labels.map((label) => ({ label, value: label })) });
    const frame = widget.render(24);
    assert.match(frame[0], /^┌─ /u);
    assert.match(frame.at(-1), /^└─+┘$/u);
    assert.ok(frame.every((line) => visibleWidth(line) === 24));
    const inner = frame.slice(1, -1).map((line) => line.slice(1, -1).trim()).join(" ");
    assert.ok(inner.includes(`› ${labels[0]}`));
    assert.ok(inner.includes(help));
    assert.doesNotMatch(inner, /PgUp\/PgDn/);
    if (notes.length) {
      assert.ok(inner.includes(notes[0]));
      listener("\t");
      assert.match(widget.render(24).join("\n"), /› Открыть в фоне/u);
    }
    listener(key);
    assert.equal(await result, expected);
    assert.equal(widget, undefined);
    assert.equal(listener, undefined);
  }
}

async function checkStagePlan(installPlan, installLauncher) {
  const request = { name: "Fixture", task: "Цель: fixture\nГраницы: нет правок\nПроверки: fixture" };
  const tools = new Map(), slash = new Map(), events = new Map(), commands = [], sent = [], notices = [];
  let valid = true, linked = true, paneExists = true;
  const pi = {
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => slash.set(name, command),
    sendUserMessage: (text) => sent.push(text),
    on: (name, handler) => events.set(name, handler),
    exec: async (name, args) => {
      commands.push([name, ...args]);
      assert.equal(args[3], "list-panes", "Only a read-only probe is allowed in this fixture");
      return { code: 0, stdout: JSON.stringify(paneExists ? [{ id: 7, is_plugin: false }] : []) };
    },
  };
  installPlan(pi, installLauncher(pi, () => valid, () => linked));
  const tool = tools.get("stage_plan");
  let displayed = [], firstFrame = [], input = ["\t", "\r"], rows = 30, widget, listener;
  let branch = [{ type: "message", id: "first", message: { role: "user" } }];
  const ctx = { mode: "tui", hasUI: true, isIdle: () => true, sessionManager: { getBranch: () => branch }, ui: {
    setWidget(_key, factory) {
      widget?.dispose();
      widget = factory?.({ terminal: { rows }, requestRender() {} }, { fg: (_color, text) => text });
      if (!widget) return;
      firstFrame = displayed = widget.render(90);
      queueMicrotask(() => {
        for (const key of input) {
          listener(key);
          if (widget) displayed = widget.render(90);
        }
      });
    },
    onTerminalInput(fn) { listener = fn; return () => { listener = undefined; }; },
    notify: (message) => notices.push(message),
    select: () => assert.fail("Placement should not be requested"),
  } };
  const start = () => slash.get("stage-start").handler("", ctx);
  const run = async (expected, context = ctx, params = request, signal = undefined) => {
    const result = await tool.execute("fixture", params, signal, undefined, context);
    assert.deepEqual(result.details, { status: expected });
    assert.deepEqual(result.structuredContent, result.details);
    if (expected === "cancelled" || expected === "declined") {
      assert.deepEqual(result.content, []);
      assert.equal(result.terminate, true);
    }
  };
  const noDialog = { setWidget: () => assert.fail("Unexpected dialog") };
  for (const mode of ["rpc", "print", "json"]) await run("unavailable", { ...ctx, mode, ui: noDialog });
  await run("unavailable", { ...ctx, hasUI: false, ui: noDialog });
  await run("cancelled", { ...ctx, ui: noDialog }, request, AbortSignal.abort());
  await run("failed", { ...ctx, ui: noDialog }, { ...request, task: "  " });
  const noSeparate = () => assert.doesNotMatch(displayed.join("\n"), /Открыть отдельный чат/);
  await start();
  assert.match(notices.pop(), /Нет черновика/);
  await run("here");
  assert.match(displayed.join("\n"), /Pi не запущен в локальной панели Zellij/);
  noSeparate();
  const previous = [process.env.ZELLIJ_SESSION_NAME, process.env.ZELLIJ_PANE_ID];
  try {
    process.env.ZELLIJ_SESSION_NAME = "pi-stage-fixture-synthetic";
    process.env.ZELLIJ_PANE_ID = "7";
    valid = false;
    await run("here");
    assert.match(displayed.join("\n"), /Нужна сохраняемая основная сессия/);
    noSeparate();
    valid = true;
    linked = false;
    await run("here");
    assert.match(displayed.join("\n"), /Связь с исходной сессией через intercom/);
    noSeparate();
    assert.equal(commands.length, 0);
    linked = true;
    paneExists = false;
    await run("here");
    assert.match(displayed.join("\n"), /Не удалось подтвердить исходную панель/);
    noSeparate();
    assert.equal(commands.length, 1);
    paneExists = true;
    input = ["\r"];
    await run("declined");
    assert.match(displayed.join("\n"), /Открыть отдельный чат/);
    assert.match(notices.pop(), /\/stage-start/);
    rows = 16;
    const long = { ...request, task: `${request.task}\n${"Подробности проверки\n".repeat(40)}\nКОНЕЦ ПЛАНА` };
    input = ["\x1b"];
    await run("cancelled", ctx, long);
    assert.equal(notices.length, 0);
    await start();
    assert.equal(notices.length, 0);
    assert.deepEqual(sent, []);
    assert.doesNotMatch(firstFrame.join("\n"), /Предыдущий план|КОНЕЦ ПЛАНА/);
    branch = [...branch, { type: "message", id: "second", message: { role: "user" } }];
    input = ["\x1b[F", "\x1b"];
    await start();
    assert.match(displayed.join("\n"), /КОНЕЦ ПЛАНА/);
    assert.match(displayed.join("\n"), /Предыдущий план/);
    assert.equal(notices.length, 0);
    const revised = { ...request, task: "Обновлённый план" };
    input = ["\x1b"];
    await run("cancelled", ctx, revised);
    input = ["\x1b[F", "\t", "\r"];
    await start();
    assert.match(displayed.join("\n"), /Обновлённый план/);
    assert.doesNotMatch(displayed.join("\n"), /Предыдущий план/);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].endsWith(revised.task));
    await start();
    assert.match(notices.pop(), /Нет черновика/);
    input = ["\x1b"];
    await run("cancelled", ctx, request);
    events.get("session_shutdown")();
    await start();
    assert.match(notices.pop(), /Нет черновика/);
  } finally {
    for (const [i, key] of ["ZELLIJ_SESSION_NAME", "ZELLIJ_PANE_ID"].entries()) {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    }
  }
}

await writeFile(audit, `import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { render } from ${JSON.stringify(fileURLToPath(new URL("./progress.ts", import.meta.url)).replaceAll("\\", "/"))};
import { preview, showPreview } from ${JSON.stringify(fileURLToPath(new URL("./preview.ts", import.meta.url)).replaceAll("\\", "/"))};
${checkProgressRender.toString()}
${checkPreviewFocus.toString()}
import { installPlan } from ${JSON.stringify(fileURLToPath(new URL("./plan.ts", import.meta.url)).replaceAll("\\", "/"))};
import { installLauncher } from ${JSON.stringify(fileURLToPath(new URL("./zellij.ts", import.meta.url)).replaceAll("\\", "/"))};
${checkStagePlan.toString()}
export default (pi) => {
  pi.registerCommand('test-stage-plan', { description: 'Check launch availability and fallback', handler: async (_args, ctx) => {
    try {
      await checkStagePlan(installPlan, installLauncher);
      ctx.ui.notify('STAGE_PLAN: OK', 'info');
    } catch (error) {
      ctx.ui.notify('STAGE_PLAN: ' + error.message, 'error');
    }
  }});
  pi.registerCommand('test-progress-render', { description: 'Check progress rendering and preview focus', handler: async (_args, ctx) => {
    try {
      checkProgressRender(render, visibleWidth, stripVTControlCharacters);
      await checkPreviewFocus(preview, showPreview, visibleWidth);
      ctx.ui.notify('PROGRESS_RENDER: OK', 'info');
    } catch (error) {
      ctx.ui.notify('PROGRESS_RENDER: ' + error.message, 'error');
    }
  }});
  pi.registerCommand('test-preview-copy', { description: 'Clipboard fixture', handler: async (_args, ctx) => {
    ctx.ui.setEditorText('EDITOR_MARKER');
    const text = ctx.sessionManager.getBranch().findLast((entry) => entry.message?.role === 'assistant').message.content[0].text;
    await preview(ctx, text, 'fixture', 'Передать итог', undefined, new AbortController().signal,
      async (copied) => pi.appendEntry('pi-stage-test/copied', copied));
  }});
  pi.registerCommand('test-widget-frame', { description: 'Force a fresh TUI frame', handler: async (args, ctx) => {
    process.stdout.columns = process.stdout.columns === 105 ? 104 : 105;
    ctx.ui.notify('WIDGET_FRAME_' + args, 'info');
  }});
  pi.on('agent_start', () => pi.appendEntry('pi-stage-test/agent-start'));
  pi.on('tool_execution_start', async ({ toolName }) => {
    if (toolName === 'stage_ready') await new Promise((resolve) => setTimeout(resolve, 1250));
  });
  pi.on('session_start', (event, ctx) => {
    if (event.reason !== 'startup') return;
    if (process.env.PI_STAGE_FIXTURE_COLUMNS) ctx.ui.setEditorText('EDITOR_MARKER');
    process.stderr.write('TEST_SESSION_STARTED ' + ctx.sessionManager.getSessionId() + '\\n');
  });
  pi.on('agent_settled', (event, ctx) => ctx.ui.notify(event.aborted ? 'TEST_SETTLED_ABORTED' : 'TEST_SETTLED', 'info'));
};\n`);

const terms = new Set();
const ids = { source: randomUUID(), stage: randomUUID(), decoy: randomUUID(), long: randomUUID(), short: randomUUID() };
const summary = ["PREVIEW_START", "", ...Array.from({ length: 90 }, (_, i) => `строка ${String(i).padStart(2, "0")}: проверка длинного текста`), "", "PREVIEW_END"].join("\n");
const files = {};
const question = "Можно завершить этап?";
const updated = summary.replace("строка 00", "НОВЫЙ ИТОГ 00");
const long = `${"oversize\n".repeat(3000)}OVERSIZE_END`;
for (const [name, text] of Object.entries({ source: "Original", stage: "# Подтверждённый итог этапа: черновик", decoy: "Decoy", short: question, long: question })) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const content = (text) => [{ type: "text", text }];
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  files[name] = join(root, `${name}.jsonl`);
  const parentSession = name === "source" || name === "decoy" ? undefined : files.source;
  const first = name === "decoy" ? "DECOY_FIRST_MESSAGE" : name === "source" ? "SOURCE_FIRST_MESSAGE" : '<file name="STAGE_FIRST_MESSAGE.md"> synthetic task';
  await writeFile(files[name], [
    { type: "session", version: 3, id: ids[name], timestamp, cwd: root, parentSession },
    { type: "message", id: "abcde001", parentId: null, timestamp, message: { role: "user", content: content(first), timestamp: 1 } },
    { type: "message", id: "abcde002", parentId: "abcde001", timestamp, message: { role: "assistant", content: content(text), timestamp: 2, stopReason: "stop", api: "openai-completions", provider: "fixture", model: `fixture-${name}`, usage } },
  ].map((record) => JSON.stringify(record)).join("\n") + "\n");
}
const records = async (name) => (await readFile(files[name], "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
const custom = async (name, type) => (await records(name)).filter((entry) => entry.customType === type);
const received = (name) => custom(name, "pi-stage/result-v1");
const frozen = (name) => custom(name, "pi-stage/confirmed-v1");
const accepted = (name) => custom(name, "pi-stage/accepted-v1");
const agentStarts = (name) => custom(name, "pi-stage-test/agent-start");
const toolResults = async (name) => (await records(name)).filter((entry) => entry.type === "message" && entry.message.role === "toolResult").map(({ message }) => message);

const names = async (name) => (await records(name)).filter((entry) => entry.type === "session_info").map((entry) => entry.name);

async function start(name, source, dropAck = false, responses = [], { stageName, cliName, width, noIntercom, file = files[name], newSessionId } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PI_|OPENAI_|ANTHROPIC_|ZELLIJ|TERM_PROGRAM|MSYSTEM|NODE_)/.test(k)));
  const model = `fixture-${name}`;
  scripts.set(model, responses.slice());
  Object.assign(env, { PI_CODING_AGENT_DIR: agent, PI_INTERCOM_SCOPE_ID: ids.source, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", TERM: "xterm-256color" });
  if (width) env.PI_STAGE_FIXTURE_COLUMNS = String(width);
  if (source) env.PI_STAGE_SOURCE_ID = source;
  if (stageName !== undefined) env.PI_STAGE_NAME = stageName;
  if (dropAck) env.PI_STAGE_TEST_DROP_FIRST_ACK = "1";
  const command = [bootstrap, cli, "--offline", "--no-extensions", "--no-mcp", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-approve", "-e", stageExtension, ...(noIntercom ? [] : ["-e", intercom]), "-e", audit, "--model", `fixture/${model}`, "--session-dir", root, ...(newSessionId ? ["--session-id", newSessionId] : ["--session", file])];
  if (cliName) command.push("--name", cliName);
  const child = spawn(process.execPath, command, { cwd: root, env });
  terms.add(child);
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (text) => { output += text; });
  child.stderr.setEncoding("utf8").on("data", (text) => { output += text; });
  child.stdin.on("error", () => {});
  const terminal = {
    child,
    mark: () => output.length,
    text: (from) => output.slice(from).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""),
    send: (bytes) => child.stdin.write(bytes),
    async expect(text, from = 0) {
      for (let i = 0; i < 240 && child.exitCode === null; i++) {
        if (terminal.text(from).includes(text)) return;
        await sleep(50);
      }
      assert.fail(`${name}: ожидаемый фрагмент не получен: ${JSON.stringify(text)}`);
    },
  };
  // Match the startup UUID outside the incremental TUI output.
  await terminal.expect(`TEST_SESSION_STARTED ${newSessionId ?? ids[name]}`);
  await terminal.expect(width ? "EDITOR_MARKER" : model);
  await sleep(2000);
  if (width) terminal.send("\x15");
  return terminal;
}
async function stop(child) {
  if (child.exitCode === null) child.stdin.write("\x04");
  for (let i = 0; i < 40 && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  terms.delete(child);
}
async function preview(t) {
  const at = t.mark();
  t.send("/stage-finish\r");
  await t.expect("┌─ Итог", at);
  return at;
}
async function send(t) {
  t.send("\t");
  await sleep(120);
  const at = t.mark();
  t.send("\r");
  return at;
}

async function prompt(t, text) {
  const at = t.mark();
  t.send(`${text}\r`);
  await t.expect("TEST_SETTLED", at);
  return at;
}

let frameId = 0;
async function widgetFrame(t) {
  const at = t.mark();
  const id = ++frameId;
  t.send(`/test-widget-frame ${id}\r`);
  const marker = `WIDGET_FRAME_${id}`;
  await t.expect(marker, at);
  return t.text(at).split(marker).at(-1);
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic-key-do-not-use",
    models: Object.keys(files).map((name) => ({ id: `fixture-${name}` })),
  } } }));
  const agentTmp = join(agent, "tmp");
  const activityRoot = join(agentTmp, "pi-stage-activity");
  const junction = (target, path) => symlink(target, path, process.platform === "win32" ? "junction" : "dir");
  const now = Date.now(), old = now - 2 * 86_400_000;
  const seed = async (dir, sourceId, { suffix = ".json", at = old, mtime = old, v = 1, extra = {} } = {}) => {
    const stageId = randomUUID();
    const name = `${stageId}${suffix}`;
    const path = join(dir, name);
    await writeFile(path, JSON.stringify({ v, sourceId, stageId, at, name: "Synthetic activity", phase: "ready", ...extra }));
    await utimes(path, mtime / 1_000, mtime / 1_000);
    return name;
  };
  const externalRoot = join(root, "unrelated", "pi-stage-activity");
  const externalSource = join(externalRoot, ids.source);
  await mkdir(externalSource, { recursive: true });
  const externalHeartbeat = await seed(externalSource, ids.source);
  // The target looks exactly like an activity tree. Neither cleanup nor the writer may enter it.
  for (const [path, target] of [[agentTmp, join(root, "unrelated")], [activityRoot, externalRoot]]) {
    await junction(target, path);
    const blocked = await start("short", ids.source, false, [], { newSessionId: randomUUID() });
    assert.deepEqual(await readdir(externalSource), [externalHeartbeat]);
    await stop(blocked.child);
    assert.deepEqual(await readdir(externalSource), [externalHeartbeat]);
    await unlink(path);
    if (path === agentTmp) await mkdir(agentTmp);
  }
  const oldSourceId = randomUUID(), keptSourceId = randomUUID(), linkedSourceId = randomUUID();
  const oldDir = join(activityRoot, oldSourceId), keptDir = join(activityRoot, keptSourceId);
  const emptyDir = join(activityRoot, randomUUID());
  const foreignDir = join(activityRoot, "other-app", oldSourceId);
  const legacyDir = join(agent, "pi-stage-activity-v1", oldSourceId);
  const externalDir = join(root, "unrelated", "source");
  for (const dir of [oldDir, keptDir, emptyDir, foreignDir, legacyDir, externalDir]) await mkdir(dir, { recursive: true });
  await junction(externalDir, join(activityRoot, linkedSourceId));
  const foreign = await seed(foreignDir, oldSourceId), legacy = await seed(legacyDir, oldSourceId);
  await seed(oldDir, oldSourceId);
  await seed(oldDir, oldSourceId, { suffix: ".json.123.tmp" });
  await seed(oldDir, oldSourceId, { suffix: `.json.123.${randomUUID()}.tmp` });
  const kept = await Promise.all([
    seed(keptDir, keptSourceId, { at: now, mtime: now }),
    seed(keptDir, keptSourceId, { mtime: now }),
    seed(keptDir, keptSourceId, { at: now }),
    seed(keptDir, keptSourceId, { suffix: ".json.123.tmp", mtime: now }),
    seed(keptDir, keptSourceId, { suffix: `.json.123.${randomUUID()}.tmp`, at: now }),
    seed(keptDir, keptSourceId, { v: 2 }),
    seed(keptDir, keptSourceId, { extra: { unknown: true } }),
    seed(keptDir, oldSourceId),
    seed(keptDir, keptSourceId, { suffix: ".json.123.other.tmp" }),
    seed(keptDir, keptSourceId, { suffix: ".txt" }),
  ]);
  const external = await seed(externalDir, linkedSourceId);
  const hardLink = await seed(externalDir, keptSourceId);
  await link(join(externalDir, hardLink), join(keptDir, hardLink));
  kept.push(hardLink);
  const fileLink = await seed(externalDir, keptSourceId);
  try {
    await symlink(join(externalDir, fileLink), join(keptDir, fileLink), "file");
    kept.push(fileLink);
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error.code)) throw error;
    console.log("SKIP: символьная ссылка на файл требует разрешения Windows; junction и жёсткая ссылка проверяются");
  }
  const freshId = randomUUID();
  const fresh = await start("short", ids.source, false, [{ text: "FIRST_REPLY_AFTER_RELOAD" }], { newSessionId: freshId });
  assert.ok(!(await readdir(activityRoot)).includes(oldSourceId), "Startup must remove expired files and their empty folder");
  assert.deepEqual((await readdir(keptDir)).sort(), kept.sort());
  assert.deepEqual((await readdir(externalDir)).sort(), [external, hardLink, fileLink].sort());
  assert.ok((await readdir(activityRoot)).includes(linkedSourceId));
  assert.deepEqual(await readdir(emptyDir), []);
  assert.deepEqual(await readdir(foreignDir), [foreign]);
  assert.deepEqual(await readdir(legacyDir), [legacy]);
  console.log("PASS: запуск убирает только распознанные остатки активности старше суток");
  const findFresh = async () => (await readdir(root)).find((name) => name.endsWith(`${freshId}.jsonl`));
  assert.equal(await findFresh(), undefined, "The new stage must not have a history file yet");
  const reloadAt = fresh.mark();
  fresh.send("/reload\r");
  await fresh.expect("Reloaded keybindings", reloadAt);
  assert.equal(await findFresh(), undefined, "Reload must not create the history by itself");
  await prompt(fresh, "First message after reloading the fresh stage");
  const freshFileName = await findFresh();
  assert.ok(freshFileName, "The first turn must create the history file");
  const freshFile = join(root, freshFileName);
  const bindings = (await readFile(freshFile, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line))
    .filter((entry) => entry.customType === "pi-stage/source-binding-v1");
  assert.deepEqual(bindings.map(({ data }) => [data.stageId, data.sourceId]), [[freshId, ids.source]],
    "Reload before the first turn must preserve the deferred source binding");
  await stop(fresh.child);
  await rm(freshFile);
  console.log("PASS: /reload до первого сообщения не теряет отложенную привязку нового этапа");

  const decoy = await start("decoy"); // Same cwd, agent directory, pool and broker; a different session ID.
  let stage = await start("stage", ids.source, false, [
    { ready: true }, { text: "Обычный ответ без приёмки" },
    { text: question }, { text: "# Подтверждённый итог этапа: без сигнала" },
    { text: question }, { ready: true }, { text: "ABORTED_DRAFT", pause: true },
    { text: "ORDINARY_AFTER_ABORT" }, { text: question }, { ready: true }, { text: summary },
    { text: "NEWER_REPLY" }, { text: question }, { ready: true }, { text: updated },
  ], { stageName: "  Проверка доставки  " });
  let source = await start("source", undefined, false, [], { stageName: "Не имя получателя" });
  assert.deepEqual(await names("stage"), ["Проверка доставки"]);
  assert.deepEqual(await names("source"), []);
  await source.expect("┌─ Этапы");
  await source.expect("● Проверка доставки");
  await source.expect("Ждёт ввода │");
  const renderAt = source.mark();
  source.send("/test-progress-render\r");
  await source.expect("PROGRESS_RENDER:", renderAt);
  const renderResult = source.text(renderAt).split(/\x1b\]8;;\x07|\r?\n/)
    .find((line) => line.includes("PROGRESS_RENDER:"))?.trim();
  assert.equal(renderResult, "PROGRESS_RENDER: OK");
  const planAt = source.mark();
  source.send("/test-stage-plan\r");
  await source.expect("STAGE_PLAN:", planAt);
  assert.match(source.text(planAt), /STAGE_PLAN: OK/);
  console.log("PASS: stage_plan — безопасный выбор без Zellij, истории, intercom или TUI; исходы структурированы");
  console.log("PASS: цветовые фрагменты всех фаз, Unicode, перенос и отступы виджета");
  assert.ok(!source.text(0).includes("STAGE_FIRST_MESSAGE"));
  assert.ok(!decoy.text(0).includes("┌─ Этапы"));
  const sourceActivity = join(activityRoot, ids.source);
  const stageFile = join(sourceActivity, `${ids.stage}.json`);
  const published = JSON.parse(await readFile(stageFile, "utf8"));
  assert.deepEqual(Object.keys(published).sort(), ["at", "name", "phase", "sourceId", "stageId", "v"]);
  assert.equal(published.name, "Проверка доставки");
  assert.equal(published.stageId, ids.stage);
  assert.equal(published.sourceId, ids.source);

  const malformedId = randomUUID(), mismatchId = randomUUID(), expiredId = randomUUID(), wrongStageId = randomUUID();
  await Promise.all([
    writeFile(join(sourceActivity, `${malformedId}.json`), "INVALID_ACTIVITY_MARKER"),
    writeFile(join(sourceActivity, `${mismatchId}.json`), JSON.stringify({ ...published, stageId: mismatchId, sourceId: ids.decoy, name: "WRONG_SOURCE_MARKER" })),
    writeFile(join(sourceActivity, `${expiredId}.json`), JSON.stringify({ ...published, stageId: expiredId, name: "EXPIRED_ACTIVITY_MARKER", at: Date.now() - 31_000 })),
    writeFile(join(sourceActivity, `${wrongStageId}.json`), JSON.stringify({ ...published, name: "WRONG_STAGE_MARKER" })),
  ]);
  let widgetAt = source.mark();
  const staleId = randomUUID(), staleFile = join(sourceActivity, `${staleId}.json`);
  await writeFile(staleFile, JSON.stringify({ ...published, stageId: staleId, name: "Истёкший тест", phase: "working", at: Date.now() - 9_000 }));
  await source.expect("Истёкший тест", widgetAt);
  await source.expect("Нет связи", widgetAt);
  assert.doesNotMatch(source.text(widgetAt), /INVALID_ACTIVITY_MARKER|WRONG_SOURCE_MARKER|EXPIRED_ACTIVITY_MARKER|WRONG_STAGE_MARKER|В работе/);
  await rm(staleFile);
  console.log("PASS: отдельный TUI, короткое имя, минимальный JSON; фильтр по обоим UUID, устаревшие и повреждённые записи");

  async function blocked() {
    const before = await records("stage");
    const priorAcceptance = await accepted("stage");
    const at = stage.mark();
    stage.send("/stage-finish\r");
    await stage.expect("Сначала дождитесь вопроса", at);
    assert.ok(!stage.text(at).includes("┌─ Итог"));
    assert.deepEqual(await records("stage"), before);
    assert.deepEqual(await accepted("stage"), priorAcceptance);
    assert.deepEqual(await frozen("stage"), []);
    assert.deepEqual(await received("source"), []);
    assert.deepEqual(await received("decoy"), []);
  }
  await blocked();
  await prompt(stage, "Да");
  const rejected = (await toolResults("stage")).at(-1);
  const latest = (await records("stage")).findLast((e) => e.message?.role === "assistant")?.message;
  assert.equal(rejected?.isError, true, `stage_ready must reject approval without the question (response: ${latest?.stopReason}, ${latest?.errorMessage ?? ""})`);
  await blocked();
  await prompt(stage, "Покажи проверки");
  await prompt(stage, "Заверши этап"); // An ordinary assistant answer, despite explicit approval and an apparent heading.
  await blocked();
  console.log("PASS: черновик, «Да» без вопроса и обычный ответ без stage_ready не открывают предпросмотр и ничего не записывают командой");

  await prompt(stage, "Повтори запрос приёмки");
  let at = stage.mark();
  widgetAt = source.mark();
  stage.send("Да\r"); // Directly answers the exact question, so the ready call succeeds.
  await source.expect("Инструмент", widgetAt);
  await stage.expect("ABORTED_DRAFT", at);
  await source.expect("В работе", widgetAt);
  widgetAt = source.mark();
  stage.send("\x1b");
  await stage.expect("TEST_SETTLED_ABORTED", at);
  await source.expect("Ждёт ввода", widgetAt);
  assert.equal((await toolResults("stage")).at(-1)?.isError, false);
  await blocked();
  await prompt(stage, "Покажи черновик");
  await blocked();
  console.log("PASS: реальный Esc после stage_ready не утверждает ни прерванный ответ, ни следующий обычный ответ");

  await prompt(stage, "Покажи результат и проверки");
  widgetAt = source.mark();
  at = await prompt(stage, "Да");
  await source.expect("Итог готов", widgetAt);
  const [binding] = await accepted("stage");
  assert.ok(binding);
  assert.equal((await records("stage")).find((e) => e.id === binding.data.replyId).message.content[0].text, summary);
  await stage.expect("┌─ Итог", at);
  await stage.expect("│ PREVIEW_START", at);
  await stage.expect(`Получатель: ${ids.source}`, at);
  await stage.expect("└─", at);
  await stage.expect("› Вернуться к этапу", at);
  assert.ok(!stage.text(at).includes("Предпросмотр итога"));
  assert.ok(!stage.text(at).includes("│ PREVIEW_END"));
  at = stage.mark(); stage.send("\x1b[6~"); await stage.expect("PgUp/PgDn: 9–16", at);
  at = stage.mark(); stage.send("\x1b[F"); await stage.expect("│ PREVIEW_END", at);
  stage.send("\x1b");
  await sleep(600);
  assert.deepEqual(await frozen("stage"), []);
  assert.deepEqual(await received("source"), []);
  assert.deepEqual(await received("decoy"), []);
  await preview(stage);
  stage.send("\r");
  await sleep(350);
  assert.deepEqual(await frozen("stage"), []);
  at = stage.mark();
  stage.send("/test-preview-copy\r");
  await stage.expect("┌─ Итог", at);
  const inlineFrame = stage.text(at);
  assert.ok(inlineFrame.indexOf("└─") >= 0 && inlineFrame.indexOf("EDITOR_MARKER") > inlineFrame.indexOf("└─"));
  stage.send("\t"); await sleep(80); stage.send("\t"); await sleep(80);
  at = stage.mark(); stage.send("\r"); await stage.expect("Итог скопирован", at);
  assert.equal((await custom("stage", "pi-stage-test/copied"))[0]?.data, summary);
  at = stage.mark(); stage.send("\x1b[F"); await stage.expect("│ PREVIEW_END", at);
  stage.send("\x1b"); await sleep(250); stage.send("\x15");
  assert.deepEqual(await frozen("stage"), []);
  assert.deepEqual(await received("source"), []);
  console.log("PASS: встроенная острая рамка над действующим редактором, начало и конец, возврат, Esc и копирование полного текста (подставной буфер) ничего не доставляют");

  await stop(source.child);
  await sleep(800);
  await preview(stage);
  await stage.expect("Исходная сессия недоступна.", await send(stage));
  assert.deepEqual(await frozen("stage"), []);
  console.log("PASS: недоступный получатель; без попытки публикации нет исходящего снимка, этап открыт");

  await prompt(stage, "Покажи новый ответ");
  assert.equal((await records("stage")).findLast((e) => e.message?.role === "assistant")?.message.content[0].text, "NEWER_REPLY");
  await blocked();
  await prompt(stage, "Покажи новые проверки и запроси приёмку");
  at = await prompt(stage, "/stage-finish");
  await stage.expect("│ НОВЫЙ ИТОГ 00", at);
  const renewed = await accepted("stage");
  assert.equal(renewed.length, 2);
  assert.deepEqual(renewed[0], binding);
  stage.send("\x1b");
  await sleep(350);
  await stop(stage.child);
  const savedStage = await readFile(files.stage, "utf8");
  const sourceBinding = (await custom("stage", "pi-stage/source-binding-v1"))[0];
  assert.deepEqual([sourceBinding.data.stageId, sourceBinding.data.sourceId], [ids.stage, ids.source]);
  const resumeStage = async (term) => {
    let from = term.mark(); term.send("/resume\r");
    await term.expect("Проверка доставки", from);
    term.send("Проверка доставки");
    await sleep(250);
    from = term.mark(); term.send("\r");
    await term.expect("Resumed session", from);
    from = term.mark(); term.send("/stage-id\r");
    await term.expect(ids.stage, from);
  };
  stage = await start("short");
  await resumeStage(stage);
  const resumedStage = await readFile(files.stage, "utf8");
  assert.ok(resumedStage.startsWith(savedStage), "Resume preserves the prior history");
  assert.deepEqual(await custom("stage", "pi-stage/source-binding-v1"), [sourceBinding]);
  assert.deepEqual(await frozen("stage"), []);
  assert.deepEqual(await received("source"), []);
  at = await preview(stage);
  await stage.expect(`Получатель: ${ids.source}`, at);
  stage.send("\x1b");
  await sleep(300);
  assert.ok(await readFile(files.stage, "utf8") === resumedStage, "Esc must not write the stage history");
  await preview(stage);
  await stage.expect("Исходная сессия недоступна.", await send(stage));
  assert.deepEqual(await frozen("stage"), []);
  assert.deepEqual(await received("source"), []);
  assert.deepEqual(await names("stage"), ["Проверка доставки"]);
  source = await start("source", undefined, true);
  at = await preview(stage);
  await stage.expect("│ НОВЫЙ ИТОГ 00", at);
  at = stage.mark(); stage.send("\x1b[F"); await stage.expect("│ PREVIEW_END", at);
  assert.deepEqual(await accepted("stage"), renewed);
  await stage.expect("Нет подтверждения записи.", await send(stage));
  const first = await received("source");
  assert.equal(first.length, 1);
  assert.equal(first[0].content, updated);
  const outbox = await frozen("stage");
  assert.equal(outbox[0]?.data.text, updated);
  assert.equal(JSON.parse(await readFile(stageFile, "utf8")).phase, "ready");
  assert.doesNotMatch(await widgetFrame(source), /┌─ Этапы|Проверка доставки|Нет связи/);

  await stop(stage.child);
  await stop(source.child);
  source = await start("source", undefined, false, [{ text: "Ручной текст получен" }]);
  assert.doesNotMatch(source.text(0), /┌─ Этапы|Проверка доставки|Нет связи/);
  const retryHistory = await readFile(files.stage, "utf8");
  const sourceBeforeRetry = await readFile(files.source, "utf8");
  const copied = join(root, "copied-stage.jsonl");
  const retryLines = retryHistory.trimEnd().split(/\r?\n/);
  const missing = retryLines.flatMap((line) => {
    const entry = JSON.parse(line);
    if (entry.id === sourceBinding.id) return [];
    return [entry.parentId === sourceBinding.id ? JSON.stringify({ ...entry, parentId: sourceBinding.parentId }) : line];
  }).join("\n") + "\n";
  const checkNoRoute = async (term) => {
    const from = term.mark(); term.send("/stage-finish\r");
    await term.expect("откройте интерактивную сессию этапа", from);
    assert.doesNotMatch(term.text(from), /┌─ Итог/);
    await stop(term.child);
    assert.equal(await readFile(files.source, "utf8"), sourceBeforeRetry);
  };
  await writeFile(copied, retryHistory);
  await checkNoRoute(await start("stage", undefined, false, [], { file: copied })); // Same UUID, different physical file.
  assert.ok(await readFile(copied, "utf8") === retryHistory, "Copied history must not be rewritten");
  for (const [history, explicit] of [
    [missing, undefined], // Previous acceptance and frozen payload are not a binding.
    [retryHistory, ids.decoy], // Even explicit startup must not overwrite an existing address.
    [retryHistory.replace(JSON.stringify(sourceBinding), JSON.stringify({ ...sourceBinding, data: { ...sourceBinding.data, stageId: ids.decoy } })), undefined],
    [retryHistory + JSON.stringify({ ...sourceBinding, id: "f1a2b3c4", parentId: JSON.parse(retryLines.at(-1)).id,
      data: { ...sourceBinding.data, sourceId: ids.decoy } }) + "\n", ids.source],
  ]) {
    await writeFile(files.stage, history); // In-place: preserve the physical identity for conflict tests.
    await checkNoRoute(await start("stage", explicit));
    assert.ok(await readFile(files.stage, "utf8") === history, "Refused link must not rewrite history");
  }
  await writeFile(files.stage, retryHistory);
  await writeFile(copied, missing);
  const holder = await start("stage", undefined, false, [], { file: copied });
  const refused = await start("stage");
  await refused.expect(`Intercom is offline: session id ${ids.stage} is held`);
  await preview(refused);
  await refused.expect("Исходная сессия недоступна.", await send(refused));
  assert.equal(await readFile(files.source, "utf8"), sourceBeforeRetry);
  assert.deepEqual(await frozen("stage"), outbox);
  assert.equal((await custom("stage", "intercom_session_held")).length, 1);
  console.log("PASS: no route from a legacy, copied, foreign or conflicting binding; broker refusal leaves the source untouched");
  await stop(refused.child);
  await stop(holder.child);
  await rm(copied);
  stage = await start("short");
  await resumeStage(stage);
  at = await preview(stage);
  await stage.expect("Повторить отправку", at);
  await stage.expect("Исходная сессия подтвердила запись итога.", await send(stage));
  assert.deepEqual(await received("source"), first);
  assert.deepEqual(await received("decoy"), []);
  assert.deepEqual(await frozen("stage"), outbox);
  assert.deepEqual(await agentStarts("source"), []);
  // Recreate a stale heartbeat after the sender stops, alongside an undelivered stage.
  await stop(stage.child);
  await writeFile(stageFile, JSON.stringify({ ...published, name: "Остаток доставки", at: Date.now() - 9_000 }));
  widgetAt = source.mark();
  await writeFile(staleFile, JSON.stringify({ ...published, stageId: staleId, name: "Истёкший тест", at: Date.now() - 9_000 }));
  await source.expect("Истёкший тест", widgetAt);
  const staleFrame = await widgetFrame(source);
  assert.match(staleFrame, /Истёкший тест[^│]*Нет связи │/);
  assert.doesNotMatch(staleFrame, /Остаток доставки/);
  await rm(staleFile);
  stage = await start("stage", ids.source);
  console.log("PASS: /resume без переменной после выхода Pi: точный UUID, Esc, недоступный источник, явная доставка и повтор без дубля после потери ACK и повторного /resume");
  console.log("PASS: записанный этап скрыт до ACK, после перезапуска и при перезаписи heartbeat; другой этап теряет связь");

  widgetAt = source.mark();
  const over = await start("long", ids.source, false, [{ ready: true }, { text: long }], { stageName: "Не выбранное имя", cliName: "Имя из CLI" });
  assert.deepEqual(await names("long"), ["Имя из CLI"]);
  await source.expect("Имя из CLI", widgetAt);
  await source.expect("Запуск", widgetAt);
  assert.doesNotMatch(decoy.text(0), /┌─ Этапы|Имя из CLI|Проверка доставки/);
  at = await prompt(over, "Заверши этап");
  assert.equal((await accepted("long")).length, 1, "Oversized answer must be pinned");
  await over.expect("Лимит 16 КиБ", at);
  at = over.mark(); over.send("\x1b[F"); await over.expect("│ OVERSIZE_END", at);
  assert.ok(!over.text(at).includes("Передать итог"));
  over.send("\r"); // Return is the only default; oversize has no send action.
  await sleep(400);
  assert.deepEqual(await frozen("long"), []);
  assert.deepEqual(await received("source"), first);
  console.log("PASS: слишком большой итог виден до конца, не обрезается и не отправляется");

  const short = await start("short", ids.source, false, [
    { ready: true }, { text: "Прямой ACK" }, { text: "Обычный ответ после передачи" },
    { text: question }, { ready: true }, { text: "НОВЫЙ ТЕКСТ ПОСЛЕ ПЕРЕДАЧИ" },
  ]);
  assert.deepEqual(await names("short"), ["Этап"]);
  at = await prompt(short, "Да");
  await short.expect("│ Прямой ACK", at);
  await prompt(source, "\x1b[200~Прямой ACK\x1b[201~");
  assert.deepEqual(await received("source"), first);
  const pasted = (await records("source")).findLast((e) => e.message?.role === "user").message.content;
  assert.equal(pasted[0]?.text, "Прямой ACK");
  assert.match(await widgetFrame(source), /│ ● Этап +[^│]+ │/);
  console.log("PASS: тот же текст, вставленный вручную, не скрывает этап");
  await short.expect("Исходная сессия подтвердила запись итога.", await send(short));
  const delivered = await received("source");
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[0], first[0]);
  assert.equal(delivered[1].content, "Прямой ACK");
  assert.equal(delivered[1].details.stageId, ids.short);
  at = short.mark(); short.send("/stage-id\r"); await short.expect(ids.short, at);
  assert.deepEqual(await received("decoy"), []);
  console.log("PASS: обычная передача получила ACK с первой попытки, оба терминала остаются открыты");

  await prompt(short, "Обсудим продолжение");
  const beforeBlockedRetry = await records("short");
  at = short.mark(); short.send("/stage-finish\r");
  await short.expect("Сначала дождитесь вопроса", at);
  assert.doesNotMatch(short.text(at), /┌─ Итог/);
  assert.deepEqual(await records("short"), beforeBlockedRetry);
  await prompt(short, "Новые проверки после передачи");
  at = await prompt(short, "/stage-finish");
  await short.expect("│ НОВЫЙ ТЕКСТ ПОСЛЕ ПЕРЕДАЧИ", at);
  await short.expect("Уже закреплён другой исходящий текст", at);
  assert.doesNotMatch(short.text(at), /Повторить отправку|Передать итог/);
  short.send("\x1b");
  await sleep(350);
  assert.deepEqual(await received("source"), delivered);
  assert.equal((await frozen("short"))[0].data.text, "Прямой ACK");
  console.log("PASS: после отправки новая приёмка показывает новый текст, не предлагает отправить старый и не заменяет запись получателя");

  for (const [name, expected] of Object.entries({ source: 1, decoy: 0, stage: 11, short: 4, long: 1 })) {
    assert.equal((await agentStarts(name)).length, expected, `Unexpected agent_start in ${name}`);
  }
  await stop(short.child);

  at = source.mark(); source.send("/resume\r");
  await source.expect("Проверка доставки", at);
  await source.expect("Имя из CLI", at);
  await source.expect("Этап", at);
  await source.expect("DECOY_FIRST_MESSAGE", at);
  assert.ok(!source.text(at).includes("STAGE_FIRST_MESSAGE"));
  source.send("\x1b");
  console.log("PASS: явное имя, --name и «Этап» записаны в JSONL и видны вместо первого сообщения в /resume после перезапуска");

  at = stage.mark(); stage.send("/name Моё имя этапа\r");
  await stage.expect("Session name set: Моё имя этапа", at);
  assert.doesNotMatch(await widgetFrame(source), /Моё имя этапа/);
  await stop(stage.child);
  stage = await start("stage", ids.source, false, [], { stageName: "Не заменяет имя" });
  assert.deepEqual(await names("stage"), ["Проверка доставки", "Моё имя этапа"]);
  at = source.mark(); source.send("/resume\r");
  await source.expect("Моё имя этапа", at);
  source.send("\x1b");

  await stop(decoy.child);
  at = stage.mark(); stage.send("/resume\r");
  await stage.expect("DECOY_FIRST_MESSAGE", at);
  stage.send("DECOY_FIRST_MESSAGE");
  await sleep(250);
  at = stage.mark(); stage.send("\r");
  await stage.expect("Resumed session", at);
  at = stage.mark(); stage.send("/stage-id\r");
  await stage.expect(ids.decoy, at);
  assert.deepEqual(await names("decoy"), []);
  assert.deepEqual(await names("source"), []);
  console.log("PASS: /name сохраняется при повторном запуске и виден в /resume; родитель-получатель и посторонняя сессия не переименованы");

  // Switching away must detach both the progress widget and the handoff commands.
  await assert.rejects(readFile(stageFile), { code: "ENOENT" });
  await assert.rejects(readFile(join(sourceActivity, `${ids.decoy}.json`)), { code: "ENOENT" });
  at = stage.mark(); stage.send("/stage-finish\r");
  await stage.expect("откройте интерактивную сессию этапа", at);
  assert.deepEqual(await accepted("decoy"), []);
  assert.deepEqual(await frozen("decoy"), []);
  assert.deepEqual(await received("source"), delivered);
  at = stage.mark(); stage.send("/resume\r");
  await stage.expect("Моё имя этапа", at);
  stage.send("Моё имя этапа");
  await sleep(250);
  at = stage.mark(); stage.send("\r");
  await stage.expect("Resumed session", at);
  at = await preview(stage);
  await stage.expect("│ PREVIEW_START", at);
  stage.send("\x1b");
  console.log("PASS: /resume не переносит передачу в другой чат; исходный этап сохраняет согласованный итог");
  await stop(stage.child);
  await stop(over.child);
  await assert.rejects(readFile(join(sourceActivity, `${ids.long}.json`)), { code: "ENOENT" });
  const reopened = await start("long", ids.source, false, [{ text: "CRASH_FIXTURE", pause: true }]);

  await stop(source.child);
  source = await start("source", undefined, false, [], { width: 16 });
  // Check a single initial frame, with the editor prefilled without prompting.
  const narrow = source.text(0).split(/\x1b\]8;;\x07|\r?\n/);
  const top = narrow.findIndex((line) => line.includes("┌─ Этапы"));
  assert.ok(top >= 0);
  const bottom = narrow.findIndex((line, i) => i > top && /└─+┘/.test(line));
  assert.ok(bottom > top, "The widget has a bottom border");
  assert.ok(narrow.slice(bottom + 1, bottom + 5).some((line) => line.includes("EDITOR_MARKER")),
    "Editor marker immediately below the widget");
  const box = narrow.slice(top, bottom + 1).map((line) => line.match(/[┌│└].*[┐│┘]/u)?.[0]);
  assert.ok(box.every((line) => line && Array.from(line).length === 16), "Widget lines fit the test terminal");
  assert.ok(box.some((line) => line?.includes("● Имя из CLI │")));
  assert.ok(box.some((line) => line?.includes("Итог готов") && !line.includes("●")));
  console.log("PASS: отступ справа на нормальной ширине; имя и статус на разных строках в ровной рамке на 16 колонках");

  widgetAt = source.mark();
  reopened.send("Проверка аварийного выхода\r");
  await reopened.expect("CRASH_FIXTURE");
  await source.expect("В работе", widgetAt);
  widgetAt = source.mark();
  const stopped = once(reopened.child, "exit");
  reopened.child.kill("SIGKILL"); // No graceful session_shutdown or activity deletion.
  await stopped;
  terms.delete(reopened.child);
  await source.expect("Нет связи", widgetAt);
  assert.doesNotMatch(source.text(widgetAt), /В работе|CRASH_FIXTURE/);
  console.log("PASS: аварийно закрытый этап потерял активный статус по тайм-ауту");

  await stop(source.child);
  source = await start("source", undefined, false, [], { width: 28 });
  await source.expect("Нет связи");
  widgetAt = source.mark(); source.send("/resume\r");
  await source.expect("DECOY_FIRST_MESSAGE", widgetAt);
  source.send("DECOY_FIRST_MESSAGE");
  await sleep(250);
  widgetAt = source.mark(); source.send("\r");
  await source.expect("Resumed session", widgetAt);
  const switched = source.mark(); source.send("/stage-id\r");
  await source.expect(ids.decoy.slice(0, 8), switched);
  await sleep(1250);
  const afterResume = source.text(widgetAt).split("Resumed session").at(-1);
  assert.ok(!/┌─ Этапы|Нет связи|Итог готов/.test(afterResume), "Switched source does not repaint its old widget");
  assert.equal((await agentStarts("source")).length, 1);
  assert.deepEqual(await agentStarts("decoy"), []);
  assert.equal((await agentStarts("long")).length, 2);
  console.log("PASS: смена сессий сняла виджет и публикацию; обновления не вызвали agent_start у получателя или соседа");

  await stop(source.child);
  source = await start("source", undefined, false, [], { noIntercom: true });
  widgetAt = source.mark();
  await start("long", ids.source, false, [], { noIntercom: true });
  await source.expect("Имя из CLI", widgetAt);
  assert.equal((await agentStarts("source")).length, 1);
  assert.equal((await agentStarts("stage")).length, 11);
  console.log("PASS: прогресс между отдельно открытыми Pi работает без загрузки Intercom");

  assert.ok([...scripts.values()].every((responses) => !responses.length));
  assert.deepEqual(unexpectedRequests, []);
  console.log("PASS: agent_start только для намеренно введённых сообщений; передача не запускает модель и записана только у адресата");
} finally {
  await Promise.all([...terms].map(stop));
  server.close();
  server.closeAllConnections();
  await sleep(5500); // Let the isolated broker exit on idle before removing its state.
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
