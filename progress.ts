// Widget layout inspired by pi-interactive-subagents.
import { closeSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const key = "pi-stage/progress";
const heartbeatMs = 2_000;
const pollMs = 750;
const staleMs = 8_000;
const expireMs = 30_000;
const maxBytes = 1024;
const maxRows = 5;

const labels = {
  starting: "Запуск",
  working: "В работе",
  tool: "Инструмент",
  waiting: "Ждёт ввода",
  ready: "Итог готов",
  stale: "Нет связи",
} as const;
type Phase = Exclude<keyof typeof labels, "stale">;
type Activity = { v: 1; stageId: string; sourceId: string; name: string; phase: Phase; at: number };
type Row = { name: string; phase: keyof typeof labels };
type Theme = ExtensionContext["ui"]["theme"];

function shortName(value: string) {
  const clean = stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\s]/gu, (ch) => ch === "\u200d" ? ch : " ")
    .replace(/ +/g, " ").trim();
  return truncateToWidth(Array.from(clean).slice(0, 96).join(""), 36) || "Этап";
}

function remove(path: string) {
  try { unlinkSync(path); } catch { /* Missing or inaccessible. */ }
}

function readActivity(path: string, sourceId: string, stageId: string, now: number): Row | undefined {
  try {
    const fd = openSync(path, "r");
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytes: number;
    try { bytes = readSync(fd, buffer, 0, buffer.length, 0); } finally { closeSync(fd); }
    if (bytes > maxBytes) return;
    const a = JSON.parse(buffer.toString("utf8", 0, bytes)) as Partial<Omit<Activity, "phase">> & { phase?: unknown };
    if (a?.v !== 1 || a.sourceId !== sourceId || a.stageId !== stageId ||
        typeof a.name !== "string" || typeof a.at !== "number" || !Number.isSafeInteger(a.at) ||
        typeof a.phase !== "string" || a.phase === "stale" || !Object.hasOwn(labels, a.phase)) return;
    const age = now - a.at;
    if (age < -heartbeatMs || age >= expireMs) return;
    return { name: shortName(a.name), phase: age >= staleMs ? "stale" : a.phase as Phase };
  } catch {
    // Removed during polling, malformed or inaccessible: never keep an active badge.
    return undefined;
  }
}

export function render(rows: Row[], extra: number, width: number, theme: Theme): string[] {
  if (width < 4) return [];
  const inner = width - 2;
  const dot = "●";
  const inset = inner >= visibleWidth(dot) + 3 ? " " : "";
  const border = (s: string) => theme.fg("border", s);
  const title = truncateToWidth("─ Этапы ", inner, "");
  const line = (s: string) => border("│") + s + " ".repeat(inner - visibleWidth(s)) + border("│");
  return [
    border("┌" + title + "─".repeat(inner - visibleWidth(title)) + "┐"),
    ...rows.flatMap(({ name, phase }) => {
      const status = labels[phase];
      const color = phase === "stale" ? "warning" : phase === "ready" ? "success" :
        phase === "working" || phase === "tool" ? "accent" : "dim";
      const prefix = inset + theme.fg(color, dot) + " ";
      const nameWidth = inner - visibleWidth(prefix);
      const gap = 2;
      const available = nameWidth - visibleWidth(status) - gap - 1;
      if (available < 3) {
        const left = truncateToWidth(name, nameWidth > 1 ? nameWidth - 1 : nameWidth);
        return [line(prefix + theme.fg("text", left)), line(theme.fg(color, truncateToWidth(status, inner)))];
      }
      const left = truncateToWidth(name, available);
      return [line(prefix + theme.fg("text", left) + " ".repeat(available - visibleWidth(left) + gap) + theme.fg(color, status))];
    }),
    ...(extra ? [line(theme.fg("dim", truncateToWidth(` +${extra}`, inner)))] : []),
    border("└" + "─".repeat(inner) + "┘"),
  ];
}

