import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { IntercomExtensionChannel, IntercomExtensionEvent, IntercomExtensionRegistration } from "pi-intercom/extension-api.ts";
import { Type } from "typebox";
import { preview } from "./preview.ts";
import { installProgress } from "./progress.ts";
import { closeAfterAck, installLauncher, ownedPane } from "./zellij.ts";

// Type-only dependency: Pi loads Intercom as its own extension, not as our module.
const registerEvent = "intercom:extension-register";
const messageType = "pi-stage/result-v1";
const frozenType = "pi-stage/confirmed-v1";
const acceptedType = "pi-stage/accepted-v1";
const readyTool = "stage_ready";
const launchKey = Symbol.for("inlay/pi-stage/launch-session");
const processBinding = globalThis as typeof globalThis & { [launchKey]?: string };
const approvalHint = "Сначала дождитесь вопроса «Можно завершить этап?», затем ответьте «Да», «Заверши этап» или введите /stage-finish.";
const finishInput = "/stage-finish";
const ackTimeoutMs = 5000;
const payloadLimit = 16 * 1024;
const isId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const digest = (text: string) => createHash("sha256").update(JSON.stringify(text)).digest("hex");
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8") <= payloadLimit;

type Key = { stageId: string; sourceId: string; hash: string };
type Result = Key & { kind: "result"; text: string };
type Ack = Key & { kind: "ack" };
type Session = {
  ctx: ExtensionContext;
  id: string;
  target: string;
  channel?: IntercomExtensionChannel;
  sending: boolean;
  dropAck: boolean;
  lifetime: AbortController;
  pane?: ReturnType<typeof ownedPane>;
  commandApproval?: string;
  approval?: { text: string; afterId: string };
  ready?: { userId: string; callEntryId: string; callId: string };
  pending?: { key: Key; resolve: (received: boolean) => void };
};

const sameKey = (a: Key, b: Partial<Key>) => a.stageId === b.stageId && a.sourceId === b.sourceId && a.hash === b.hash;
function isResult(value: unknown): value is Result {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<Result>;
  return r.kind === "result" && isId(r.stageId) && isId(r.sourceId) && typeof r.text === "string" && !!r.text.trim() && fits(r) && r.hash === digest(r.text);
}

function sessionFile(ctx: ExtensionContext): string | undefined {
  const path = ctx.sessionManager.getSessionFile();
  return path && existsSync(path) ? path : undefined;
}

function sessionLines(ctx: ExtensionContext): string[] {
  const path = sessionFile(ctx);
  if (!path) return [];
  try {
    return readFileSync(path, "utf8").split(/\r?\n/);
  } catch {
    return [];
  }
}

function isWritten(ctx: ExtensionContext, entry: SessionEntry): boolean {
  // Pi buffers entries in a new session until its first user/assistant message.
  // Check disk, not just the in-memory session tree or a transport receipt.
  return sessionLines(ctx).includes(JSON.stringify(entry));
}

function recordedStages(ctx: ExtensionContext, sourceId: string): Set<string> {
  const completed = new Set<string>();
  let lines: Set<string> | undefined;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom_message" || entry.customType !== messageType) continue;
    const details = entry.details as Partial<Key> | undefined;
    const result = { ...details, kind: "result", text: entry.content };
    if (!isResult(result) || result.sourceId !== sourceId || result.stageId === sourceId) continue;
    if ((lines ??= new Set(sessionLines(ctx))).has(JSON.stringify(entry))) completed.add(result.stageId);
  }
  return completed;
}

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
const custom = (ctx: ExtensionContext, type: string) => ctx.sessionManager.getEntries().find((entry) => entry.type === "custom" && entry.customType === type);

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

type Acceptance = Key & { replyId: string };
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

