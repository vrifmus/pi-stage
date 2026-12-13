import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { openDelivery, recordedStages, type Delivery } from "./delivery.ts";
import { intercomTransport } from "./intercom-transport.ts";
import { installPlan } from "./plan.ts";
import { installProgress } from "./progress.ts";
import { bindingType, isId, makeBinding, readBinding, sessionFile } from "./session-history.ts";
import { hasResult, installWorkflow } from "./workflow.ts";
import { installResurrection } from "./zellij-resurrection.ts";
import { closeAfterAck, installLauncher, ownedPane } from "./zellij.ts";

const launchKey = Symbol.for("pi-stage/launch-session");
const processBinding = globalThis as typeof globalThis & { [launchKey]?: string };

export default function (pi: ExtensionAPI) {
  installResurrection(pi);
  const launchTarget = process.env.PI_STAGE_SOURCE_ID?.trim() || "";
  const transport = intercomTransport(pi);
  // Start the workflow before progress observes session and settle events.
  let active: { id: string; target: string; delivery: Delivery } | undefined;
  let remember: (() => void) | undefined;

  pi.on("session_start", (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    if (!isId(id)) return;
    const launch = launchTarget && event.reason === "startup" &&
      !process.argv.some((arg) => ["--resume", "-r", "--continue", "-c", "--fork"].includes(arg));
    if (launch) processBinding[launchKey] = id;
    const explicit = processBinding[launchKey] === id ? launchTarget : "";
    if (explicit && (!isId(explicit) || explicit === id)) {
      ctx.ui.notify("pi-stage: требуется корректный ID другой исходной сессии Pi.", "error");
      return;
    }
    const binding = readBinding(ctx, id);
    if (binding === null || (binding && explicit && binding.sourceId !== explicit)) {
      ctx.ui.notify("pi-stage: привязка этапа не соответствует его истории или источнику; отправка заблокирована.", "warning");
      return;
    }
    if (!binding && explicit && (launch || event.reason === "reload")) {
      // Resume the deferred write on reload only for the process's original launch UUID.
      // New Pi sessions only get a physical file after their first conversation.
      remember = () => {
        if (readBinding(ctx, id) !== undefined) { remember = undefined; return; }
        const data = makeBinding(ctx, id, explicit);
        if (!data) return;
        remember = undefined;
        pi.appendEntry(bindingType, data);
      };
      remember();
    }
    if (launch && explicit && !ctx.sessionManager.getEntries().some((entry) => entry.type === "session_info")) {
      pi.setSessionName(process.env.PI_STAGE_NAME?.trim() || "Этап");
    }
    // Environment only authorizes the launch UUID; other chats need their own binding.
    const target = binding?.sourceId || explicit;
    if (!target && launchTarget) return;
    const delivery = openDelivery(pi, ctx, id, target, transport, markRecorded,
      () => readBinding(ctx, id)?.sourceId === target);
    active = { id, target, delivery };
    if (target) {
      const pane = explicit && (event.reason === "startup" || event.reason === "reload") ? ownedPane(id, target) : undefined;
      workflow.start(ctx, id, target, delivery, pane && (() => closeAfterAck(pi, ctx, pane)));
    } else {
      const launcher = installLauncher(pi,
        (ctx) => active?.id === ctx.sessionManager.getSessionId() && !!sessionFile(ctx),
        (ctx) => active?.id === ctx.sessionManager.getSessionId() && active.delivery.ownerReady());
      installPlan(pi, launcher);
    }
  });

  pi.on("agent_settled", () => remember?.());
  pi.on("session_shutdown", () => {
    remember = undefined;
    workflow.stop();
    const old = active;
    active = undefined;
    old?.delivery.close();
  });

  const workflow = installWorkflow(pi);

  pi.registerCommand("stage-id", {
    description: "Показать ID текущей сессии для pi-stage",
    handler: async (_args, ctx) => { ctx.ui.notify(ctx.sessionManager.getSessionId(), "info"); },
  });

  const markRecorded = installProgress(pi, (id) => active?.id === id ? active.target : undefined, isId, recordedStages, hasResult);
}
