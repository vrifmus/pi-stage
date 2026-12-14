// Widget layout inspired by pi-interactive-subagents.
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const key = "pi-stage/progress";
const heartbeatMs = 2_000;
const pollMs = 750;
const staleMs = 8_000;
const expireMs = 30_000;
const retentionMs = 24 * 60 * 60 * 1_000;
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

function readActivity(path: string, sourceId: string, stageId: string, exact = false): Activity | undefined {
  try {
    const fd = openSync(path, "r");
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytes: number;
    try { bytes = readSync(fd, buffer, 0, buffer.length, 0); } finally { closeSync(fd); }
    if (bytes > maxBytes) return;
    const a = JSON.parse(buffer.toString("utf8", 0, bytes)) as Partial<Omit<Activity, "phase">> & { phase?: unknown };
    if (a?.v !== 1 || a.sourceId !== sourceId || a.stageId !== stageId ||
        typeof a.name !== "string" || typeof a.at !== "number" || !Number.isSafeInteger(a.at) ||
        typeof a.phase !== "string" || a.phase === "stale" || !Object.hasOwn(labels, a.phase) ||
        (exact && Object.keys(a).length !== 6)) return;
    return { v: 1, sourceId, stageId, name: a.name, phase: a.phase as Phase, at: a.at };
  } catch {
    // Removed during polling, malformed or inaccessible: never keep an active badge.
    return undefined;
  }
}

function sameEntry(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function plainDirectory(path: string, create = false) {
  if (create && !lstatSync(path, { throwIfNoEntry: false })) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const entry = lstatSync(path);
  return entry.isDirectory() ? entry : undefined;
}

function cleanActivity(tmp: string, base: string, isId: (value: unknown) => value is string) {
  const cutoff = Date.now() - retentionMs;
  try {
    const tmpEntry = plainDirectory(tmp);
    if (!tmpEntry) return;
    const root = plainDirectory(base);
    if (!root) return;
    const currentRoot = () => {
      const ancestor = plainDirectory(tmp);
      return ancestor && sameEntry(tmpEntry, ancestor) ? plainDirectory(base) : undefined;
    };
    for (const folder of readdirSync(base, { withFileTypes: true })) {
      if (!folder.isDirectory() || !isId(folder.name)) continue;
      const dir = join(base, folder.name);
      try {
        const checkedRoot = currentRoot();
        if (!checkedRoot || !sameEntry(root, checkedRoot)) break;
        const parent = plainDirectory(dir);
        if (!parent) continue;
        const sameFolder = () => {
          const checkedRoot = currentRoot();
          if (!checkedRoot || !sameEntry(root, checkedRoot)) return false;
          const checkedParent = plainDirectory(dir);
          return checkedParent && sameEntry(parent, checkedParent);
        };
        let removed = false;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const match = /^([^.]+)\.json(?:\.[1-9]\d*(?:\.([^.]+))?\.tmp)?$/.exec(entry.name);
          const stageId = match?.[1], nonce = match?.[2];
          if (match?.[0] !== entry.name || !isId(stageId) || stageId === folder.name ||
              (nonce !== undefined && !isId(nonce))) continue;
          const file = join(dir, entry.name);
          try {
            if (!sameFolder()) break;
            const before = lstatSync(file);
            if (!before.isFile() || before.nlink !== 1 || before.mtimeMs >= cutoff) continue;
            const activity = readActivity(file, folder.name, stageId, true);
            if (!activity || activity.at >= cutoff) continue;
            if (!sameFolder()) break;
            const after = lstatSync(file);
            // A heartbeat can atomically replace this path while it is being inspected.
            if (after.isFile() && after.nlink === 1 && sameEntry(before, after) && before.mtimeMs === after.mtimeMs) {
              unlinkSync(file);
              removed = true;
            }
          } catch { /* Missing or inaccessible. */ }
        }
        if (removed && sameFolder()) rmdirSync(dir);
      } catch { /* Missing, inaccessible or not empty. */ }
    }
  } catch { /* No accessible activity directory. */ }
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

  pi.on("session_start", (event, ctx) => {
    stop?.();
    if (ctx.mode !== "tui") return;
    const tmp = join(getAgentDir(), "tmp");
    const base = join(tmp, "pi-stage-activity");
    if (event.reason === "startup") cleanActivity(tmp, base, isId);
    const id = ctx.sessionManager.getSessionId();
    const target = targetFor(id);
    if (target === undefined) return;
    const dir = join(base, target || id);
    const directory = (create = false) => plainDirectory(tmp, create) && plainDirectory(base, create) && plainDirectory(dir, create);
    if (target) {
      const file = join(dir, `${id}.json`);
      let published = false;
      const idlePhase = (): Phase => hasResult(ctx, target) ? "ready" : "waiting";
      let phase: Phase = hasResult(ctx, target) ? "ready" : "starting";
      const write = () => {
        const a: Activity = { v: 1, sourceId: target, stageId: id, name: shortName(pi.getSessionName() ?? ""), phase, at: Date.now() };
        try {
          if (!directory(true)) return;
          // Never open a pre-existing temp file, even if a PID has been reused.
          const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
          const fd = openSync(temp, "wx", 0o600);
          try {
            try { writeFileSync(fd, JSON.stringify(a)); } finally { closeSync(fd); }
            renameSync(temp, file);
            published = true;
          } catch { remove(temp); }
        } catch { /* Missing or inaccessible activity directory. */ }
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
        if (published) {
          try { if (directory()) remove(file); } catch { /* Missing or inaccessible. */ }
        }
        refreshName = setPhase = undefined;
        toolCount = 0;
      };
      return;
    }

    const completed = recordedStages(ctx, id);
    let previous = "";
    const poll = () => {
      const rows: Row[] = [];
      const now = Date.now();
      try {
        const entries = directory() ? readdirSync(dir, { withFileTypes: true }) : [];
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
          const stageId = entry.name.slice(0, -5);
          if (!isId(stageId) || stageId === id || completed.has(stageId)) continue;
          const activity = readActivity(join(dir, entry.name), id, stageId);
          if (!activity) continue;
          const age = now - activity.at;
          if (age < -heartbeatMs || age >= expireMs) continue;
          rows.push({ name: shortName(activity.name), phase: age >= staleMs ? "stale" : activity.phase });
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