export function installProgress(
  pi: ExtensionAPI, targetFor: (id: string) => string | undefined, isId: (value: unknown) => value is string,
  recordedStages: (ctx: ExtensionContext, sourceId: string) => Set<string>,
  hasResult: (ctx: ExtensionContext, target: string) => boolean,
) {
  let stop: (() => void) | undefined;
  let markRecorded: ((sourceId: string, stageId: string) => void) | undefined;
  let setPhase: ((phase: Phase) => void) | undefined;
  let refreshName: (() => void) | undefined;
  let toolCount = 0;

  pi.on("session_start", (_event, ctx) => {
    stop?.();
    const id = ctx.sessionManager.getSessionId();
    const target = targetFor(id);
    if (ctx.mode !== "tui" || target === undefined) return;
    const base = join(getAgentDir(), "pi-stage-activity-v1");
    if (target) {
      const file = join(base, target, `${id}.json`);
      const temp = `${file}.${process.pid}.tmp`;
      const idlePhase = (): Phase => hasResult(ctx, target) ? "ready" : "waiting";
      let phase: Phase = hasResult(ctx, target) ? "ready" : "starting";
      const write = () => {
        const a: Activity = { v: 1, sourceId: target, stageId: id, name: shortName(pi.getSessionName() ?? ""), phase, at: Date.now() };
        try {
          mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
          writeFileSync(temp, JSON.stringify(a), { mode: 0o600 });
          renameSync(temp, file);
        } catch { remove(temp); }
      };
      write();
      const timer = setInterval(() => {
        if (phase === "starting") phase = idlePhase();
        write();
      }, heartbeatMs).unref();
      setPhase = (next) => {
        if (phase === next) return;
        phase = next;
        write();
      };
      refreshName = write;
      stop = () => {
        clearInterval(timer);
        remove(file);
        remove(temp);
        refreshName = setPhase = undefined;
        toolCount = 0;
      };
      return;
    }

    const dir = join(base, id);
    const completed = recordedStages(ctx, id);
    let previous = "";
    const poll = () => {
      const rows: Row[] = [];
      const now = Date.now();
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
          const stageId = entry.name.slice(0, -5);
          if (!isId(stageId) || stageId === id || completed.has(stageId)) continue;
          const row = readActivity(join(dir, entry.name), id, stageId, now);
          if (row) rows.push(row);
        }
      } catch {
        // No accessible directory yet; keep polling for independently opened stages.
      }
      const visible = rows.slice(0, maxRows);
      const extra = rows.length - visible.length;
      const state = rows.length ? JSON.stringify([visible, extra]) : "";
      if (state === previous) return;
      previous = state;
      if (!rows.length) ctx.ui.setWidget(key, undefined);
      else ctx.ui.setWidget(key, (_tui, theme) => ({
        render: (width) => render(visible, extra, width, theme),
        invalidate() {},
      }), { placement: "aboveEditor" });
    };
    poll();
    const timer = setInterval(poll, pollMs).unref();
    markRecorded = (sourceId, stageId) => {
      if (sourceId !== id || completed.has(stageId)) return;
      completed.add(stageId);
      poll();
    };
    stop = () => {
      clearInterval(timer);
      markRecorded = undefined;
      if (previous) ctx.ui.setWidget(key, undefined);
    };
  });

  pi.on("session_info_changed", () => refreshName?.());
  pi.on("before_agent_start", () => { setPhase?.("working"); });
  pi.on("tool_execution_start", () => {
    if (setPhase && ++toolCount === 1) setPhase("tool");
  });
  pi.on("tool_execution_end", () => {
    if (setPhase && toolCount > 0 && --toolCount === 0) setPhase("working");
  });
  pi.on("agent_settled", (_event, ctx) => {
    toolCount = 0;
    const target = targetFor(ctx.sessionManager.getSessionId());
    if (target) setPhase?.(hasResult(ctx, target) ? "ready" : "waiting");
  });
  pi.on("session_shutdown", () => {
    stop?.();
    stop = undefined;
  });

  return (sourceId: string, stageId: string) => markRecorded?.(sourceId, stageId);
}
