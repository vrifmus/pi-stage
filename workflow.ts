import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Delivery } from "./delivery.ts";
import { digest, isWritten } from "./session-history.ts";
import { preview } from "./preview.ts";

const acceptedType = "pi-stage/accepted-v1";
const readyTool = "stage_ready";
const approvalHint = "Сначала дождитесь вопроса «Можно завершить этап?», затем ответьте «Да», «Заверши этап» или введите /stage-finish.";
const finishInput = "/stage-finish";

type Session = {
  ctx: ExtensionContext;
  id: string;
  target: string;
  delivery: Delivery;
  afterAck?: () => Promise<void>;
  sending: boolean;
  lifetime: AbortController;
  commandApproval?: string;
  approval?: { text: string; afterId: string };
  ready?: { userId: string; callEntryId: string; callId: string };
};

const isConversation = (entry: SessionEntry) =>
  (entry.type === "message" && entry.message.role !== "system") || entry.type === "custom_message" || entry.type === "branch_summary";
const transcript = (ctx: ExtensionContext) => ctx.sessionManager.getBranch().filter(isConversation);

function latestConversation(ctx: ExtensionContext): SessionEntry | undefined {
  const entry = ctx.sessionManager.getBranch().findLast(isConversation);
  // Revisiting a branch must not revive its acceptance after newer conversation.
  if (entry?.id === ctx.sessionManager.getEntries().findLast(isConversation)?.id) return entry;
}

function approvalQuestion(ctx: ExtensionContext): SessionEntry | undefined {
  const entry = latestConversation(ctx);
  if (finalText(entry)?.trimEnd().split(/\r?\n/).at(-1)?.trim() === "Можно завершить этап?") return entry;
}

function finalText(entry: SessionEntry | undefined): string | undefined {
  if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "stop" ||
      entry.message.content.some((part) => part.type === "toolCall")) return;
  const text = entry.message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
  return text.trim() ? text : undefined;
}

function userText(entry: SessionEntry | undefined): string | undefined {
  if (entry?.type !== "message" || entry.message.role !== "user") return;
  const content = entry.message.content;
  if (typeof content === "string") return content.trim();
  if (content.length === 1 && content[0]?.type === "text") return content[0].text.trim();
}

type Acceptance = { stageId: string; sourceId: string; replyId: string; hash: string };
function currentAcceptance(ctx: ExtensionContext): SessionEntry | undefined {
  const replyId = latestConversation(ctx)?.id;
  if (replyId) return ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom" &&
    entry.customType === acceptedType && (entry.data as Partial<Acceptance> | undefined)?.replyId === replyId);
}

function acceptedText(ctx: ExtensionContext, s: Session, entry: SessionEntry): string | undefined {
  if (entry.type !== "custom" || !isWritten(ctx, entry)) return;
  const data = entry.data as Partial<Acceptance> | undefined;
  if (data?.stageId !== s.id || data.sourceId !== s.target || typeof data.replyId !== "string") return;
  const reply = ctx.sessionManager.getEntry(data.replyId);
  const text = finalText(reply);
  if (reply && text && digest(text) === data.hash && isWritten(ctx, reply)) return text;
}

export function hasResult(ctx: ExtensionContext, target: string): boolean {
  const entry = currentAcceptance(ctx);
  const data = entry?.type === "custom" ? entry.data as Partial<Acceptance> | undefined : undefined;
  return data?.stageId === ctx.sessionManager.getSessionId() && data.sourceId === target;
}

