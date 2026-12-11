// Run the real Pi CLI in independent child processes, with TTY I/O over pipes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const [cliArg] = process.argv.slice(2);
if (!cliArg) throw new Error("Usage: node test.mjs <Pi 1.9.0 dist/bundle/cli.js>");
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
await writeFile(audit, `import { preview } from ${JSON.stringify(fileURLToPath(new URL("./preview.ts", import.meta.url)).replaceAll("\\", "/"))};
export default (pi) => {
  pi.registerCommand('test-preview-copy', { description: 'Clipboard fixture', handler: async (_args, ctx) => {
    ctx.ui.setEditorText('EDITOR_MARKER');
    const text = ctx.sessionManager.getBranch().findLast((entry) => entry.message?.role === 'assistant').message.content[0].text;
    await preview(ctx, text, 'fixture', 'Передать итог', true, new AbortController().signal,
      async (copied) => pi.appendEntry('pi-stage-test/copied', copied));
  }});
  pi.on('agent_start', () => pi.appendEntry('pi-stage-test/agent-start'));
  pi.on('tool_execution_start', async ({ toolName }) => {
    if (toolName === 'stage_ready') await new Promise((resolve) => setTimeout(resolve, 1250));
  });
  pi.on('session_start', (event, ctx) => {
    if (event.reason === 'startup' && process.env.PI_STAGE_FIXTURE_COLUMNS) ctx.ui.setEditorText('EDITOR_MARKER');
  });
  pi.on('agent_settled', (event, ctx) => ctx.ui.notify(event.aborted ? 'TEST_SETTLED_ABORTED' : 'TEST_SETTLED', 'info'));
};\n`);

const terms = new Set();
const ids = { source: randomUUID(), stage: randomUUID(), decoy: randomUUID(), long: randomUUID(), short: randomUUID() };
const summary = ["PREVIEW_START", "", ...Array.from({ length: 90 }, (_, i) => `строка ${String(i).padStart(2, "0")}: проверка длинного текста`), "", "PREVIEW_END"].join("\n");
const files = {};
const question = "Можно завершить этап?";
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

