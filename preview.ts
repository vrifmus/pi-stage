import { copyToClipboard, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, isKeyRelease, matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

// Pi 1.9.0 has this method on its renderers, but not on the public widget TUI type.
function canReadFocus(tui: TUI): tui is TUI & { getFocusedComponent(): Component | null } {
  return "getFocusedComponent" in tui && typeof tui.getFocusedComponent === "function";
}

const navigationHelp = "↑↓ Navigate · Enter Select · Esc Cancel";
const resizeHelp = "Resize window · Esc";

type PreviewOptions<T extends string> = {
  title: string;
  text?: string;
  notes?: string[];
  warning?: string;
  actions: { value: T; label: string }[];
  copyText?: (text: string) => Promise<void>;
};

export function showPreview<T extends string>(ctx: ExtensionContext, options: PreviewOptions<T>, signal?: AbortSignal) {
  const { title, text, notes = [], warning, copyText } = options;
  const hasText = text !== undefined;
  // Render the literal source, not a Markdown projection that could hide parts of it.
  const lines = (text ?? "").split(/\r?\n/).map((line) => replaceControlCharacters(line.replaceAll("\t", "    ")));
  const widget = "pi-stage-preview";
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve) => {
    ctx.ui.setWidget(widget, (tui, theme) => {
      let offset = 0, last = 0, page = 1, selected = 0, widthCache = 0;
      let wrapped: string[] = [], contextLines: string[] = [], helpLines: string[] = [], actionLines: string[][] = [];
      let shown = false, disposed = false;
      let copyStatus = "";
      const actions = [...options.actions, ...(copyText ? [{ label: "Скопировать итог", value: undefined }] : [])];
      const abort = () => done();
      function done(choice?: T) {
        if (disposed) return;
        resolve(choice);
        ctx.ui.setWidget(widget, undefined);
      }
      async function copy() {
        if (!copyText || text === undefined || copyStatus === "Копирую…") return;
        copyStatus = "Копирую…";
        tui.requestRender();
        try {
          await copyText(text);
          copyStatus = "Итог скопирован";
        } catch {
          copyStatus = "Буфер обмена недоступен";
        }
        if (!disposed) tui.requestRender();
      }
      const unsubscribe = ctx.ui.onTerminalInput((data) => {
        if (isKeyRelease(data)) return { consume: true };
        const key = (name: Parameters<typeof matchesKey>[1]) => matchesKey(data, name);
        if (key("escape") || key("ctrl+c")) done();
        else if (shown) {
          if (key("enter")) {
            const { value } = actions[selected];
            if (value === undefined) void copy();
            else done(value);
          } else if (key("up") || key("shift+tab")) selected = Math.max(0, selected - 1);
          else if (key("down") || key("tab")) selected = Math.min(actions.length - 1, selected + 1);
          else if (key("pageUp")) offset -= page;
          else if (key("pageDown")) offset += page;
          else if (key("home")) offset = 0;
          else if (key("end")) offset = last;
          offset = Math.min(last, Math.max(0, offset));
          tui.requestRender();
        }
        // Keep the editor visible, but do not edit or submit its draft during preview.
        return { consume: true };
      });
      signal?.addEventListener("abort", abort, { once: true });
      const previousFocus = canReadFocus(tui) ? tui.getFocusedComponent() : undefined;
      const component = {
        capturesViewportInput: true,
        render(width: number) {
          shown = width >= 24 && tui.terminal.rows >= 13;
          if (!shown) return [truncateToWidth(resizeHelp, width)];
          const inner = width - 4;
          if (widthCache !== width) {
            wrapped = lines.flatMap((line) => wrapTextWithAnsi(line, inner));
            contextLines = notes.flatMap((line) => wrapTextWithAnsi(line, inner));
            helpLines = wrapTextWithAnsi(navigationHelp, inner);
            actionLines = actions.map(({ label }) => wrapTextWithAnsi(label, inner - 2));
            widthCache = width;
          }
          const hasContext = hasText || contextLines.length > 0;
          const status = copyStatus || warning;
          const chrome = 2 + Number(hasText) + Number(hasContext) + helpLines.length +
            contextLines.length + actionLines.reduce((sum, lines) => sum + lines.length, 0);
          shown = chrome + Number(hasText) + Number(!!(warning || copyText)) <= tui.terminal.rows - 3;
          if (!shown) return [truncateToWidth(resizeHelp, width)];
          page = Math.max(1, Math.floor(tui.terminal.rows * 0.6) + 1 - chrome - Number(!!status));
          last = Math.max(0, wrapped.length - page);
          offset = Math.min(offset, last);
          const border = (s: string) => theme.fg("borderAccent", s);
          const row = (s: string) => {
            const clipped = truncateToWidth(s, inner, "");
            return `${border("│")} ${clipped}${" ".repeat(inner - visibleWidth(clipped))} ${border("│")}`;
          };
          const heading = truncateToWidth(title, width - 5);
          return [
            border(`┌─ ${heading} ${"─".repeat(width - visibleWidth(heading) - 5)}┐`),
            ...(hasText ? wrapped.slice(offset, offset + page).map(row) : []),
            ...contextLines.map((line) => row(theme.fg("dim", line))),
            ...(hasText ? [row(theme.fg("dim", `PgUp/PgDn: ${offset + 1}–${Math.min(offset + page, wrapped.length)} / ${wrapped.length}`))] : []),
            ...(hasContext ? [border(`├${"─".repeat(width - 2)}┤`)] : []),
            ...actionLines.flatMap((lines, i) => lines.map((line, j) => {
              const selectedLine = `${selected === i && j === 0 ? "› " : "  "}${line}`;
              return row(selected === i ? theme.fg("accent", selectedLine) : selectedLine);
            })),
            ...(status ? [row(theme.fg(warning ? "warning" : "dim", status))] : []),
            ...helpLines.map((line) => row(theme.fg("dim", line))),
            border(`└${"─".repeat(width - 2)}┘`),
          ];
        },
        invalidate() { widthCache = 0; },
        dispose() {
          disposed = true;
          if (previousFocus !== undefined && canReadFocus(tui) && tui.getFocusedComponent() === component) {
            tui.setFocus(previousFocus);
          }
          unsubscribe();
          signal?.removeEventListener("abort", abort);
          resolve(undefined);
        },
      };
      // Without a restorable focus target, only use the raw terminal input listener.
      if (previousFocus !== undefined) tui.setFocus(component);
      return component;
    });
  });
}

export async function preview(ctx: ExtensionContext, text: string, target: string, sendLabel: string, blockedReason: string | undefined, signal: AbortSignal, copyText = copyToClipboard) {
  return await showPreview(ctx, {
    title: "Итог", text, notes: [`Получатель: ${target}`], warning: blockedReason, copyText,
    actions: [
      { value: "back", label: "Вернуться к этапу" },
      ...(!blockedReason ? [{ value: "send", label: sendLabel }] : []),
    ],
  }, signal) === "send";
}
