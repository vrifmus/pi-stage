import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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

export function isWritten(ctx: ExtensionContext, entry: SessionEntry): boolean {
  // Pi buffers entries in a new session until its first user/assistant message.
  // Check disk, not just the in-memory session tree or a transport receipt.
  return sessionLines(ctx).includes(JSON.stringify(entry));
}