export function installWorkflow(pi: ExtensionAPI) {
  let active: Session | undefined;

  pi.on("input", (event, ctx) => {
    const s = active;
    if (!s) return;
    const commandApproval = s.commandApproval;
    s.commandApproval = undefined;
    s.approval = undefined;
    s.ready = undefined;
    if (event.streamingBehavior || event.images?.length || !ctx.isIdle()) return;
    const text = event.text.trim();
    const question = approvalQuestion(ctx);
    if (!question) return;
    const explicit = event.source === "interactive" && /^(?:заверши этап|да)[.!]?$/iu.test(text);
    const command = event.source === "extension" && text === finishInput && commandApproval === question.id;
    if (explicit || command) s.approval = { text, afterId: question.id };
  });

  function registerReadyTool() {
    pi.registerTool({
      name: readyTool,
      label: "Готовность итога этапа",
      description: "Только после явной приёмки пользователем: привязать следующий отдельный итог к этому ходу. После полного ответа предпросмотр откроется автоматически; инструмент ничего не отправляет.",
      parameters: Type.Object({}),
      promptGuidelines: [
        "На этапе покажи результат и спроси отдельной строкой «Можно завершить этап?». Только после ответа «Заверши этап», «Да» или /stage-finish на этот вопрос вызови stage_ready единственным инструментом, без текста до вызова. Сразу после успешного stage_ready выдай отдельным ответом полный итог. Предпросмотр откроется автоматически; решение о передаче принимает пользователь.",
      ],
      async execute(callId, _params, signal, _onUpdate, ctx) {
        const s = active;
        const branch = transcript(ctx);
        const before = branch.at(-3), user = branch.at(-2), callEntry = branch.at(-1);
        const calls = callEntry?.type === "message" && callEntry.message.role === "assistant" && callEntry.message.stopReason === "toolUse"
          ? callEntry.message.content.filter((part) => part.type === "toolCall") : [];
        const approval = s?.approval;
        if (!s || !approval || signal?.aborted || before?.id !== approval.afterId ||
            !user || userText(user) !== approval.text ||
            !callEntry || calls.length !== 1 || calls[0].name !== readyTool || calls[0].id !== callId) {
          throw new Error(approvalHint);
        }
        s.approval = undefined;
        s.ready = { userId: user.id, callEntryId: callEntry.id, callId };
        return { content: [{ type: "text", text: "Теперь напиши отдельным ответом полный самодостаточный итог без вызовов инструментов." }], details: undefined };
      },
    });
  }

  pi.on("agent_settled", (event, ctx) => {
    const s = active;
    if (!s) return;
    const ready = s.ready;
    s.approval = undefined;
    s.ready = undefined;
    if (!ready || event.aborted) return;
    const [user, call, result, reply] = transcript(ctx).slice(-4);
    if (user?.id !== ready.userId || call?.id !== ready.callEntryId ||
        result?.type !== "message" || result.message.role !== "toolResult" || result.message.isError ||
        result.message.toolName !== readyTool || result.message.toolCallId !== ready.callId) return;
    const text = finalText(reply);
    if (!reply || !text || !isWritten(ctx, reply)) return;
    // Pin the completed reply, not the latest assistant message at preview time.
    pi.appendEntry(acceptedType, { stageId: s.id, sourceId: s.target, replyId: reply.id, hash: digest(text) } satisfies Acceptance);
    // Do not block Pi's settle notification on the user's preview choice.
    if (ctx.mode === "tui") void openPreview(s).catch(() => {
      if (active === s) ctx.ui.notify("pi-stage: не удалось открыть предпросмотр или завершить передачу.", "error");
    });
  });

  pi.registerCommand("stage-finish", {
    description: "Принять этап после запроса приёмки или повторно открыть актуальный итог",
    handler: async (_args, ctx) => {
      const s = active;
      if (!s?.target || ctx.mode !== "tui") return ctx.ui.notify("pi-stage: откройте интерактивную сессию этапа с привязкой к источнику.", "warning");
      if (s.sending || s.commandApproval) return;
      if (!ctx.isIdle()) return ctx.ui.notify("pi-stage: дождитесь окончания ответа.", "warning");
      if (currentAcceptance(ctx)) return openPreview(s);
      const question = approvalQuestion(ctx);
      if (!question) return ctx.ui.notify(approvalHint, "warning");
      s.commandApproval = question.id;
      pi.sendUserMessage(finishInput);
    },
  });

  async function openPreview(s: Session) {
    if (active !== s || s.sending) return;
    const ctx = s.ctx;
    const accepted = currentAcceptance(ctx);
    if (!accepted) return;
    s.sending = true;
    try {
      const text = acceptedText(ctx, s, accepted);
      if (!text) return ctx.ui.notify("pi-stage: не удалось проверить утверждённый ответ; отправка заблокирована.", "error");
      const outgoing = s.delivery.prepare(text);
      if (!await preview(ctx, text, s.target, outgoing.retry ? "Повторить отправку" : "Передать итог", outgoing.blocked, s.lifetime.signal) || active !== s) return;
      if (!ctx.isIdle() || currentAcceptance(ctx)?.id !== accepted.id) {
        return ctx.ui.notify("Приёмка больше не актуальна. Итог не отправлен.", "warning");
      }
      const result = await outgoing.send();
      if (active !== s) return;
      switch (result) {
        case "cancelled": return;
        case "no-session": return ctx.ui.notify("pi-stage: откройте сохраняемую сессию этапа с историей.", "error");
        case "unavailable": return ctx.ui.notify("Исходная сессия недоступна. Если переписка не изменится, /stage-finish снова откроет итог.", "warning");
        case "no-binding": return ctx.ui.notify("pi-stage: привязка этапа не подтверждена в его истории; итог не отправлен.", "error");
        case "not-saved": return ctx.ui.notify("pi-stage: не удалось сохранить согласованный текст; отправка не выполнена.", "error");
        case "unconfirmed": return ctx.ui.notify("Нет подтверждения записи. Если переписка не изменится, /stage-finish снова откроет итог.", "warning");
        case "recorded":
          ctx.ui.notify("Исходная сессия подтвердила запись итога.", "info");
          if (ctx.isIdle() && currentAcceptance(ctx)?.id === accepted.id) await s.afterAck?.();
      }
    } finally {
      s.sending = false;
    }
  }

  return {
    start(ctx: ExtensionContext, id: string, target: string, delivery: Delivery, afterAck?: () => Promise<void>) {
      active = { ctx, id, target, delivery, afterAck, sending: false, lifetime: new AbortController() };
      registerReadyTool();
    },
    stop() {
      const old = active;
      active = undefined;
      old?.lifetime.abort();
    },
  };
}