export default function (pi: ExtensionAPI) {
  const target = process.env.PI_STAGE_SOURCE_ID?.trim() || "";
  const isBound = (id: string) => !target || processBinding[launchKey] === id;
  let active: Session | undefined;

  function receive(s: Session, event: Extract<IntercomExtensionEvent, { type: "message" }>) {
    const result = event.payload;
    if (event.owner?.sessionId !== s.id || !isResult(result) || result.sourceId !== s.id || result.stageId !== event.fromSessionId || result.stageId === s.id) return;
    if (!sessionFile(s.ctx)) return;
    const key: Key = { stageId: result.stageId, sourceId: result.sourceId, hash: result.hash };
    const find = () => s.ctx.sessionManager.getEntries().find((entry) => entry.type === "custom_message" && entry.customType === messageType && (entry.details as Partial<Key> | undefined)?.stageId === key.stageId);
    let entry = find();
    const first = !entry;
    if (first) {
      if (!s.ctx.isIdle()) return; // No steering/follow-up, and no ACK for a queued write.
      pi.sendMessage({ customType: messageType, content: result.text, display: true, details: key }, { triggerTurn: false });
      entry = find();
    }
    if (entry?.type !== "custom_message" || !entry.details || !sameKey(key, entry.details as Key) || entry.content !== result.text || !isWritten(s.ctx, entry)) return;
    markRecorded(key.sourceId, key.stageId);
    if (first && s.dropAck) {
      s.dropAck = false; // Fault injection, only after proof of the first write.
      return;
    }
    const ack: Ack = { ...key, kind: "ack" };
    try {
      s.channel?.publish(ack, { audience: "capable", ownerOnly: true });
    } catch {
      // A retry can prove the same write again after re-connection.
    }
  }

  pi.on("session_start", (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    if (!isId(id) || (target && (!isId(target) || target === id))) {
      ctx.ui.notify("pi-stage: требуется корректный ID другой исходной сессии Pi.", "error");
      return;
    }
    if (target && event.reason === "startup") {
      processBinding[launchKey] = id;
      // Preserve native names (including --name) and deliberate clears.
      if (!ctx.sessionManager.getEntries().some((entry) => entry.type === "session_info")) {
        pi.setSessionName(process.env.PI_STAGE_NAME?.trim() || "Этап");
      }
    }
    // Keep the link across reloads, but never attach it to a different chat.
    if (!isBound(id)) return;
    const s: Session = {
      ctx, id, target, sending: false, lifetime: new AbortController(),
      dropAck: process.env.PI_STAGE_TEST_DROP_FIRST_ACK === "1",
      pane: event.reason === "startup" || event.reason === "reload" ? ownedPane(id, target) : undefined,
    };
    active = s;
    pi.events.emit(registerEvent, {
      namespace: `inlay/pi-stage/v1/${target || id}`,
      ownerEligible: !target,
      onReady: (channel) => { if (active === s) s.channel = channel; },
      onEvent: (event) => {
        if (active !== s || event.type !== "message") return;
        if (!target) return receive(s, event);
        const ack = event.payload as Partial<Ack> | undefined;
        if (s.pending && ack?.kind === "ack" && event.fromSessionId === target && event.owner?.sessionId === target && sameKey(s.pending.key, ack)) s.pending.resolve(true);
      },
    } satisfies IntercomExtensionRegistration);
  });

  pi.on("session_shutdown", () => {
    const old = active;
    active = undefined;
    old?.lifetime.abort();
    old?.pending?.resolve(false);
    old?.channel?.unregister();
  });

  if (target) {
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
  }

  if (!target) installLauncher(pi, (ctx) => active?.id === ctx.sessionManager.getSessionId() && !!sessionFile(ctx));

  pi.registerCommand("stage-id", {
    description: "Показать ID текущей сессии для pi-stage",
    handler: async (_args, ctx) => { ctx.ui.notify(ctx.sessionManager.getSessionId(), "info"); },
  });

  pi.registerCommand("stage-finish", {
    description: "Принять этап после запроса приёмки или повторно открыть актуальный итог",
    handler: async (_args, ctx) => {
      const s = active;
      if (!s?.target || ctx.mode !== "tui") return ctx.ui.notify("pi-stage: откройте интерактивную сессию этапа с PI_STAGE_SOURCE_ID.", "warning");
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
      const saved = custom(ctx, frozenType);
      const data = saved?.type === "custom" ? saved.data : undefined;
      const result: Result = { kind: "result", stageId: s.id, sourceId: s.target, text, hash: digest(text) };
      const blocked = saved && (!isResult(data) || !sameKey(result, data) || data.text !== text || !isWritten(ctx, saved))
        ? "Уже закреплён другой исходящий текст; доступно копирование."
        : !fits(result) ? "Лимит 16 КиБ" : undefined;
      if (!await preview(ctx, text, s.target, saved ? "Повторить отправку" : "Передать итог", blocked, s.lifetime.signal) || active !== s) return;
      if (!ctx.isIdle() || currentAcceptance(ctx)?.id !== accepted.id) {
        return ctx.ui.notify("Приёмка больше не актуальна. Итог не отправлен.", "warning");
      }
      if (!sessionFile(ctx)) return ctx.ui.notify("pi-stage: откройте сохраняемую сессию этапа с историей.", "error");
      const channel = s.channel;
      const status = channel?.snapshot();
      if (!channel || !status?.connected || !status.supported || status.owner?.sessionId !== s.target) {
        return ctx.ui.notify("Исходная сессия недоступна. Если переписка не изменится, /stage-finish снова откроет итог.", "warning");
      }
      // Freeze just before publishing: a missing ACK cannot prove non-delivery.
      if (!saved) pi.appendEntry(frozenType, result);
      const frozen = saved ?? custom(ctx, frozenType);
      if (!frozen || !isWritten(ctx, frozen)) return ctx.ui.notify("pi-stage: не удалось сохранить согласованный текст; отправка не выполнена.", "error");
      const received = await new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          s.pending = undefined;
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), ackTimeoutMs);
        s.pending = { key: result, resolve: finish };
        try { channel.publish(result, { audience: "owner" }); } catch { finish(false); }
      });
      if (active !== s) return;
      ctx.ui.notify(received ? "Исходная сессия подтвердила запись итога." : "Нет подтверждения записи. Если переписка не изменится, /stage-finish снова откроет итог.", received ? "info" : "warning");
      if (received && s.pane && ctx.isIdle() && currentAcceptance(ctx)?.id === accepted.id) await closeAfterAck(pi, ctx, s.pane);
    } finally {
      s.sending = false;
    }
  }

  const markRecorded = installProgress(pi, target, isId, isBound, recordedStages, (ctx) => {
    const entry = currentAcceptance(ctx);
    const data = entry?.type === "custom" ? entry.data as Partial<Acceptance> | undefined : undefined;
    return data?.stageId === ctx.sessionManager.getSessionId() && data.sourceId === target;
  });
}
