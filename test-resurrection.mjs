// Windows only. Requires Pi on PATH, Zellij, and Python with pywinpty.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

assert.equal(process.platform, "win32");
const root = await mkdtemp(join(tmpdir(), "pi-stage resurrection тест "));
const session = `pi-stage-resurrection-${randomUUID()}`;
const agent = join(root, "agent"), config = join(root, "config.kdl"), audit = join(root, "audit.jsonl");
const dir = join(root, "чаты с пробелами");
const packageDir = fileURLToPath(new URL(".", import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PI_|OPENAI_|ANTHROPIC_|ZELLIJ|TERM_PROGRAM|MSYSTEM|NODE_)/i.test(k)));
Object.assign(env, { ZELLIJ_CONFIG_DIR: root, ZELLIJ_CONFIG_FILE: config, PI_CODING_AGENT_DIR: agent,
  PI_INTERCOM_SCOPE_ID: session, PI_STAGE_TEST_DROP_FIRST_ACK: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
const exec = promisify(execFile);
const options = { cwd: root, env, timeout: 5000 };
const z = async (...args) => (await exec("zellij", ["--config", config, ...args], options)).stdout.trim();
const action = (...args) => z("--session", session, "action", ...args);
async function until(description, check) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  assert.fail(description);
}
const screen = (pane) => action("dump-screen", "--pane-id", `terminal_${pane}`);
const visible = (pane, text) => until(`Expected screen marker: ${text}`, async () => (await screen(pane).catch(() => "")).includes(text));
const keys = (pane, ...code) => action("write", "--pane-id", `terminal_${pane}`, ...code.map(String));
async function enter(pane, text) {
  await action("write-chars", "--pane-id", `terminal_${pane}`, "--", text);
  await keys(pane, 13);
}
const events = async () => (await readFile(audit, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
const since = async (count, check) => (await events()).slice(count).find(check);
const layout = () => action("dump-layout");
const expectRegistered = (id) => until("History not registered in the layout", async () => (await layout()).includes(`"${id}"`));
const expectAbsent = async (id) => assert(!(await layout()).includes(`"${id}"`), "Obsolete UUID in live layout");
const requests = [];
const task = "ONE_SYNTHETIC_STAGE_TASK";
const question = "Можно завершить этап?";
const result = "RESURRECTION_ACCEPTED_RESULT";
let call = 0;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages } = JSON.parse(body);
  const last = JSON.stringify(messages.filter((m) => m.role === "user").at(-1)?.content);
  requests.push(last);
  const approved = last?.includes("/stage-finish");
  const tool = messages.at(-1)?.role === "tool" ? undefined
    : last?.includes("LAUNCH_FIXTURE") ? ["stage_open", { name: "Этап восстановления", task }]
    : approved ? ["stage_ready", {}] : undefined;
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `fixture_${++call}`, type: "function",
    function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] }
    : { role: "assistant", content: approved ? result : last?.includes("ASK_APPROVAL") ? question : "FIXTURE_READY" };
  const sse = (delta, finish_reason) => `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1,
    model: "local-fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" }).end(sse(delta, null) + sse({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n");
});

let client;
try {
  await mkdir(join(agent, "extensions"), { recursive: true });
  await mkdir(dir);
  // Long enough that an immediate kill after a switch specifically tests save-session.
  await writeFile(config, "session_serialization true\nserialization_interval 120\nweb_server false\nshow_startup_tips false\nshow_release_notes false\n");
  await writeFile(join(agent, "extensions", "audit.ts"), `import { appendFileSync, existsSync } from 'node:fs';
export default (pi) => {
  const log = (event, ctx) => {
    const manager = ctx.sessionManager, file = manager.getSessionFile();
    appendFileSync(${JSON.stringify(audit)}, JSON.stringify({event: event.type, reason: event.reason,
      file, id: manager.getSessionId(), pid: process.pid, exists: !!file && existsSync(file), persist: manager.isPersisted(),
      pane: process.env.ZELLIJ_PANE_ID, stage: !!process.env.PI_STAGE_SOURCE_ID,
      owned: !!globalThis[Symbol.for('pi-stage/zellij-launch-v1')], argv: process.argv.slice(2)}) + '\\n');
  };
  for (const event of ['session_start', 'session_shutdown', 'before_provider_request', 'agent_end']) pi.on(event, log);
};`);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic-key-do-not-use", models: [{ id: "local-fixture" }],
  } } }));
  await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: [packageDir], sessionDir: dir,
    defaultProvider: "fixture", defaultModel: "local-fixture", quietStartup: true, hideReleaseNotes: true }));
  const zellijExe = (await exec("where.exe", ["zellij"], options)).stdout.trim().split(/\r?\n/)[0];
  const driver = `import sys
from winpty import PtyProcess
p = PtyProcess.spawn(sys.argv[1:], dimensions=(42, 140))
try:
    while p.isalive(): p.read()
