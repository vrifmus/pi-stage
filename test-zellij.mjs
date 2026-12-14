// Native Windows/Zellij integration with real ConPTY panes and a synthetic provider.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const [cliArg, ptyArg, placementArg] = process.argv.slice(2);
const ptyPackages = ptyArg && ptyArg !== "-" ? resolve(ptyArg) : undefined;
const placement = placementArg ?? (ptyPackages ? "tab" : "split");
const placementIndex = { auto: 0, stack: 1, right: 2, split: 3, tab: 4 }[placement];
if (!cliArg || process.platform !== "win32" || !Number.isInteger(placementIndex) || (!ptyPackages && placement === "tab")) {
  throw new Error("Usage on Windows: node test-zellij.mjs <Pi cli.js> [pywinpty directory or - [auto|stack|right|split|tab]]");
}
const cli = resolve(cliArg);
const root = await mkdtemp(join(tmpdir(), "pi-stage-native-"));
const session = `pi-stage-native-${randomUUID()}`;
const agent = join(root, "agent"), config = join(root, "config.kdl"), audit = join(root, "audit.ts");
const source = join(root, "source.jsonl"), decoy = join(root, "decoy.jsonl"), render = join(root, "render.vt");
const inputFile = join(root, "client-input");
let clientInputIndex = 0;
async function clientInput(value) {
  const file = inputFile + clientInputIndex++;
  await writeFile(`${file}.tmp`, value, { encoding: "ascii" });
  await rename(`${file}.tmp`, file);
}
const stagePackage = fileURLToPath(new URL(".", import.meta.url));
const sourceId = randomUUID(), decoyId = randomUUID();
const title = `${placement === "stack" || placement === "tab" ? "-" : ""}Этап & $(fixture) "тест"`;
const task = '@literal.md\n--resume\nЦель: только синтетическое задание & $(fixture) "тест".\nГраницы: без рабочих чатов.\nПроверки: покажи результат и спроси о приёмке. После неё вызови stage_ready и выдай отдельный итог. Передачу пользователь выбирает отдельно.';
const resultText = "Полный синтетический итог из настоящей панели.";
const question = "Можно завершить этап?";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PI_|OPENAI_|ANTHROPIC_|ZELLIJ|TERM_PROGRAM|MSYSTEM|NODE_)/.test(k)));
Object.assign(env, { ZELLIJ_CONFIG_DIR: root, ZELLIJ_CONFIG_FILE: config, PI_CODING_AGENT_DIR: agent,
  PI_INTERCOM_SCOPE_ID: session, PI_STAGE_TEST_DROP_FIRST_ACK: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
const command = promisify(execFile);
const z = async (...args) => (await command("zellij", ["--config", config, ...args], { cwd: root, env, timeout: 5000 })).stdout.trim();
const action = (...args) => z("--session", session, "action", ...args);
async function until(description, check) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await sleep(120);
  }
  assert.fail(description);
}
const screen = (pane) => action("dump-screen", "--pane-id", pane);
const visible = (pane, text) => until(`На экране нет ${text}`, async () => (await screen(pane)).includes(text));
const keys = (pane, ...code) => action("write", "--pane-id", pane, ...code.map(String));
const text = (pane, value) => action("write-chars", "--pane-id", pane, "--", value);
async function enter(pane, value) { await text(pane, value); await keys(pane, 13); }
const panes = async () => (await action("list-panes", "--json", "--all"));
const paneIdentities = async () => JSON.parse(await panes()).map(({ tab_id, id, is_plugin }) => `${tab_id}:${id}:${is_plugin}`).sort();
const records = async (path) => (await readFile(path, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
const results = async () => (await records(source)).filter((entry) => entry.customType === "pi-stage/result-v1");
const fixtureRequests = [];
let step = 0;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages, tools } = JSON.parse(body);
  fixtureRequests.push({ messages, tools });
  const content = messages.filter((m) => m.role === "user").at(-1)?.content;
  const input = typeof content === "string" ? content : content?.map((part) => part.text ?? "").join("\n") ?? "";
  const hasToolResult = messages.at(-1)?.role === "tool";
  let tool;
  if (!hasToolResult && input?.includes('LAUNCH_FIXTURE')) {
    tool = ['stage_open', { name: input.includes('INVALID_TITLE') ? `${title}\x1b[31m` : title, task }];
  }
  if (!hasToolResult && input?.includes('PLAN_FIXTURE')) tool = ['stage_plan', { name: title, task }];
  const approved = /^(?:Заверши этап|\/stage-finish)$/.test(input.trim());
  if (!tool && !hasToolResult && approved) tool = ['stage_ready', {}];
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `test_${++step}`, type: "function", function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] }
    : { role: "assistant", content: approved ? resultText : /ASK_APPROVAL|MANUAL_LINK_FIXTURE/.test(input) ? `FIXTURE_READY\n${question}` : "FIXTURE_READY" };
  const sse = (delta, finish_reason) => `data: ${JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1,
    model: "local-fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" }).end(sse(delta, null) + sse({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n");
});

let native;
try {
  await mkdir(agent);
  await writeFile(config, "session_serialization false\nweb_server false\nshow_startup_tips false\nshow_release_notes false\nstacked_pane_list false\n");
  await writeFile(audit, `import { readFileSync } from 'node:fs';
