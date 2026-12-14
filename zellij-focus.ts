import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// list-clients lists pane focus metadata, not necessarily every connected client.
// The unscoped events snapshot enumerates interactive clients (not CLI subscribers or watchers).
export function singleClient(event: unknown, session: string, pane: string): number | undefined {
  if (!event || typeof event !== "object" || !("event" in event) || event.event !== "initial_state" ||
      !("session_name" in event) || event.session_name !== session ||
      !("clients" in event) || !Array.isArray(event.clients) || event.clients.length !== 1) return;
  const client = event.clients[0];
  if (client?.pane_id === pane && (client.mode === "normal" || client.mode === "locked") &&
      Number.isInteger(client.client_id) && client.client_id > 0) return client.client_id;
}

export function observeSource(session: string, pane: string, signal?: AbortSignal) {
  const child = spawn("zellij", ["--session", session, "events", "--type",
    "client_attached", "client_detached", "pane_focused", "tab_focused", "mode_changed", "session_renamed", "session_ending"],
  { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, signal });
  let eligible: number | undefined;
  let readingInitial = true;
  let stopped = false;
  let buffer = "";
  let resolveInitial: () => void;
  const initial = new Promise<void>((resolve) => { resolveInitial = resolve; });
  const stop = () => {
    if (stopped) return;
    stopped = true;
    eligible = undefined;
    buffer = "";
    clearTimeout(deadline);
    resolveInitial();
    child.kill();
  };
  const deadline = setTimeout(stop, 750);
  child.on("error", stop);
  child.on("exit", stop);
  child.stdout.on("error", stop);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (stopped || !readingInitial) return stop(); // A tracked change invalidates this launch, including a reused client ID.
    buffer += chunk;
    if (buffer.length > 1024 * 1024) return stop();
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    try { eligible = singleClient(JSON.parse(buffer.slice(0, newline)), session, pane); }
    catch { return stop(); }
    readingInitial = false;
    clearTimeout(deadline);
    resolveInitial();
    if (eligible === undefined || buffer.slice(newline + 1).trim()) stop();
    buffer = "";
  });
  return { initial, get client() { return eligible; }, stop };
}

export async function focusStage(pi: ExtensionAPI, session: string, source: string, target: string,
  observed: ReturnType<typeof observeSource>, client: number | undefined, valid: () => boolean, signal?: AbortSignal, tabId?: string) {
  try {
    if (client === undefined || observed.client !== client || signal?.aborted || !valid()) return;
    const latest = observeSource(session, source, signal);
    try {
      await latest.initial;
      if (latest.client !== client || observed.client !== client || signal?.aborted || !valid()) return;
      // 0.46.1 can accept focus-pane-id without switching tabs. A new stage tab starts with one terminal.
      // The client check and the action are not atomic.
      const action = tabId === undefined ? ["focus-pane-id", target] : ["go-to-tab-by-id", tabId];
      await pi.exec("zellij", ["--session", session, "action", ...action], { signal, timeout: 750 });
    } finally { latest.stop(); }
  } catch { /* Focus is optional; do not retry or undo a user's focus change. */ }
  finally { observed.stop(); }
}
