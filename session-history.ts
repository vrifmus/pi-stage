import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

export const isId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export const digest = (text: string) => createHash("sha256").update(JSON.stringify(text)).digest("hex");

export function sessionFile(ctx: ExtensionContext): string | undefined {
  const path = ctx.sessionManager.getSessionFile();
  return path && existsSync(path) ? path : undefined;
}

export function sessionLines(ctx: ExtensionContext): string[] {
  const path = sessionFile(ctx);
  if (!path) return [];
  try {
    return readFileSync(path, "utf8").split(/\r?\n/);
  } catch {
    return [];
  }
}

// UUIDs survive byte-for-byte copies. Bind to the original physical file as well.
function historyIdentity(ctx: ExtensionContext, stageId: string): string | undefined {
  const file = sessionFile(ctx);
  if (!file) return;
  try {
    const stat = statSync(file, { bigint: true });
    if (stat.isFile() && stat.ino !== 0n) return digest(`${stageId}:${stat.dev}:${stat.ino}`);
  } catch { /* Missing or inaccessible. */ }
}

export const bindingType = "pi-stage/source-binding-v1";
export type SourceBinding = { stageId: string; sourceId: string; history: string };

export function makeBinding(ctx: ExtensionContext, stageId: string, sourceId: string): SourceBinding | undefined {
  const history = historyIdentity(ctx, stageId);
  if (history) return { stageId, sourceId, history };
}

// undefined means absent; null means present but not trustworthy. Neither permits recovery.
export function readBinding(ctx: ExtensionContext, stageId: string): SourceBinding | null | undefined {
  const entries = ctx.sessionManager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === bindingType);
  if (!entries.length) return undefined;
  const entry = entries[0];
  if (entries.length !== 1 || entry?.type !== "custom") return null;
  const data = entry.data as Partial<SourceBinding> | undefined;
  if (data?.stageId !== stageId || !isId(data.sourceId) || data.sourceId === stageId ||
      typeof data.history !== "string" || data.history !== historyIdentity(ctx, stageId) || !isWritten(ctx, entry)) return null;
  return { stageId, sourceId: data.sourceId, history: data.history };
}

export function isWritten(ctx: ExtensionContext, entry: SessionEntry): boolean {
  // Pi buffers entries in a new session until its first user/assistant message.
  // Check disk, not just the in-memory session tree or a transport receipt.
  return sessionLines(ctx).includes(JSON.stringify(entry));
}