export default (pi) => {
  let channel;
  pi.on('session_start', (_ev, ctx) => {
    if (ctx.sessionManager.getSessionId() !== ${JSON.stringify(decoyId)}) return;
    pi.events.emit('intercom:extension-register', {
      namespace: 'pi-stage/v1/${sourceId}', ownerEligible: false, onReady: (value) => { channel = value; }, onEvent() {},
    });
  });
  pi.registerCommand('fixture-foreign-ack', { description: 'Send exact payload from a non-owner', handler: async (_args, ctx) => {
    const { stageId, sourceId, hash } = JSON.parse(readFileSync(${JSON.stringify(join(root, "foreign.json"))}, 'utf8'));
    channel.publish({ kind: 'ack', stageId, sourceId, hash }, { audience: 'capable' });
    ctx.ui.notify('FOREIGN_SENT', 'info');
  }});
};`);
  for (const [file, id, marker] of [[source, sourceId, "SOURCE_HISTORY_MARKER"], [decoy, decoyId, "DECOY_HISTORY_MARKER"]]) {
    const timestamp = "2026-01-01T00:00:00.000Z";
    const content = (text) => [{ type: "text", text }];
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    await writeFile(file, [
      { type: "session", version: 3, id, timestamp, cwd: root },
      { type: "message", id: "abcd0001", parentId: null, timestamp, message: { role: "user", content: content(marker), timestamp: 1 } },
      { type: "message", id: "abcd0002", parentId: "abcd0001", timestamp, message: { role: "assistant", content: content("INITIAL_FIXTURE"), timestamp: 2, stopReason: "stop", api: "openai-completions", provider: "fixture", model: "local-fixture", usage } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic-key-do-not-use", models: [{ id: "local-fixture" }],
  } } }));
  const cliArgs = [cli, "--offline", "--no-mcp", "--no-prompt-templates", "--no-approve",
    "--model", "fixture/local-fixture", "--session-dir", root, "--no-extensions", "-e", audit, "-e", stagePackage];
  const start = ["--config", config, "attach", ptyPackages ? "--create" : "--create-background", session, "--", process.execPath, ...cliArgs, "--session", source];
  const options = { cwd: root, env, stdio: "ignore" };
  if (ptyPackages) {
    const zellijExe = (await command("where.exe", ["zellij"], options)).stdout.trim().split(/\r?\n/)[0];
    const driver = `import sys, threading, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from winpty import PtyProcess
