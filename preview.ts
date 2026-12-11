import { copyToClipboard, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, isKeyRelease, matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

// Pi 1.9.0 has this method on its renderers, but not on the public widget TUI type.
function canReadFocus(tui: TUI): tui is TUI & { getFocusedComponent(): Component | null } {
  return "getFocusedComponent" in tui && typeof tui.getFocusedComponent === "function";
}

export function preview(ctx: ExtensionContext, text: string, target: string, sendLabel: string, blockedReason: string | undefined, signal: AbortSignal, copyText = copyToClipboard) {
  // Render the literal source, not a Markdown projection that could hide parts of it.
  const lines = text.split(/\r?\n/).map((line) => replaceControlCharacters(line.replaceAll("\t", "    ")));
  const widget = "pi-stage-preview";
  const canSend = !blockedReason;
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    ctx.ui.setWidget(widget, (tui, theme) => {
      let offset = 0, last = 0, page = 1, selected = 0, widthCache = 0;
      let wrapped: string[] = [];
      let shown = false, disposed = false;
      let copyStatus = "";
      const actions = ["Вернуться к этапу", ...(canSend ? [sendLabel] : []), "Скопировать итог"];
      const abort = () => done(false);
      function done(send: boolean) {
        if (disposed) return;
        resolve(send);
        ctx.ui.setWidget(widget, undefined);
      }
      async function copy() {
        if (copyStatus === "Копирую…") return;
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
        if (key("escape") || key("ctrl+c")) done(false);
        else if (shown) {
          if (key("enter")) {
            if (actions[selected] === "Скопировать итог") void copy();
            else done(canSend && selected === 1);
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
      signal.addEventListener("abort", abort, { once: true });
      const previousFocus = canReadFocus(tui) ? tui.getFocusedComponent() : undefined;
      const component = {
        capturesViewportInput: true,
        render(width: number) {
          shown = width >= 24 && tui.terminal.rows >= 13;
          if (!shown) return [truncateToWidth("Увеличьте окно · Esc", width)];
          const inner = width - 4;
          if (widthCache !== width) {
            wrapped = lines.flatMap((line) => wrapTextWithAnsi(line, inner));
            widthCache = width;
          }
          page = Math.max(1, Math.floor(tui.terminal.rows * 0.6) - 8);
          last = Math.max(0, wrapped.length - page);
          offset = Math.min(offset, last);
          const border = (s: string) => theme.fg("borderAccent", s);
          const row = (s: string) => {
            const clipped = truncateToWidth(s, inner, "");
            return `${border("│")} ${clipped}${" ".repeat(inner - visibleWidth(clipped))} ${border("│")}`;
          };
          return [
            border(`┌─ Итог ${"─".repeat(width - 9)}┐`),
            ...wrapped.slice(offset, offset + page).map(row),
            row(theme.fg("dim", `Получатель: ${target}`)),
            row(theme.fg("dim", `PgUp/PgDn: ${offset + 1}–${Math.min(offset + page, wrapped.length)} / ${wrapped.length}`)),
            border(`├${"─".repeat(width - 2)}┤`),
            ...actions.map((action, i) => row(selected === i ? theme.fg("accent", `› ${action}`) : `  ${action}`)),
            row(theme.fg(!canSend ? "warning" : "dim", copyStatus || blockedReason || "↑↓ выбор · Enter · Esc")),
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
          signal.removeEventListener("abort", abort);
          resolve(false);
        },
      };
      // Without a restorable focus target, only use the raw terminal input listener.
      if (previousFocus !== undefined) tui.setFocus(component);
      return component;
    });
  });
}