async function start(name, source, dropAck = false, responses = [], { stageName, cliName, width, noIntercom } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PI_|OPENAI_|ANTHROPIC_|ZELLIJ|TERM_PROGRAM|MSYSTEM|NODE_)/.test(k)));
  const model = `fixture-${name}`;
  scripts.set(model, responses.slice());
  Object.assign(env, { PI_CODING_AGENT_DIR: agent, PI_INTERCOM_SCOPE_ID: ids.source, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", TERM: "xterm-256color" });
  if (width) env.PI_STAGE_FIXTURE_COLUMNS = String(width);
  if (source) env.PI_STAGE_SOURCE_ID = source;
  if (stageName !== undefined) env.PI_STAGE_NAME = stageName;
  if (dropAck) env.PI_STAGE_TEST_DROP_FIRST_ACK = "1";
  const command = [bootstrap, cli, "--offline", "--no-extensions", "--no-mcp", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-approve", "-e", stageExtension, ...(noIntercom ? [] : ["-e", intercom]), "-e", audit, "--model", `fixture/${model}`, "--session-dir", root, "--session", files[name]];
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
  await terminal.expect(width ? "EDITOR_MARKER" : model);
  await sleep(2000);
  if (width) terminal.send("\x15");
  terminal.send("/stage-id\r");
  await terminal.expect(width ? ids[name].slice(0, 12) : ids[name]);
  return terminal;
}
async function stop(child) {
  if (child.exitCode === null) child.stdin.write("\x04");
  for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(50);
  if (child.exitCode === null) child.kill();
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
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic-key-do-not-use",
    models: Object.keys(files).map((name) => ({ id: `fixture-${name}` })),
  } } }));
  const decoy = await start("decoy"); // Same cwd, agent directory, pool and broker; a different session ID.
  let stage = await start("stage", ids.source, false, [
    { ready: true }, { text: "Обычный ответ без приёмки" },
    { text: `# Подтверждённый итог этапа: без сигнала\n\n${question}` },
    { ready: true }, { text: "ABORTED_DRAFT", pause: true }, { text: "ORDINARY_AFTER_ABORT" },
    { ready: true }, { text: summary }, { text: "NEWER_REPLY" },
  ], { stageName: "  Проверка доставки  " });
  let source = await start("source", undefined, false, [], { stageName: "Не имя получателя" });
  assert.deepEqual(await names("stage"), ["Проверка доставки"]);
  assert.deepEqual(await names("source"), []);
  await source.expect("┌─ Этапы");
  await source.expect("Проверка доставки");
  await source.expect("Ждёт ввода");
  assert.ok(!source.text(0).includes("STAGE_FIRST_MESSAGE"));
  assert.ok(!decoy.text(0).includes("┌─ Этапы"));
  const activityRoot = join(agent, "pi-stage-activity-v1");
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
    const at = stage.mark();
    stage.send("/stage-finish\r");
    await stage.expect("Сначала подтвердите завершение в чате", at);
    assert.ok(!stage.text(at).includes("┌─ Итог"));
    assert.deepEqual(await records("stage"), before);
    assert.deepEqual(await accepted("stage"), []);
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
  await prompt(stage, "Заверши этап"); // An ordinary assistant answer, despite explicit approval and an apparent heading.
  await blocked();
  console.log("PASS: черновик, «Да» без вопроса и обычный ответ без stage_ready не открывают предпросмотр и ничего не записывают командой");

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

  widgetAt = source.mark();
  await prompt(stage, "Заверши этап");
  await source.expect("Итог готов", widgetAt);
  const [binding] = await accepted("stage");
  assert.ok(binding);
  assert.equal((await records("stage")).find((e) => e.id === binding.data.replyId).message.content[0].text, summary);
  at = await preview(stage);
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
  const outbox = await frozen("stage");
  assert.equal(outbox[0].data.text, summary);
  console.log("PASS: недоступный получатель; точный текст сохранён, этап открыт");

  await prompt(stage, "Покажи новый ответ");
  assert.equal((await records("stage")).findLast((e) => e.message?.role === "assistant")?.message.content[0].text, "NEWER_REPLY");
  await stop(stage.child);
  stage = await start("stage", ids.source);
  assert.deepEqual(await names("stage"), ["Проверка доставки"]);
  source = await start("source", undefined, true);
  at = await preview(stage);
  await stage.expect("│ PREVIEW_START", at);
  at = stage.mark(); stage.send("\x1b[F"); await stage.expect("│ PREVIEW_END", at);
  assert.deepEqual(await accepted("stage"), [binding]);
  assert.deepEqual(await frozen("stage"), outbox);
  await stage.expect("Нет подтверждения записи.", await send(stage));
  const first = await received("source");
  assert.equal(first.length, 1);
  assert.equal(first[0].content, summary);
  await stop(source.child);
  source = await start("source");
  await preview(stage);
  await stage.expect("Исходная сессия подтвердила запись итога.", await send(stage));
  assert.deepEqual(await received("source"), first);
  assert.deepEqual(await received("decoy"), []);
  assert.deepEqual(await frozen("stage"), outbox);
  console.log("PASS: новый ответ и перезапуск не подменяют снимок; потеря ACK после записи, повтор без дубля");

  widgetAt = source.mark();
  const over = await start("long", ids.source, false, [{ ready: true }, { text: long }], { stageName: "Не выбранное имя", cliName: "Имя из CLI" });
  assert.deepEqual(await names("long"), ["Имя из CLI"]);
  await source.expect("Имя из CLI", widgetAt);
  await source.expect("Запуск", widgetAt);
  assert.doesNotMatch(decoy.text(0), /┌─ Этапы|Имя из CLI|Проверка доставки/);
  await prompt(over, "Заверши этап");
  assert.equal((await accepted("long")).length, 1, "Oversized answer must be pinned");
  at = await preview(over);
  await over.expect("Лимит 16 КиБ", at);
  at = over.mark(); over.send("\x1b[F"); await over.expect("│ OVERSIZE_END", at);
  assert.ok(!over.text(at).includes("Передать итог"));
  over.send("\r"); // Return is the only default; oversize has no send action.
  await sleep(400);
  assert.deepEqual(await frozen("long"), []);
  assert.deepEqual(await received("source"), first);
  console.log("PASS: слишком большой итог виден до конца, не обрезается и не отправляется");

  const short = await start("short", ids.source, false, [{ ready: true }, { text: "Прямой ACK" }]);
  assert.deepEqual(await names("short"), ["Этап"]);
  await prompt(short, "Да");
  await preview(short);
  await short.expect("Исходная сессия подтвердила запись итога.", await send(short));
  const delivered = await received("source");
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[0], first[0]);
  assert.equal(delivered[1].content, "Прямой ACK");
  assert.equal(delivered[1].details.stageId, ids.short);
  at = short.mark(); short.send("/stage-id\r"); await short.expect(ids.short, at);
  assert.deepEqual(await received("decoy"), []);
  console.log("PASS: обычная передача получила ACK с первой попытки, оба терминала остаются открыты");

  for (const [name, expected] of Object.entries({ source: 0, decoy: 0, stage: 6, short: 1, long: 1 })) {
    assert.equal((await agentStarts(name)).length, expected, `Unexpected agent_start in ${name}`);
  }
  await stop(short.child);
  const reopened = await start("short", ids.source, false, [{ text: "CRASH_FIXTURE", pause: true }], { stageName: "  " });
  assert.deepEqual(await names("short"), ["Этап"]);

  at = source.mark(); source.send("/resume\r");
  await source.expect("Проверка доставки", at);
  await source.expect("Имя из CLI", at);
  await source.expect("Этап", at);
  await source.expect("DECOY_FIRST_MESSAGE", at);
  assert.ok(!source.text(at).includes("STAGE_FIRST_MESSAGE"));
  source.send("\x1b");
  console.log("PASS: явное имя, --name и «Этап» записаны в JSONL и видны вместо первого сообщения в /resume после перезапуска");

  at = stage.mark(); widgetAt = source.mark(); stage.send("/name Моё имя этапа\r");
  await stage.expect("Session name set: Моё имя этапа", at);
  await source.expect("Моё имя этапа", widgetAt);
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

  await stop(source.child);
  source = await start("source", undefined, false, [], { width: 28 });
  // Check a single initial frame, with the editor prefilled without prompting.
  const narrow = source.text(0).split(/\x1b\]8;;\x07|\r?\n/);
  const top = narrow.findIndex((line) => line.includes("┌─ Этапы"));
  assert.ok(top >= 0);
  const bottom = narrow.findIndex((line, i) => i > top && /└─+┘/.test(line));
  assert.ok(bottom > top, "The widget has a bottom border");
  assert.ok(narrow.slice(bottom + 1, bottom + 5).some((line) => line.includes("EDITOR_MARKER")),
    "Editor marker immediately below the widget");
  const box = narrow.slice(top, bottom + 1).map((line) => line.match(/[┌│└].*[┐│┘]/u)?.[0]);
  assert.ok(box.every((line) => line && Array.from(line).length <= 28), "Widget lines fit the test terminal");
  assert.ok(box.some((line) => line?.includes("Этап") && line.includes("Итог готов")));
  console.log("PASS: исходная сессия перезапущена; острые углы, рамка и статус над редактором на 28 колонках");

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

  widgetAt = source.mark(); source.send("/resume\r");
  await source.expect("DECOY_FIRST_MESSAGE", widgetAt);
  source.send("DECOY_FIRST_MESSAGE");
  await sleep(250);
  widgetAt = source.mark(); source.send("\r");
  await source.expect("Resumed session", widgetAt);
  const switched = source.mark(); source.send("/stage-id\r");
  await source.expect(ids.decoy.slice(0, 12), switched);
  await sleep(1250);
  const afterResume = source.text(widgetAt).split("Resumed session").at(-1);
  assert.ok(!/┌─ Этапы|Нет связи|Итог готов/.test(afterResume), "Switched source does not repaint its old widget");
  assert.deepEqual(await agentStarts("source"), []);
  assert.deepEqual(await agentStarts("decoy"), []);
  assert.equal((await agentStarts("short")).length, 2);
  console.log("PASS: смена сессий сняла виджет и публикацию; обновления не вызвали agent_start у получателя или соседа");

  await stop(source.child);
  source = await start("source", undefined, false, [], { noIntercom: true });
  widgetAt = source.mark();
  stage = await start("stage", ids.source, false, [], { noIntercom: true });
  await source.expect("Моё имя этапа", widgetAt);
  await source.expect("Итог готов", widgetAt);
  assert.deepEqual(await agentStarts("source"), []);
  assert.equal((await agentStarts("stage")).length, 6);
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
