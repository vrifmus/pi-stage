import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { validStageName, type Launcher, type LaunchRequest } from "./zellij.ts";

const labels = {
  declined: "Не начинать",
  here: "Принять план и выполнить здесь",
  separate: "Принять план и открыть отдельный чат",
} as const;
type Choice = keyof typeof labels;
const statuses = ["here", "opened", "declined", "cancelled", "unavailable", "failed"] as const;

function choosePlan(ctx: ExtensionContext, { name, task }: LaunchRequest, unavailable: string | undefined, signal?: AbortSignal) {
  const choices: Choice[] = ["declined", "here", ...(unavailable ? [] : ["separate"] as const)];
  const info = unavailable ? `Связанный запуск недоступен: ${unavailable}`
    : "Отдельный чат откроется в Zellij после выбора размещения и фокуса. Передачу итога вы подтвердите отдельно.";
  const plan = [`План этапа: ${name.trim()}`, ...task.split(/\r?\n/), "", info];
  return ctx.ui.custom<Choice | undefined>((tui, theme, keys, done) => {
    let selected = 0, offset = 0, page = 1, last = 0, shown = false;
    const abort = () => done(undefined);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    return {
      render(width) {
        shown = width >= 32 && tui.terminal.rows >= 16;
        if (!shown) return [truncateToWidth("Увеличьте окно · Esc", width)];
        const lines = plan.flatMap((line) => wrapTextWithAnsi(line.replaceAll("\t", "    "), width));
        const menu = choices.flatMap((choice, i) => wrapTextWithAnsi(`${i === selected ? "› " : "  "}${labels[choice]}`, width)
          .map((line) => i === selected ? theme.fg("accent", line) : line));
        page = Math.max(1, Math.floor(tui.terminal.rows * 0.7) - menu.length - 2);
        last = Math.max(0, lines.length - page);
        offset = Math.min(offset, last);
        return [
          ...lines.slice(offset, offset + page),
          ...(offset === last ? menu : []),
          truncateToWidth(theme.fg("dim", last ? `PgUp/PgDn · ${offset + 1}–${Math.min(offset + page, lines.length)}/${lines.length} · ↑↓ Enter Esc` : "↑↓ выбор · Enter · Esc"), width),
        ];
      },
      invalidate() {},
      handleInput(data) {
        if (isKeyRelease(data)) return;
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) return abort();
        if (!shown) return;
        if (matchesKey(data, "pageUp")) offset = Math.max(0, offset - page);
        else if (matchesKey(data, "pageDown")) offset = Math.min(last, offset + page);
        else if (offset === last) {
          if (keys.matches(data, "tui.select.confirm")) return done(choices[selected]);
          if (keys.matches(data, "tui.select.up")) selected = Math.max(0, selected - 1);
          if (keys.matches(data, "tui.select.down")) selected = Math.min(choices.length - 1, selected + 1);
        }
        tui.requestRender();
      },
      dispose() { signal?.removeEventListener("abort", abort); },
    };
  }, { blocked: { kind: "permission", message: "Согласование плана этапа" } });
}

export function installPlan(pi: ExtensionAPI, launcher: Launcher) {
  pi.registerTool({
    name: "stage_plan",
    label: "Согласовать план и выбрать чат",
    description: "Для явно обсуждаемого этапа: показать полное задание до выбора, получить согласие на работу здесь или сразу перейти к размещению отдельной панели. Не использовать для обычных задач.",
    promptGuidelines: [
      "Если пользователь хочет работать по этапам, перед stage_plan прочитай stage-workflow и адаптер Pi. Вызови только stage_plan вместо двух вопросов о новом плане и чате. Если тот же план и чат уже явно согласованы словами, не вызывай stage_plan: продолжи здесь или используй stage_open для согласованного связанного запуска.",
      "После stage_plan только here разрешает работу в текущем чате; opened означает, что работу уже получил отдельный чат. При отказе, отмене или сбое не начинай работу, не повторяй запуск и не переходи на ручной перенос без нового решения пользователя.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "Короткое нейтральное имя этапа", maxLength: 60 }),
      task: Type.String({ description: "Полный план и самодостаточное задание по шаблону stage-workflow: цель и результат, границы, исходные данные, проверки и условия завершения. Пользователь увидит этот текст до выбора; при отдельном запуске он же будет заданием." }),
    }),
    outputSchema: Type.Object({ status: Type.Union(statuses.map((status) => Type.Literal(status))) }),
    executionMode: "sequential",
    async execute(_callId, request, signal, _onUpdate, ctx) {
      const report = (status: typeof statuses[number], text: string) => {
        const outcome = { status };
        return { content: [{ type: "text" as const, text }], details: outcome, structuredContent: outcome };
      };
      const cancelled = () => report("cancelled", "Выбор отменён. Не начинай работу и не меняй режим без нового решения пользователя.");
      if (signal?.aborted) return cancelled();
      if (ctx.mode !== "tui" || !ctx.hasUI) return report("unavailable", "Интерактивного меню Pi нет. Покажи план в чате и дождись явного согласования плана и доступного режима; ничего не запущено.");
      if (!validStageName(request.name) || !request.task.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(request.task.replace(/\r\n|\n|\t/g, ""))) {
        return report("failed", "Нужны короткое имя и полный текст плана без управляющих символов.");
      }
      const reason = await launcher.unavailable(ctx, signal);
      if (signal?.aborted) return cancelled();
      let choice: Choice | undefined;
      try { choice = await choosePlan(ctx, request, reason, signal); }
      catch { return report("unavailable", "Не удалось показать меню. План и чат не согласованы."); }
      if (signal?.aborted || !choice) return cancelled();
      if (choice === "declined") return report("declined", "Пользователь отказался начинать этап. Ничего не открыто.");
      if (choice === "here") return report("here", "Пользователь принял показанный план для текущего чата. Выполни его здесь, не открывая панель.");
      if (choice !== "separate" || reason) return cancelled();
      const result = await launcher.open(request, ctx, signal);
      return { ...result, structuredContent: result.details };
    },
  });
}
