import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { digest, isId, isWritten, sessionFile, sessionLines } from "./session-history.ts";

const messageType = "pi-stage/result-v1";
const frozenType = "pi-stage/confirmed-v1";
const ackTimeoutMs = 5000;
const payloadLimit = 16 * 1024;
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8") <= payloadLimit;

type Key = { stageId: string; sourceId: string; hash: string };
type Result = Key & { kind: "result"; text: string };
type Ack = Key & { kind: "ack" };
type Incoming = { fromId: string; ownerId?: string; payload: unknown };
export type Transport = (sourceId: string, ownerEligible: boolean, receive: (message: Incoming) => void) => {
  ownerReady(): boolean;
  sendToOwner(payload: Result): void;
  ackFromOwner(payload: Ack): void;
  close(): void;
};

const sameKey = (a: Key, b: Partial<Key>) => a.stageId === b.stageId && a.sourceId === b.sourceId && a.hash === b.hash;
function isResult(value: unknown): value is Result {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<Result>;
  return r.kind === "result" && isId(r.stageId) && isId(r.sourceId) && typeof r.text === "string" && !!r.text.trim() && fits(r) && r.hash === digest(r.text);
}

export function recordedStages(ctx: ExtensionContext, sourceId: string): Set<string> {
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

export function openDelivery(
  pi: ExtensionAPI, ctx: ExtensionContext, id: string, target: string, transport: Transport,
  markRecorded: (sourceId: string, stageId: string) => void,
  bindingReady: () => boolean,
) {
  let dropAck = process.env.PI_STAGE_TEST_DROP_FIRST_ACK === "1";
  let closed = false;
  let pending: { key: Key; resolve: (received: boolean) => void } | undefined;

  function receive(event: Incoming) {
    const result = event.payload;
    if (event.ownerId !== id || !isResult(result) || result.sourceId !== id || result.stageId !== event.fromId || result.stageId === id) return;
    if (!sessionFile(ctx)) return;
    const key: Key = { stageId: result.stageId, sourceId: result.sourceId, hash: result.hash };
    const find = () => ctx.sessionManager.getEntries().find((entry) => entry.type === "custom_message" && entry.customType === messageType && (entry.details as Partial<Key> | undefined)?.stageId === key.stageId);
    let entry = find();
    const first = !entry;
    if (first) {
      if (!ctx.isIdle()) return; // No steering/follow-up, and no ACK for a queued write.
      pi.sendMessage({ customType: messageType, content: result.text, display: true, details: key }, { triggerTurn: false });
      entry = find();
    }
    if (entry?.type !== "custom_message" || !entry.details || !sameKey(key, entry.details as Key) || entry.content !== result.text || !isWritten(ctx, entry)) return;
    markRecorded(key.sourceId, key.stageId);
    if (first && dropAck) {
      dropAck = false; // Fault injection, only after proof of the first write.
      return;
    }
    const ack: Ack = { ...key, kind: "ack" };
    try {
      link.ackFromOwner(ack);
    } catch {
      // A retry can prove the same write again after re-connection.
    }
  }

  const link = transport(target || id, !target, (event) => {
    if (closed) return;
    if (!target) return receive(event);
    const ack = event.payload as Partial<Ack> | undefined;
    if (pending && ack?.kind === "ack" && event.fromId === target && event.ownerId === target && sameKey(pending.key, ack)) pending.resolve(true);
  });

  function prepare(text: string) {
    const saved = ctx.sessionManager.getEntries().find((entry) => entry.type === "custom" && entry.customType === frozenType);
    const data = saved?.type === "custom" ? saved.data : undefined;
    const result: Result = { kind: "result", stageId: id, sourceId: target, text, hash: digest(text) };
    const blocked = saved && (!isResult(data) || !sameKey(result, data) || data.text !== text || !isWritten(ctx, saved))
      ? "Уже закреплён другой исходящий текст; доступно копирование."
      : !fits(result) ? "Лимит 16 КиБ" : undefined;

    return {
      retry: !!saved,
      blocked,
      async send(): Promise<"recorded" | "unconfirmed" | "unavailable" | "no-session" | "no-binding" | "not-saved" | "cancelled"> {
        if (closed || blocked || pending) return "cancelled";
        if (!sessionFile(ctx)) return "no-session";
        if (!link.ownerReady()) return "unavailable";
        if (!bindingReady()) return "no-binding";
        // Freeze just before publishing: a missing ACK cannot prove non-delivery.
        if (!saved) pi.appendEntry(frozenType, result);
        const frozen = saved ?? ctx.sessionManager.getEntries().find((entry) => entry.type === "custom" && entry.customType === frozenType);
        if (!frozen || !isWritten(ctx, frozen)) return "not-saved";
        const received = await new Promise<boolean>((resolve) => {
          const finish = (ok: boolean) => {
            clearTimeout(timer);
            pending = undefined;
            resolve(ok);
          };
          const timer = setTimeout(() => finish(false), ackTimeoutMs);
          pending = { key: result, resolve: finish };
          try { link.sendToOwner(result); } catch { finish(false); }
        });
        return received ? "recorded" : "unconfirmed";
      },
    };
  }

  return {
    prepare,
    ownerReady: () => !closed && link.ownerReady(),
    close() {
      closed = true;
      pending?.resolve(false);
      link.close();
    },
  };
}

export type Delivery = ReturnType<typeof openDelivery>;