except EOFError:
    pass`;
  const attach = (...args) => {
    client = spawn("python", ["-B", "-c", driver, zellijExe, "--config", config, "attach", ...args], { cwd: root, env, stdio: "ignore" });
    client.on("error", () => {});
  };
  async function stop() {
    await z("kill-session", session);
    client?.kill();
    await until("Test session not listed as exited", async () => (await z("list-sessions", "--no-formatting"))
      .split("\n").some((line) => line.startsWith(session) && line.includes("EXITED")));
  }
  const start = (count, predicate) => until("Expected Pi lifecycle event", () => since(count, (row) => row.event === "session_start" && predicate(row)));
  const restore = async (count, row) => {
    const live = await start(count, (event) => event.reason === "startup" && event.id === row.id);
    assert.notEqual(live.pid, row.pid);
    assert.equal(live.file, row.file);
    assert.equal(JSON.parse((await readFile(live.file, "utf8")).split("\n")[0]).id, row.id);
    assert.equal(live.argv[live.argv.indexOf("--session") + 1], row.file);
    assert(!live.stage && !live.owned);
    return live.pane;
  };
  attach("--create", session, "--", "cmd.exe", "/d", "/k", "pi");
  const main = await start(0, (row) => row.pane === "0");
  assert.deepEqual(main.argv, []);
  assert(!main.exists && main.persist);
  await enter(main.pane, "MAIN_FIRST_FIXTURE");
  await visible(main.pane, "FIXTURE_READY");
  await expectRegistered(main.id);
  assert((await events()).find((row) => row.id === main.id && row.event === "before_provider_request").exists);
  await enter(main.pane, "/name resume-test-main");
  await enter(main.pane, "LAUNCH_FIXTURE");
  await visible(main.pane, "Как открыть чат этапа");
  await keys(main.pane, 27, 91, 66, 27, 91, 66, 27, 91, 66, 13);
  await visible(main.pane, "Перевести ввод");
  await keys(main.pane, 27, 91, 66, 13);
  const child = await start(0, (row) => row.stage);
  assert(child.owned);
  await visible(child.pane, "FIXTURE_READY");
  await expectRegistered(child.id);
  await enter(child.pane, "ASK_APPROVAL");
  await visible(child.pane, question);
  await enter(child.pane, "/stage-finish");
  await visible(child.pane, "┌─ Итог");
  const childEntries = (await readFile(child.file, "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert(childEntries.some((entry) => entry.customType === "pi-stage/accepted-v1"));
  const bindings = childEntries.filter((entry) => entry.customType === "pi-stage/source-binding-v1");
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].data.stageId, child.id);
  assert.equal(bindings[0].data.sourceId, main.id);
  await keys(child.pane, 27);
  const noSessionPane = (await action("new-pane", "--floating", "--cwd", root, "--", "cmd.exe", "/d", "/k", "pi --no-session")).replace("terminal_", "");
  const noSession = await start(0, (row) => row.pane === noSessionPane);
  assert(!noSession.persist && !noSession.file);
  await enter(noSession.pane, "NONSAVING_FIXTURE");
  await visible(noSession.pane, "FIXTURE_READY");
  await expectAbsent(noSession.id);
  const before = (await events()).length, modelCount = requests.length;
  const histories = await Promise.all([main.file, child.file].map((file) => readFile(file, "utf8")));
  assert.equal(requests.filter((request) => request?.includes(task)).length, 1);
  await stop();
  await until("The original Pi processes have not exited", () => [main.pid, child.pid].every((pid) => {
    assert(Number.isSafeInteger(pid) && pid > 0);
    try { process.kill(pid, 0); return false; } catch (error) { if (error.code === "ESRCH") return true; throw error; }
  }));
  attach("--force-run-commands", session);
  const [mainPane, childPane] = await Promise.all([restore(before, main), restore(before, child)]);
  await Promise.all([visible(mainPane, "FIXTURE_READY"), visible(childPane, result)]);
  assert(JSON.parse(await action("list-panes", "--state", "--json")).some((p) => String(p.id) === childPane && !p.exited));
  assert(!histories[0].includes('"customType":"pi-stage/result-v1"'));
  assert.deepEqual(await Promise.all([main.file, child.file].map((file) => readFile(file, "utf8"))), histories);
  assert.equal(requests.length, modelCount);
  assert(!(await events()).slice(before).some((row) => row.event === "session_start" && !row.persist));
  await visible(noSessionPane, "нет сохранённой истории");
  await enter(childPane, "/stage-finish");
  await visible(childPane, `Получатель: ${main.id}`);
  await keys(childPane, 27);
  await until("Preview not dismissed", async () => !(await screen(childPane)).includes("Получатель:"));
  assert.deepEqual(await Promise.all([main.file, child.file].map((file) => readFile(file, "utf8"))), histories);
  await enter(childPane, "/stage-finish");
  await visible(childPane, "Передать итог");
  await keys(childPane, 9, 13);
  await visible(childPane, "Нет подтверждения записи");
  const delivered = await readFile(main.file, "utf8");
  const results = delivered.trim().split(/\r?\n/).map(JSON.parse).filter((entry) => entry.customType === "pi-stage/result-v1");
  assert.equal(results.length, 1);
  assert.equal(results[0].content, result);
  assert.equal(results[0].details.stageId, child.id);
  assert.equal(results[0].details.sourceId, main.id);
  await enter(childPane, "/stage-finish");
  await visible(childPane, "Повторить отправку");
  await keys(childPane, 9, 13);
  await visible(childPane, "Исходная сессия подтвердила запись итога.");
  await enter(childPane, "/stage-id");
  await visible(childPane, child.id);
  assert(JSON.parse(await action("list-panes", "--state", "--json")).some((p) => String(p.id) === childPane && !p.exited));
  assert.equal(await readFile(main.file, "utf8"), delivered);
  assert.equal(requests.length, modelCount);
  console.log("PASS: native restore: exact JSONL/UUID, no launch ownership, no send on open/Esc, explicit delivery and ACK retry without duplicate/model request, pane stays open");

  const stageSwitch = (await events()).length;
  await enter(childPane, "/fork");
  await visible(childPane, "Fork from Message");
  await action("write-chars", "--pane-id", `terminal_${childPane}`, "--", "ASK_APPROVAL");
  await sleep(250);
  await keys(childPane, 13);
  const stageFork = await start(stageSwitch, (row) => row.reason === "fork" && row.pane === childPane);
  assert.notEqual(stageFork.id, child.id);
  assert((await readFile(stageFork.file, "utf8")).includes('"customType":"pi-stage/source-binding-v1"'));
  await keys(childPane, 21); // /fork restores the selected user input into the editor.
  await enter(childPane, "/stage-finish");
  await visible(childPane, "откройте интерактивную сессию этапа");
  await enter(childPane, "/new");
  const stageNew = await start(stageSwitch, (row) => row.reason === "new" && row.pane === childPane);
  assert.notEqual(stageNew.id, child.id);
  assert(!stageNew.exists);
  await enter(childPane, "/stage-finish");
  await visible(childPane, "откройте интерактивную сессию этапа");
  await enter(childPane, "/resume");
  await visible(childPane, "Этап восстановления");
  await enter(childPane, "Этап восстановления");
  await start(stageSwitch, (row) => row.reason === "resume" && row.id === child.id);
  await expectRegistered(child.id);
  assert.equal(await readFile(main.file, "utf8"), delivered);
  assert.equal(requests.length, modelCount);
  console.log("PASS: native /fork copies the entry but not the binding; /new has no binding; /resume returns to the original UUID");

  await enter(mainPane, "/new");
  const fresh = await start(before, (row) => row.reason === "new" && row.pane === mainPane);
  assert(!fresh.exists && fresh.id !== main.id);
  await expectAbsent(main.id);
  await enter(mainPane, "/resume");
  await visible(mainPane, "resume-test-main");
  await enter(mainPane, "resume-test-main");
  await start(before, (row) => row.reason === "resume" && row.id === main.id);
  await expectRegistered(main.id);
  await enter(mainPane, "/fork");
  await visible(mainPane, "Fork from Message");
  await keys(mainPane, 13);
  const fork = await start(before, (row) => row.reason === "fork" && row.pane === mainPane);
  assert.notEqual(fork.id, main.id);
  await expectAbsent(main.id);
  assert(fork.exists, "Fork before the latest message should include the preceding conversation");
  await expectRegistered(fork.id);
  // /fork puts the selected single-line user message back in the editor.
  await keys(mainPane, 21);
  await enter(mainPane, "/new");
  const unsaved = await start(before, (row) => row.reason === "new" && row.pane === mainPane && row.id !== fresh.id);
  assert(!unsaved.exists);
  await expectAbsent(fork.id);
  await enter(mainPane, "/stage-id");
  await visible(mainPane, unsaved.id);
  const finalEvents = (await events()).length;
  await stop();
  await rename(child.file, `${child.file}.missing`);
  attach("--force-run-commands", session);
  await Promise.all([visible(mainPane, "нет сохранённой истории"), visible(childPane, "нет сохранённой истории")]);
  assert(!(await events()).slice(finalEvents).some((row) => row.event === "session_start"));
  assert.equal(requests.length, modelCount);
  assert((await readFile(child.file).catch((err) => err.code)) === "ENOENT");
  console.log("PASS: /new, /resume, /fork, unsaved, --no-session and an absent registered JSONL do not reopen another chat");
} finally {
  await z("kill-session", session).catch(() => {});
  client?.kill();
  await z("delete-session", "--force", session).catch(() => {});
  server.closeAllConnections();
  server.close();
  // Intercom owns a detached broker with this temporary profile as its working directory.
  const brokerPid = Number(await readFile(join(agent, "intercom", "broker.pid"), "utf8").catch(() => ""));
  if (Number.isSafeInteger(brokerPid) && brokerPid > 0) {
    try { process.kill(brokerPid); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
