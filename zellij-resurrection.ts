import { statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isId } from "./session-history.ts";

export function installResurrection(pi: ExtensionAPI) {
  const session = process.env.ZELLIJ_SESSION_NAME;
  const pane = /^(?:terminal_)?(\d+)$/.exec(process.env.ZELLIJ_PANE_ID ?? "")?.[1];
  if (!session || pane === undefined || !process.argv[1]) return;

  const action = ["--session", session, "action"];
  const cli = resolve(process.argv[1]);
  const entry = fileURLToPath(new URL("./resurrect-entry.mjs", import.meta.url));
  let requested: string | undefined;
  let flushed = false;
  let active: ExtensionContext["sessionManager"] | undefined;

  async function update(ctx: ExtensionContext, disable = false) {
    const manager = ctx.sessionManager;
    if (active !== manager) return;
    const file = disable ? undefined : manager.getSessionFile();
    const id = manager.getSessionId();
    let exists = false;
    try { exists = !!file && statSync(file, { throwIfNoEntry: false })?.isFile() === true; }
    catch { /* Treat inaccessible history as unavailable. */ }
    const args = file && exists && isId(id)
      ? [cli, id, resolve(file), getAgentDir(), manager.getSessionDir()]
      : [];
    const key = JSON.stringify([ctx.cwd, args]);
    if (key === requested && flushed) return;
    try {
      if (key !== requested) {
        // --clear would return to the detected command (possibly an older chat or launch ticket).
        const set = await pi.exec("zellij", [...action, "set-resurrect-command", "--pane-id", `terminal_${pane}`,
          "--cwd", ctx.cwd, "--", process.execPath, entry, ...args], { timeout: 5000 });
        if (set.code !== 0) throw new Error();
        requested = key;
        flushed = false;
      }
      // A killed server can otherwise resurrect the previous periodic snapshot.
      const save = await pi.exec("zellij", [...action, "save-session"], { timeout: 5000 });
      if (save.code !== 0) throw new Error();
      flushed = true;
    } catch {
      ctx.ui.notify("pi-stage: Zellij не подтвердил сохранение команды восстановления панели.", "warning");
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    active = ctx.sessionManager;
    await update(ctx);
  });
  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") await update(ctx, true);
    active = undefined;
  });
  // In Pi 1.10 the first user message is saved after message_end, before the provider request.
  pi.on("before_provider_request", async (_event, ctx) => { await update(ctx); });
  pi.on("agent_end", async (_event, ctx) => { await update(ctx); });
}
