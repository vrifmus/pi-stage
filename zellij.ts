import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CURRENT_SESSION_VERSION, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { showPreview } from "./preview.ts";
import { focusStage, observeSource } from "./zellij-focus.ts";

const placements = ["Авто", "Стек", "Сплит справа", "Сплит снизу", "Вкладка"] as const;
const menuActions = <T extends string>(labels: readonly T[]) => labels.map((label) => ({ label, value: label }));
const ownership = Symbol.for("pi-stage/zellij-launch-v1");
type OwnedPane = { session: string; pane: string; stageId: string; sourceId: string };
const paneId = (id: string | undefined) => id && /^(?:terminal_)?\d+$/.test(id) ? `terminal_${id.replace(/^terminal_/, "")}` : undefined;

async function waitForPane(directory: string, signal?: AbortSignal): Promise<string | undefined> {
  for (let i = 0; i < 50 && !signal?.aborted; i++) {
    const pane = await readFile(join(directory, "pane"), "utf8").catch(() => undefined);
    if (pane && /^terminal_\d+$/.test(pane)) return pane;
    await sleep(100);
  }
}

export function ownedPane(stageId: string, sourceId: string): OwnedPane | undefined {
  const launch = (globalThis as Record<symbol, OwnedPane | undefined>)[ownership];
  if (launch?.stageId === stageId && launch.sourceId === sourceId &&
      launch.session === process.env.ZELLIJ_SESSION_NAME && launch.pane === paneId(process.env.ZELLIJ_PANE_ID)) return launch;
}

export async function closeAfterAck(pi: ExtensionAPI, ctx: ExtensionContext, pane: OwnedPane) {
  try {
    const result = await pi.exec("zellij", ["--session", pane.session, "action", "close-pane", "--pane-id", pane.pane], { timeout: 5000 });
    if (result.code === 0) return;
  } catch { /* Leave the panel open on error. */ }
  ctx.ui.notify("Итог записан, но панель не закрылась. Можно закрыть её вручную или повторить /stage-finish.", "warning");
}

function childArgs(ctx: ExtensionContext, stageId: string): string[] {
  const args = ["--agent-dir", getAgentDir(), "--session-dir", ctx.sessionManager.getSessionDir(), "--session-id", stageId];
  if (ctx.model) args.push("--model", `${ctx.model.provider}/${ctx.model.id}`);
  // Copy resource options, never session/parent selectors, prompt arguments or CLI credentials.
  const flags = new Set(["--offline", "--no-extensions", "-ne", "--no-mcp", "--no-context-files", "--no-skills", "-ns", "--no-prompt-templates", "-np", "--no-approve", "-na"]);
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    if (argv[i] === "-e" || argv[i] === "--extension") {
      const extension = argv[++i];
      if (extension) args.push("-e", extension);
    } else if (flags.has(argv[i])) args.push(argv[i]);
  }
  return args;
}

export type LaunchStatus = "opened" | "cancelled" | "unavailable" | "failed";
export type LaunchRequest = { name: string; task: string };

export function validStageName(name: string) {
  return !!name.trim() && name.trim().length <= 60 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name.trim());
}