p = PtyProcess.spawn(sys.argv[4:], dimensions=(42, 140))
def send_input():
    for index in range(2):
        path = Path(sys.argv[3] + str(index))
        while not path.exists():
            time.sleep(0.05)
        p.write(path.read_bytes().decode("ascii"))
threading.Thread(target=send_input, daemon=True).start()
with open(sys.argv[2], 'wb', buffering=0) as capture:
    try:
        while p.isalive(): capture.write(p.read().encode('utf-8'))
    except EOFError:
        pass`;
    native = spawn("python", ["-B", "-c", driver, ptyPackages, render, inputFile, zellijExe, ...start], options);
  } else native = spawn("zellij", start, options);
  native.on("error", () => {});
  native.unref();
  const parent = "terminal_0";
  await until("Изолированная панель Pi не открылась", async () => {
    try { return (await screen(parent)).includes("INITIAL_FIXTURE"); } catch { return false; }
  });
  const extra = await action("new-pane", "--floating", "--name", "unrelated", "--cwd", root, "--", process.execPath, "-e", "setInterval(()=>{},1000)");
  assert.match(extra, /^terminal_\d+$/);
  const manual = await action("new-pane", "--floating", "--name", "manual-pi", "--cwd", root, "--", process.execPath, ...cliArgs, "--session", decoy);
  assert.match(manual, /^terminal_\d+$/);
  await visible(manual, "INITIAL_FIXTURE");
  await action("hide-floating-panes", "--tab-id", "0");
  if (ptyPackages) {
    await action("focus-pane-id", parent);
    await until("Тестовый клиент не на исходной панели", async () =>
      (await action("list-clients")).includes(parent));
  }
  await sleep(500);
  await enter(parent, "/skill:stage-workflow");
  await until("Скилл stage-workflow не загружен по команде", () => fixtureRequests.some(({ messages }) => messages.some((message) => {
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    return message.role === "user" && content.includes('skill name=') && content.includes('Если тот же план и чат уже явно согласованы словами');
  })));
  await visible(parent, "FIXTURE_READY");
  const before = await paneIdentities();
  await sleep(250);
  await enter(parent, "LAUNCH_FIXTURE_INVALID_TITLE");
  await visible(parent, "Укажите короткое имя");
  assert.deepEqual(await paneIdentities(), before, "A control character in the title created a pane");

  const menuHelp = "↑↓ Navigate · Enter Select · Esc Cancel";
  await enter(parent, "LAUNCH_FIXTURE_CANCEL");
  await visible(parent, "┌─ Как открыть чат этапа в Zellij?");
  await visible(parent, "│ › Авто");
  await visible(parent, menuHelp);
  await keys(parent, 27);
  await visible(parent, "отменён");
  assert.deepEqual(await paneIdentities(), before, "Cancellation changed the panes");
  assert.equal((await readdir(root)).filter((f) => f.endsWith(".jsonl")).length, 2);
  console.log("PASS: отмена размещения в нативном Zellij — новых панелей и сессий нет");

  const planChoice = "Открыть отдельный чат";
  async function showPlan(marker) {
    await enter(parent, marker);
    await visible(parent, "┌─ План этапа");
    await visible(parent, planChoice);
    await keys(parent, 27, 91, 70); // End.
    await visible(parent, "│ Границы: без рабочих чатов");
    await visible(parent, "│ Проверки: покажи результат");
  }
  async function pickPlan(count) {
    for (let i = 0; i < count; i++) await keys(parent, 27, 91, 66);
    await keys(parent, 13);
  }
  async function checkPlan(statuses) {
    await until("Вызов stage_plan не закончен", async () => {
      const entries = await records(source);
      const results = entries.filter((entry) => entry.message?.toolName === "stage_plan");
      if (results.length !== statuses.length) return false;
      assert.deepEqual(results.map((entry) => entry.message.details?.status), statuses);
      if (statuses.at(-1) === "here") return entries.at(-1)?.message?.stopReason === "stop";
      assert.equal(entries.at(-1)?.id, results.at(-1).id, "Silent cancellation must not generate a reply");
      assert.deepEqual(results.at(-1).message.content, []);
      return true;
    });
    assert.deepEqual(await paneIdentities(), before);
    assert.equal((await readdir(root)).filter((f) => f.endsWith(".jsonl")).length, 2);
  }
  await showPlan("PLAN_FIXTURE_ESCAPE");
  const beforeEscape = fixtureRequests.length;
  await keys(parent, 27);
  await checkPlan(["cancelled"]);
  await until("Предпросмотр не закрылся", async () => !(await screen(parent)).includes("┌─ План этапа"));
  assert.equal(fixtureRequests.length, beforeEscape);
  const beforeReopen = await records(source);
  await showPlan("/stage-start");
  assert.doesNotMatch(await screen(parent), /Предыдущий план/);
  await pickPlan(2);
  await visible(parent, "Как открыть чат этапа в Zellij?");
  await keys(parent, 27);
  await until("Выбор размещения не закрылся", async () => !(await screen(parent)).includes("Как открыть чат этапа в Zellij?"));
  assert.deepEqual(await records(source), beforeReopen);
  assert.equal(fixtureRequests.length, beforeEscape);
  await enter(parent, "DRAFT_FEEDBACK");
  await until("Не закончился ответ на обсуждение", async () => (await records(source)).at(-1)?.message?.stopReason === "stop");
  await showPlan("/stage-start");
  await visible(parent, "Предыдущий план");
  await keys(parent, 27);
  await until("Предпросмотр не закрылся", async () => !(await screen(parent)).includes("┌─ План этапа"));
  await showPlan("PLAN_FIXTURE_DECLINE");
  assert.doesNotMatch(await screen(parent), /Предыдущий план/);
  await pickPlan(0);
  await checkPlan(["cancelled", "declined"]);
  await visible(parent, "/stage-start снова откроет план");
  await showPlan("PLAN_FIXTURE_HERE");
  await pickPlan(1);
  await checkPlan(["cancelled", "declined", "here"]);
  await showPlan("PLAN_FIXTURE_ESCAPE_LAYOUT");
  await pickPlan(2);
  await visible(parent, "Как открыть чат этапа в Zellij?");
  await keys(parent, 27);
  await checkPlan(["cancelled", "declined", "here", "cancelled"]);
  console.log("PASS: stage_plan показал план; отказ, работа здесь и Esc не создали панели или истории");

  await showPlan("PLAN_FIXTURE_OPEN");
  await pickPlan(2);
  await visible(parent, "Как открыть чат этапа в Zellij?");
  // Auto, Stack, Right split, Lower split, Tab.
  for (let i = 0; i < placementIndex; i++) await keys(parent, 27, 91, 66);
  const renderStart = ptyPackages ? (await stat(render)).size : 0;
  // Confirm with a real keystroke so Zellij has a last-active client to route focus to.
  if (ptyPackages) await clientInput("\r");
  else await keys(parent, 13);
  const stageFile = await until("Pi не записал новую историю этапа", async () => {
    const file = (await readdir(root)).find((f) => f.endsWith(".jsonl") && !["source.jsonl", "decoy.jsonl"].includes(f));
    if (file) return join(root, file);
    const sourceRecords = await records(source);
    const last = sourceRecords.findLast((entry) => entry.message?.toolName === 'stage_plan');
    if (last?.message.details?.status === 'failed') assert.fail(last.message.content[0].text);
  });
  const entries = await records(stageFile);
  assert.equal(entries.find((e) => e.type === "session_info")?.name, title);
  assert.equal(entries[0].parentSession, undefined);
  const initialText = entries.find((e) => e.message?.role === "user").message.content[0].text;
  assert.ok(initialText.endsWith(task), `Искажение задания: ${JSON.stringify(initialText)}`);
  assert.doesNotMatch(JSON.stringify(entries), /SOURCE_HISTORY_MARKER|DECOY_HISTORY_MARKER/);
  const opened = await until("Нет результата stage_plan о запуске", async () => (await records(source)).findLast((entry) => entry.message?.toolName === "stage_plan" && entry.message.details?.status === "opened"));
  const sourceEntries = await records(source);
  const openTurn = sourceEntries.slice(sourceEntries.findLastIndex((entry) => entry.message?.role === "user"));
  const calls = openTurn.flatMap((entry) => Array.isArray(entry.message?.content) ? entry.message.content.filter((part) => part.type === "toolCall") : []);
  assert.deepEqual(calls.map(({ name }) => name), ["stage_plan"]);
  assert.equal(opened.message.toolCallId, calls[0].id);
  const sourceRequest = fixtureRequests.find(({ messages }) => JSON.stringify(messages).includes("PLAN_FIXTURE_OPEN"));
  const stageRequest = await until("Задание не дошло до тестового провайдера без истории источника", () =>
    fixtureRequests.find(({ messages }) => !JSON.stringify(messages).includes("SOURCE_HISTORY_MARKER") && JSON.stringify(messages).includes("@literal.md")));
  for (const [request, expected, absent] of [[sourceRequest, "stage_open", "stage_ready"], [stageRequest, "stage_ready", "stage_open"]]) {
    const prompt = JSON.stringify(request.messages.filter((m) => m.role === "system" || m.role === "developer"));
    for (const skill of ["stage-workflow", "pi-intercom"]) {
      assert.equal(prompt.split(`<name>${skill}</name>`).length - 1, 1, `Ожидался один скилл ${skill}`);
    }
    const names = request.tools.map((tool) => tool.function?.name);
    assert.ok(names.includes(expected) && names.includes("intercom") && !names.includes(absent));
    if (expected === "stage_open") {
      assert.ok(names.includes("stage_plan"));
      assert.match(prompt, /Вызови только stage_plan вместо двух вопросов/);
      assert.match(prompt, /тот же план и чат уже явно согласованы словами/);
    } else assert.ok(!names.includes("stage_plan"));
  }
  console.log("PASS: манифест загрузил оба скилла по одному разу, инструменты соответствуют роли сессии");
  const rows = JSON.parse(await panes());
  const added = rows.filter((row) => !row.is_plugin && !before.includes(`${row.tab_id}:${row.id}:${row.is_plugin}`));
  assert.equal(added.length, 1);
  const [childRow] = added;
  const child = `terminal_${childRow.id}`;
  await visible(child, "FIXTURE_READY");
  await until("Zellij не сохранил имя панели", async () =>
    JSON.parse(await panes()).find((row) => !row.is_plugin && row.id === childRow.id)?.title === title);
  if (placement === "tab") {
    assert.notEqual(childRow.tab_id, rows.find((row) => !row.is_plugin && `terminal_${row.id}` === parent).tab_id);
    await until("Zellij не сохранил имя вкладки", async () =>
      JSON.parse(await action("list-tabs", "--json")).find((tab) => tab.tab_id === childRow.tab_id && tab.name === title));
  }
  if (ptyPackages) {
    // Send through the attached terminal, not via a pane-addressed action.
    await until(`Zellij не передал фокус этапу (${placement})`, async () => (await action("list-clients")).includes(child));
    const marker = "CLIENT_INPUT_FIXTURE";
    await clientInput(marker + "\r");
    await until(`Ввод клиента не дошёл до этапа (${placement})`, async () => {
      const received = (entries) => entries.some((entry) => entry.message?.role === "user" &&
        entry.message.content?.some((part) => part.text === marker));
      assert.ok(!received(await records(source)), `Ввод клиента остался на источнике (${placement})`);
      const entries = await records(stageFile);
      return received(entries) && entries.at(-1)?.message?.role === "assistant";
    });
    console.log(`PASS: ввод подключённого клиента попал в этап (${placement})`);
    await until(`Заголовок ${placement} не отрисован клиентом Zellij`, async () => {
      const vt = (await readFile(render)).subarray(renderStart).toString("utf8");
      // Ignore OSC window titles. Match a tab on row 1, or a label inside a pane frame.
      const output = vt.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
      const plain = (s) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
      const runs = output.matchAll(/\x1b\[([\d;]*)[Hf]([\s\S]*?)(?=\x1b\[[\d;]*[Hf]|$)/g);
      const frameRow = childRow.pane_y + 1;
      for (const [, cursor, run] of runs) {
        const row = Number(cursor.split(";")[0] || 1);
        // A collapsed member can take the row immediately above the expanded stack frame.
        const header = placement === "tab" ? row === 1 : row === frameRow || (placement === "stack" && row === frameRow + 1);
        if (header && plain(run).includes(title)) return true;
      }
      return false;
    });
  }
  console.log(`PASS: заголовок ${placement} совпал в Zellij${ptyPackages ? " и в выводе клиента" : ""}`);
  await enter(child, '/stage-finish');
  await visible(child, 'Сначала дождитесь вопроса');
  assert.ok(!(await screen(child)).includes('┌─ Итог'));
  await enter(child, "ASK_APPROVAL");
  await visible(child, question);
  await enter(child, "/stage-finish");
  await until("Не сохранена приёмка", async () => (await records(stageFile)).some((e) => e.customType === "pi-stage/accepted-v1"));
  await visible(child, "│ Полный синтетический итог");
  await keys(child, 27);
  assert.equal((await results()).length, 0);
  console.log(`PASS: новая интерактивная панель (${placement}), отдельное имя и задание без истории; Esc без передачи`);

  async function send() { await enter(child, "/stage-finish"); await visible(child, "┌─ Итог"); await keys(child, 9); await keys(child, 13); }
  const callsBeforeSend = fixtureRequests.length;
  // In a classic stack, only the expanded member can render the widget or the preview.
  const reveal = async (pane) => { if (ptyPackages && placement === "stack") await action("focus-pane-id", pane); };
  await reveal(parent);
  await visible(parent, "┌─ Этапы");
  await reveal(child);
  await send();
  const [delivered] = await until("Основной Pi не записал результат", async () => { const entries = await results(); if (entries.length) return entries; });
  assert.equal(delivered.content, resultText);
  const heartbeat = join(agent, "tmp", "pi-stage-activity", sourceId, `${delivered.details.stageId}.json`);
  await reveal(parent);
  await until("После записи итога виджет не исчез", async () => !(await screen(parent)).includes("┌─ Этапы"));
  const readHeartbeat = async () => JSON.parse(await readFile(heartbeat, "utf8"));
  const hiddenAt = (await readHeartbeat()).at;
  await until("Heartbeat не обновился после скрытия виджета", async () => {
    const activity = await readHeartbeat();
    assert.equal(activity.stageId, delivered.details.stageId);
    return activity.at > hiddenAt;
  });
  // A new visible row proves the widget polled after the completed stage published again.
  const probeId = randomUUID();
  const probeName = "PollCheck";
  const probeFile = join(agent, "tmp", "pi-stage-activity", sourceId, `${probeId}.json`);
  await writeFile(probeFile, JSON.stringify({
    v: 1, sourceId, stageId: probeId, name: probeName, phase: "waiting", at: Date.now(),
  }));
  try {
    const frame = await until("Виджет не показал контрольный heartbeat", async () => {
      const output = await screen(parent);
      return output.includes(`● ${probeName}`) ? output : false;
    });
    assert.equal((frame.match(/│\s*● /g) ?? []).length, 1, "A fresh heartbeat revived the completed stage");
  } finally {
    await unlink(probeFile);
  }
  await until("После удаления контрольного heartbeat виджет не исчез", async () => !(await screen(parent)).includes("┌─ Этапы"));
  await writeFile(join(root, "foreign.json"), JSON.stringify(delivered.details));
  await enter(manual, "/fixture-foreign-ack");
  await visible(manual, "FOREIGN_SENT");
  await reveal(child);
  await visible(child, "Нет подтверждения записи");
  assert.equal((await results()).length, 1);
  await send();
  await until("Подтверждённая панель не закрылась", async () => {
    const rows = JSON.parse(await panes());
    return !rows.some((row) => !row.is_plugin && `terminal_${row.id}` === child);
  });
  assert.deepEqual(await results(), [delivered]);
  assert.equal(fixtureRequests.length, callsBeforeSend, 'Delivery or ACK triggered a model turn');
  await screen(parent); await screen(extra); await screen(manual);
  console.log("PASS: чужой ACK не закрывает панель; после потери ACK повтор без дубля закрыл только нужную панель");

  const independentId = randomUUID();
  const manualEntry = join(root, "manual.mjs");
  await writeFile(manualEntry, `import { pathToFileURL } from 'node:url';
