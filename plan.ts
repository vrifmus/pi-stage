import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { showPreview } from "./preview.ts";
import { validStageName, type Launcher, type LaunchRequest } from "./zellij.ts";

const statuses = ["here", "opened", "declined", "cancelled", "unavailable", "failed"] as const;
type Status = typeof statuses[number];
type Choice = "discuss" | "here" | "separate";
type Draft = { request: LaunchRequest; afterId: string | undefined };
const hasTui = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
const discussionId = (ctx: ExtensionContext) => ctx.sessionManager.getBranch().findLast((entry) =>
  entry.type === "custom_message" || entry.type === "branch_summary" ||
  (entry.type === "message" && entry.message.role === "user"))?.id;

function report(status: Status, text?: string) {
  const outcome = { status };
  return {
    content: text ? [{ type: "text" as const, text }] : [],
    details: outcome, structuredContent: outcome, terminate: status === "cancelled" || status === "declined",
  };
}

export function installPlan(pi: ExtensionAPI, launcher: Launcher) {
  let draft: Draft | undefined;
  let busy = false;
  const lifetime = new AbortController();
  pi.on("session_shutdown", () => {
    draft = undefined;
    lifetime.abort();
  });

  async function review(current: Draft, ctx: ExtensionContext, signal: AbortSignal) {
    if (busy || signal.aborted) return report("cancelled");
    busy = true;
    try {
      const reason = await launcher.unavailable(ctx, signal);
      if (signal.aborted) return report("cancelled");
      const afterId = discussionId(ctx);
      const { name, task } = current.request;
      let choice: Choice | undefined;
      try {
        choice = await showPreview<Choice>(ctx, {
          title: "План этапа",
          text: `${name.trim()}\n\n${task}`,
          notes: reason ? [`Связанный запуск недоступен: ${reason}`] : [],
          warning: afterId === current.afterId ? undefined : "Предыдущий план · переписка изменилась",
          actions: [
            { value: "discuss", label: "Продолжить обсуждение" },
            { value: "here", label: "Выполнить здесь" },
            ...(!reason ? [{ value: "separate" as const, label: "Открыть отдельный чат" }] : []),
          ],
        }, signal);
      } catch {
        return report("unavailable", "Не удалось показать предпросмотр. План и чат не согласованы.");
      }
      if (signal.aborted || !choice) return report("cancelled");
      if (choice === "discuss") {
        ctx.ui.notify("/stage-start снова откроет план. Чтобы его обновить, опишите изменения ассистенту.", "info");
        return report("declined");
      }
      if (afterId !== discussionId(ctx)) return report("unavailable", "Переписка изменилась во время просмотра. Снова откройте план через /stage-start.");
      if (choice === "here") {
        draft = undefined;
        return report("here", "Пользователь принял показанный план для текущего чата. Выполни его здесь, не открывая панель.");
      }
      if (reason) return report("cancelled");
      const result = await launcher.open(current.request, ctx, signal);
      if (result.details.status === "cancelled") return report("cancelled");
      if (result.details.status === "opened") draft = undefined;
      return { ...result, structuredContent: result.details };
    } finally {
      busy = false;
    }
  }

  pi.registerCommand("stage-start", {
    description: "Повторно открыть предпросмотр последнего плана этапа",
    handler: async (_args, ctx) => {
      if (!hasTui(ctx)) return ctx.ui.notify("Для предпросмотра плана нужен интерактивный Pi с TUI.", "warning");
      if (busy || !ctx.isIdle()) return ctx.ui.notify("Дождитесь окончания ответа или закройте открытое меню.", "warning");
      const current = draft;
      if (!current) return ctx.ui.notify("Нет черновика этапа. Попросите ассистента предложить план.", "info");
      const result = await review(current, ctx, lifetime.signal);
      if (lifetime.signal.aborted) return;
      if (result.details.status === "here") {
        const { name, task } = current.request;
        pi.sendUserMessage(`Я принял показанный план «${name.trim()}» для работы в текущем чате. Выполни только этот план без нового согласования и без открытия отдельной панели.\n\n${task}`);
      } else if (result.details.status !== "cancelled" && result.details.status !== "declined") {
        const text = result.content[0]?.text;
        if (text) ctx.ui.notify(text, result.details.status === "opened" ? "info" : "warning");
      }
    },
  });

  pi.registerTool({
    name: "stage_plan",
    label: "Согласовать план и выбрать чат",
    description: "Для явно обсуждаемого этапа: показать полное задание до выбора, получить согласие на работу здесь или сразу перейти к размещению отдельной панели. Не использовать для обычных задач.",
    promptGuidelines: [
      "Если пользователь хочет работать по этапам, перед stage_plan прочитай stage-workflow и адаптер Pi. Вызови только stage_plan вместо двух вопросов о новом плане и чате. Если тот же план и чат уже явно согласованы словами, не вызывай stage_plan: продолжи здесь или используй stage_open для согласованного связанного запуска.",
      "После stage_plan только here разрешает работу в текущем чате; opened означает, что работу уже получил отдельный чат. При отказе, отмене или сбое не начинай работу, не повторяй запуск и не переходи на ручной перенос без нового решения пользователя. При отмене или выборе «Продолжить обсуждение» не добавляй ответ в чат.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "Короткое нейтральное имя этапа", maxLength: 60 }),
      task: Type.String({ description: "Полный план и самодостаточное задание по шаблону stage-workflow: цель и результат, границы, исходные данные, проверки и условия завершения. Пользователь увидит этот текст до выбора; при отдельном запуске он же будет заданием." }),
    }),
    outputSchema: Type.Object({ status: Type.Union(statuses.map((status) => Type.Literal(status))) }),
    executionMode: "sequential",
    async execute(_callId, request, signal, _onUpdate, ctx) {
      const reviewSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      if (reviewSignal.aborted || busy) return report("cancelled");
      if (!hasTui(ctx)) return report("unavailable", "Интерактивного меню Pi нет. Покажи план в чате и дождись явного согласования плана и доступного режима; ничего не запущено.");
      if (!validStageName(request.name) || !request.task.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(request.task.replace(/\r\n|\n|\t/g, ""))) {
        return report("failed", "Нужны короткое имя и полный текст плана без управляющих символов.");
      }
      draft = { request, afterId: discussionId(ctx) };
      return review(draft, ctx, reviewSignal);
    },
  });
}
