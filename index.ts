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
const approvalHint = "Сначала подтвердите завершение в чате («Заверши этап»), затем дождитесь отдельного итога.";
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
  approval?: { text: string; afterId: string | null };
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

function isWritten(ctx: ExtensionContext, entry: SessionEntry): boolean {
  // Pi buffers entries in a new session until its first user/assistant message.
  // Check disk, not just the in-memory session tree or a transport receipt.
  const path = sessionFile(ctx);
  if (!path) return false;
  const expected = JSON.stringify(entry);
  try {
    return readFileSync(path, "utf8").split(/\r?\n/).includes(expected);
  } catch {
    return false;
  }
}

const transcript = (ctx: ExtensionContext) => ctx.sessionManager.getBranch().filter((entry) =>
  (entry.type === "message" && entry.message.role !== "system") || entry.type === "custom_message" || entry.type === "branch_summary");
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
      s.approval = undefined;
      s.ready = undefined;
      if (event.source !== "interactive" || event.streamingBehavior || event.images?.length || !ctx.isIdle()) return;
      const text = event.text.trim();
      const previous = transcript(ctx).at(-1);
      const asked = finalText(previous)?.trimEnd().split(/\r?\n/).at(-1)?.trim() === "Можно завершить этап?";
      if (/^заверши этап[.!]?$/iu.test(text) || (asked && /^да[.!]?$/iu.test(text))) {
        s.approval = { text, afterId: previous?.id ?? null };
      }
    });

    pi.registerTool({
      name: readyTool,
      label: "Готовность итога этапа",
      description: "Только после явной приёмки пользователем: привязать следующий отдельный итог к этому ходу. Не открывает предпросмотр и не отправляет итог.",
      parameters: Type.Object({}),
      promptGuidelines: [
        "На этапе покажи результат и спроси отдельной строкой «Можно завершить этап?». Только после ответа «Заверши этап» или прямого «Да» на этот вопрос вызови stage_ready единственным инструментом, без текста до вызова. Сразу после успешного stage_ready выдай отдельным ответом полный итог. Не отправляй итог от имени пользователя.",
      ],
      async execute(callId, _params, signal, _onUpdate, ctx) {
        const s = active;
        if (custom(ctx, acceptedType)) throw new Error("Утверждённый итог уже сохранён.");
        if (custom(ctx, frozenType)) throw new Error("В этой сессии есть старый снимок без приёмки. Нужна новая сессия этапа.");
        const branch = transcript(ctx);
        const before = branch.at(-3), user = branch.at(-2), callEntry = branch.at(-1);
        const calls = callEntry?.type === "message" && callEntry.message.role === "assistant" && callEntry.message.stopReason === "toolUse"
          ? callEntry.message.content.filter((part) => part.type === "toolCall") : [];
        const approval = s?.approval;
        if (!s || !approval || signal?.aborted || (before?.id ?? null) !== approval.afterId ||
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
      if (!ready || event.aborted || custom(ctx, acceptedType)) return;
      const [user, call, result, reply] = transcript(ctx).slice(-4);
      if (user?.id !== ready.userId || call?.id !== ready.callEntryId ||
          result?.type !== "message" || result.message.role !== "toolResult" || result.message.isError ||
          result.message.toolName !== readyTool || result.message.toolCallId !== ready.callId) return;
      const text = finalText(reply);
      if (!reply || !text || !isWritten(ctx, reply)) return;
      // Pin the completed reply, not the latest assistant message at preview time.
      pi.appendEntry(acceptedType, { stageId: s.id, sourceId: s.target, replyId: reply.id, hash: digest(text) } satisfies Acceptance);
    });
  }

  if (!target) installLauncher(pi, (ctx) => active?.id === ctx.sessionManager.getSessionId() && !!sessionFile(ctx));

  pi.registerCommand("stage-id", {
    description: "Показать ID текущей сессии для pi-stage",
    handler: async (_args, ctx) => { ctx.ui.notify(ctx.sessionManager.getSessionId(), "info"); },
  });

  pi.registerCommand("stage-finish", {
    description: "Просмотреть и подтвердить отправку итога исходной сессии",
    handler: async (_args, ctx) => {
      const s = active;
      if (!s?.target || ctx.mode !== "tui") return ctx.ui.notify("pi-stage: откройте интерактивную сессию этапа с PI_STAGE_SOURCE_ID.", "warning");
      if (s.sending) return;
      if (!ctx.isIdle()) return ctx.ui.notify("pi-stage: дождитесь окончания ответа.", "warning");
      s.sending = true;
      try {
        const accepted = custom(ctx, acceptedType);
        const saved = custom(ctx, frozenType);
        if (!accepted) return ctx.ui.notify(saved
          ? "Старый снимок без записи о приёмке заблокирован. Используйте новую сессию этапа."
          : approvalHint, "warning");
        const text = acceptedText(ctx, s, accepted);
        if (!text) return ctx.ui.notify("pi-stage: не удалось проверить утверждённый ответ; отправка заблокирована.", "error");
        const data = saved?.type === "custom" ? saved.data : undefined;
        if (saved && (!isResult(data) || data.stageId !== s.id || data.sourceId !== s.target || data.text !== text)) return ctx.ui.notify("pi-stage: сохранённый итог не соответствует приёмке; отправка заблокирована.", "error");
        const result: Result = isResult(data) ? data : { kind: "result", stageId: s.id, sourceId: s.target, text, hash: digest(text) };
        if (!await preview(ctx, result.text, s.target, saved ? "Повторить отправку" : "Передать итог", fits(result), s.lifetime.signal) || active !== s) return;
        if (!sessionFile(ctx)) return ctx.ui.notify("pi-stage: откройте сохраняемую сессию этапа с историей.", "error");
        if (!saved) pi.appendEntry(frozenType, result);
        const frozen = saved ?? custom(ctx, frozenType);
        if (!frozen || !isWritten(ctx, frozen)) return ctx.ui.notify("pi-stage: не удалось сохранить согласованный текст; отправка не выполнена.", "error");

        const channel = s.channel;
        const status = channel?.snapshot();
        if (!channel || !status?.connected || !status.supported || status.owner?.sessionId !== s.target) {
          return ctx.ui.notify("Исходная сессия недоступна. /stage-finish повторит тот же итог.", "warning");
        }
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
        ctx.ui.notify(received ? "Исходная сессия подтвердила запись итога." : "Нет подтверждения записи. /stage-finish повторит тот же итог.", received ? "info" : "warning");
        if (received && s.pane && ctx.isIdle()) await closeAfterAck(pi, ctx, s.pane);
      } finally {
        s.sending = false;
      }
    },
  });

  installProgress(pi, target, isId, isBound, (ctx) => {
    const entry = custom(ctx, acceptedType);
    const data = entry?.type === "custom" ? entry.data as Partial<Acceptance> | undefined : undefined;
    return data?.stageId === ctx.sessionManager.getSessionId() && data.sourceId === target;
  });
}