export function installLauncher(pi: ExtensionAPI, valid: (ctx: ExtensionContext) => boolean, linked: (ctx: ExtensionContext) => boolean) {
  const wrapper = fileURLToPath(new URL("./pane-entry.mjs", import.meta.url));
  let opening = false;
  const location = () => ({ session: process.env.ZELLIJ_SESSION_NAME, parent: paneId(process.env.ZELLIJ_PANE_ID) });
  async function unavailable(ctx: ExtensionContext, signal?: AbortSignal): Promise<string | undefined> {
    const { session, parent } = location();
    if (ctx.mode !== "tui" || !ctx.hasUI) return "Нужен интерактивный Pi с TUI.";
    if (!session || !parent || !process.argv[1]) return "Pi не запущен в локальной панели Zellij.";
    if (!valid(ctx)) return "Нужна сохраняемая основная сессия Pi с записанной историей.";
    if (!linked(ctx)) return "Связь с исходной сессией через intercom не готова.";
    try {
      const result = await pi.exec("zellij", ["--session", session, "action", "list-panes", "--all", "--json"], { timeout: 5000, signal });
      const rows: unknown = JSON.parse(result.stdout);
      if (result.code === 0 && Array.isArray(rows) && rows.some((row) => row?.is_plugin === false && !row.exited && `terminal_${row.id}` === parent)) return;
    } catch { /* Treat stale environment or an unavailable CLI as no launcher. */ }
    return "Не удалось подтвердить исходную панель в локальном Zellij.";
  }

  async function open({ name, task }: LaunchRequest, ctx: ExtensionContext, signal?: AbortSignal) {
    const report = (text: string, status: LaunchStatus) => ({ content: [{ type: "text" as const, text }], details: { status } });
    const cancelled = () => report("Запуск этапа отменён. Ничего не открыто. Работа здесь и ручной перенос не согласованы.", "cancelled");
    if (opening || signal?.aborted) return cancelled();
    if (!validStageName(name) || !task.trim()) return report("Укажите короткое имя и непустое задание.", "failed");
    name = name.trim();
    opening = true;
    let directory: string | undefined;
    let sessionFile: string | undefined;
    let started = false;
    let observed: ReturnType<typeof observeSource> | undefined;
    try {
      const reason = await unavailable(ctx, signal);
      if (signal?.aborted) return cancelled();
      const { session, parent } = location();
      if (reason || !session || !parent) return report(`${reason ?? "Исходная панель недоступна."} Другой режим не выбран.`, "unavailable");
      try { observed = observeSource(session, parent, signal); }
      catch { /* Missing focus observation must not prevent launch. */ }
      const selected = await showPreview(ctx, {
        title: "Как открыть чат этапа в Zellij?", actions: menuActions(placements),
      }, signal);
      if (signal?.aborted || !selected || !valid(ctx)) return cancelled();
      const stageId = randomUUID();
      // Pre-create the session header: the child Pi resolves --session-id by scanning headers via
      // SessionManager.findById and otherwise warns and starts a fresh session. The child appends
      // its entries to this file; a failed launch must not leave an empty session in /resume.
      const sessionTimestamp = new Date().toISOString();
      sessionFile = join(ctx.sessionManager.getSessionDir(), `${sessionTimestamp.replace(/[:.]/g, "-")}_${stageId}.jsonl`);
      await mkdir(dirname(sessionFile), { recursive: true });
      await writeFile(sessionFile, JSON.stringify({
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: stageId,
        timestamp: sessionTimestamp,
        cwd: ctx.cwd,
      }) + "\n", { mode: 0o600, flag: "wx" });
      directory = await mkdtemp(join(tmpdir(), "pi-stage-launch-"));
      const file = join(directory, "launch.json");
      const env = Object.fromEntries(["PI_INTERCOM_SCOPE_ID", "PI_INTERCOM_TRANSPORT", "PI_INTERCOM_TCP"].map((key) => [key, process.env[key] ?? null]));
      await writeFile(file, JSON.stringify({
        session, parent, stageId, sourceId: ctx.sessionManager.getSessionId(), name, task,
        cli: resolve(process.argv[1]), args: childArgs(ctx, stageId), env,
      }), { mode: 0o600, flag: "wx" });
      await observed?.initial;
      if (signal?.aborted || !valid(ctx)) return cancelled();
      const command = ["--", process.execPath, wrapper, file];
      const tab = selected === placements[4];
      const direction = selected === placements[2] ? ["--direction", "right"] : selected === placements[3] ? ["--direction", "down"] : [];
      const nameArgs = name.startsWith("-") ? [] : ["--name", name];
      const layout = tab
        ? ["new-tab", "--no-focus", ...nameArgs]
        : ["new-pane", "--no-focus", "--near-current-pane", ...nameArgs, ...(selected === placements[1] ? ["--stacked"] : direction)];
      const client = observed?.client;
      const result = await pi.exec("zellij", ["--session", session, "action", ...layout, "--cwd", ctx.cwd, ...command], { timeout: 5000 });
      const id = result.stdout.trim();
      const failed = () => report("Zellij не подтвердил запуск панели. Проверьте панели вручную; повторного запуска не было.", "failed");
      if (result.code !== 0 || !(tab ? /^\d+$/.test(id) : /^terminal_\d+$/.test(id))) return failed();
      const pane = await waitForPane(directory, signal);
      if (!pane) return failed();
      if (tab) {
        const listed = await pi.exec("zellij", ["--session", session, "action", "list-panes", "--all", "--json"], { timeout: 5000 });
        const rows: unknown = JSON.parse(listed.stdout);
        if (listed.code !== 0 || !Array.isArray(rows) || !rows.some((row) => row.is_plugin === false && `terminal_${row.id}` === pane && String(row.tab_id) === id)) return failed();
      } else if (pane !== id) return failed();
      if (signal?.aborted || !valid(ctx)) return failed();
      await writeFile(join(directory, "start"), "", { mode: 0o600, flag: "wx" });
      started = true;
      if (observed) {
        void focusStage(pi, session, parent, pane, observed, client, () => valid(ctx), signal, tab ? id : undefined);
        observed = undefined; // Focus owns the observation and never gates launch.
      }
      // Pin the confirmed pane title independently of the tab name or terminal title.
      void pi.exec("zellij", ["--session", session, "action", "rename-pane", "--pane-id", pane, "--", name], { timeout: 5000 }).catch(() => {});
      // A leading dash cannot be passed as a separate --name value.
      if (tab && !nameArgs.length) {
        void pi.exec("zellij", ["--session", session, "action", "rename-tab", "--tab-id", id, "--", name], { timeout: 5000 }).catch(() => {});
      }
      const pending = directory;
      setTimeout(() => { void rm(pending, { recursive: true, force: true }).catch(() => {}); }, 30_000).unref();
      return report("Панель чата этапа открыта. Итог можно передать только после отдельного подтверждения в дочернем Pi.", "opened");
    } catch {
      return report("Не удалось подтвердить запуск панели Zellij. Повторного запуска не было.", "failed");
    } finally {
      opening = false;
      observed?.stop();
      if (directory && !started) await rm(directory, { recursive: true, force: true }).catch(() => {});
      if (sessionFile && !started) await rm(sessionFile, { force: true }).catch(() => {});
    }
  }

  pi.registerTool({
    name: "stage_open",
    label: "Открыть чат этапа",
    description: "Если пользователь уже словами согласовал тот же план и связанный отдельный чат, открыть меню размещения без повторной приёмки плана.",
    promptGuidelines: ["Перед вызовом stage_open прочитай скилл stage-workflow и адаптер Pi. Не вызывай stage_open после stage_plan: при отдельном выборе stage_plan сам запускает лаунчер."],
    parameters: Type.Object({
      name: Type.String({ description: "Короткое нейтральное имя этапа", maxLength: 60 }),
      task: Type.String({ description: "Полное согласованное задание без переписки основного чата" }),
    }),
    executionMode: "sequential",
    execute: async (_callId, request, signal, _onUpdate, ctx) => open(request, ctx, signal),
  });
  return { unavailable, open };
}

export type Launcher = ReturnType<typeof installLauncher>;