process.env.PI_STAGE_NAME = 'Ручной этап';
process.env.PI_STAGE_SOURCE_ID = ${JSON.stringify(sourceId)};
process.argv.splice(1, 1);
await import(pathToFileURL(process.argv[1]).href);`);
  const linked = await action("new-pane", "--tab-id", "0", "--direction", "down", "--cwd", root,
    "--", process.execPath, manualEntry, ...cliArgs, "--session-id", independentId, "MANUAL_LINK_FIXTURE");
  assert.match(linked, /^terminal_\d+$/);
  await visible(linked, question);
  const manualFile = await until("Не создана связанная ручная сессия", async () => {
    const file = (await readdir(root)).find((f) => f.endsWith(`${independentId}.jsonl`));
    if (file) return join(root, file);
  });
  await enter(linked, "Заверши этап");
  await until("Нет приёмки ручного этапа", async () => (await records(manualFile)).some((e) => e.customType === "pi-stage/accepted-v1"));
  await visible(linked, "│ Полный синтетический итог");
  assert.equal((await results()).length, 1);
  await keys(linked, 9); await keys(linked, 13);
  await visible(linked, "подтвердила запись");
  assert.equal((await results()).length, 2);
  assert.ok(JSON.parse(await panes()).some((row) => !row.is_plugin && !row.exited && `terminal_${row.id}` === linked));
  console.log("PASS: вручную запущенный связанный Pi получил корректный ACK, но его панель осталась открыта");
  for (const dir of [agent, root]) await assert.rejects(access(join(dir, "AGENTS.md")), { code: "ENOENT" });
  console.log("PASS: AGENTS.md в профиле и рабочем каталоге не создаётся");
} catch (error) {
  if (native) {
    const rows = JSON.parse(await panes().catch(() => '[]'));
    console.log('DIAG_PANES', rows.map(({id, is_plugin, exited, tab_id, pane_rows, pane_columns}) => ({id, is_plugin, exited, tab_id, pane_rows, pane_columns})));
    console.log('DIAG_SOURCE_TOOLS', (await records(source)).filter((e) => e.message?.role === 'toolResult').map((e) => e.message.content[0]?.text));
    for (const row of rows.filter((r) => !r.is_plugin)) {
      const screenText = await screen(row.pane_id ?? `terminal_${row.id}`).catch(() => '');
      console.log('DIAG_SCREEN', screenText.match(/^[^\n]*?(?:pi-stage:|Error:|Cannot|command not found|Как открыть чат этапа|FIXTURE_READY|Resize window|не удалось|Итог|приёмк|подтвержден)[^\n]*/gim)?.map((line) => line.replaceAll(root, '<tmp>')));
    }
  }
  throw error;
} finally {
  if (native) {
    await z("delete-session", "--force", session).catch(() => {});
    if (native.exitCode === null) native.kill();
  }
  server.closeAllConnections();
  server.close();
  await rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 200 });
}
