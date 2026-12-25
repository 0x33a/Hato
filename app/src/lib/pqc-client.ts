import type { ActiveView, ClientWsFrame, ServerWsFrame } from "@hato/protocol";
import { HatoAppApi, pairWithServer, probeServerMeta } from "./app-api.js";
import type { StoredPairingRecord } from "./identity.js";
import { PqcWsTransport, type ConnectionState } from "./pqc-ws.js";

export { pairWithServer, probeServerMeta, type ConnectionState };

export interface HatoClientCallbacks {
  onConnectionChange: (state: ConnectionState, reason?: string) => void;
  onFrame: (frame: ServerWsFrame) => void;
}

/**
 * Thin facade composing `PqcWsTransport` and `HatoAppApi` for Hato App state consumers.
 */
export class HatoAppClient {
  readonly ws: PqcWsTransport;
  readonly api: HatoAppApi;

  constructor(pairing: StoredPairingRecord, callbacks: HatoClientCallbacks) {
    this.ws = new PqcWsTransport(pairing, {
      onConnectionChange: callbacks.onConnectionChange,
      onFrame: callbacks.onFrame,
      onSessionTokenReady: () => {
        void this.api.refreshMediaCookie().catch(() => undefined);
      },
    });
    this.api = new HatoAppApi(
      pairing.serverUrl,
      () => this.ws.getBearerToken(),
      () => this.ws.connect(),
    );
  }

  connect(): void {
    this.ws.connect();
  }

  sendFrame(frame: ClientWsFrame): boolean {
    return this.ws.sendFrame(frame);
  }

  sendFocus(focused: boolean, activeView: ActiveView): void {
    this.ws.sendFocus(focused, activeView);
  }

  dispose(): void {
    this.ws.dispose();
    this.api.dispose();
  }
}
