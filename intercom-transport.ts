import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IntercomExtensionChannel, IntercomExtensionRegistration } from "pi-intercom/extension-api.ts";
import type { Transport } from "./delivery.ts";

// Pi loads intercom as a separate extension. Only this adapter knows its event API.
export function intercomTransport(pi: ExtensionAPI): Transport {
  return (sourceId, ownerEligible, receive) => {
    let channel: IntercomExtensionChannel | undefined;
    let closed = false;
    pi.events.emit("intercom:extension-register", {
      namespace: `pi-stage/v1/${sourceId}`,
      ownerEligible,
      onReady(value) {
        if (closed) value.unregister();
        else channel = value;
      },
      onEvent(event) {
        if (!closed && event.type === "message") {
          receive({ fromId: event.fromSessionId, ownerId: event.owner?.sessionId, payload: event.payload });
        }
      },
    } satisfies IntercomExtensionRegistration);
    return {
      ownerReady() {
        const status = channel?.snapshot();
        return !!status?.connected && status.supported && status.owner?.sessionId === sourceId;
      },
      sendToOwner(payload) { channel?.publish(payload, { audience: "owner" }); },
      ackFromOwner(payload) { channel?.publish(payload, { audience: "capable", ownerOnly: true }); },
      close() {
        closed = true;
        channel?.unregister();
      },
    };
  };
}
