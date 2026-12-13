import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { openDelivery, recordedStages, type Delivery } from "./delivery.ts";
import { intercomTransport } from "./intercom-transport.ts";
import { installPlan } from "./plan.ts";
import { installProgress } from "./progress.ts";
import { isId, sessionFile } from "./session-history.ts";
import { hasResult, installWorkflow } from "./workflow.ts";
import { installResurrection } from "./zellij-resurrection.ts";
import { closeAfterAck, installLauncher, ownedPane } from "./zellij.ts";

const launchKey = Symbol.for("pi-stage/launch-session");
const processBinding = globalThis as typeof globalThis & { [launchKey]?: string };

export default function (pi: ExtensionAPI) {
  installResurrection(pi);
  const target = process.env.PI_STAGE_SOURCE_ID?.trim() || "";
  const isBound = (id: string) => !target || processBinding[launchKey] === id;
  const transport = intercomTransport(pi);
  // Start the workflow before progress observes session and settle events.
  let active: { id: string; delivery: Delivery } | undefined;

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
    const delivery = openDelivery(pi, ctx, id, target, transport, markRecorded);
    active = { id, delivery };
    if (target) {
      const pane = event.reason === "startup" || event.reason === "reload" ? ownedPane(id, target) : undefined;
      workflow.start(ctx, id, target, delivery, pane && (() => closeAfterAck(pi, ctx, pane)));
    }
  });

  pi.on("session_shutdown", () => {
    workflow.stop();
    const old = active;
    active = undefined;
    old?.delivery.close();
  });

  const workflow = installWorkflow(pi, !!target);
  if (!target) {
    const launcher = installLauncher(pi,
      (ctx) => active?.id === ctx.sessionManager.getSessionId() && !!sessionFile(ctx),
      (ctx) => active?.id === ctx.sessionManager.getSessionId() && active.delivery.ownerReady());
    installPlan(pi, launcher);
  }

  pi.registerCommand("stage-id", {
    description: "Показать ID текущей сессии для pi-stage",
    handler: async (_args, ctx) => { ctx.ui.notify(ctx.sessionManager.getSessionId(), "info"); },
  });

  const markRecorded = installProgress(pi, target, isId, isBound, recordedStages, (ctx) => hasResult(ctx, target));
}
