// relayMessage resolves after writing the stanza. Only a server ACK or an
// authenticated receipt for the same group and message can confirm the send.
type Pending = {
  jid: string;
  timer: NodeJS.Timeout;
  resolve: () => void;
  reject: (reason: Error) => void;
};

export class UnconfirmedSend extends Error {}
export class RejectedSend extends Error {
  constructor(readonly code: string, readonly waitRequested = false) {
    super(`O WhatsApp recusou a mensagem (código ${code}).` +
      (waitRequested ? " O servidor pediu para aguardar. Reenvio automático suspenso." : ""));
  }
}

export class GroupSendConfirmations {
  private socket?: any;
  private pending = new Map<string, Pending>();

  constructor(
    private readonly evidence: (jid: string, id: string, delivered: boolean) => void,
    private readonly waitMs = 8_000
  ) {}

  bind(socket: any) {
    if (this.socket === socket) return;
    this.detach(this.socket);
    this.socket = socket;
    // Baileys can emit messages.update synchronously with only the error code.
    // Read the original ACK first so a server request to wait is not lost.
    if (socket.ws?.prependListener) socket.ws.prependListener("CB:ack,class:message", this.onAck);
    else socket.ws?.on?.("CB:ack,class:message", this.onAck);
    socket.ev?.on?.("messages.update", this.onUpdates);
    socket.ev?.on?.("message-receipt.update", this.onReceipts);
  }

  detach(socket: any) {
    if (!socket || socket !== this.socket) return;
    socket.ws?.off?.("CB:ack,class:message", this.onAck);
    socket.ev?.off?.("messages.update", this.onUpdates);
    socket.ev?.off?.("message-receipt.update", this.onReceipts);
    this.socket = undefined;
    for (const [id, entry] of this.pending) {
      this.fail(id, entry, new UnconfirmedSend("Conexão interrompida antes da confirmação. Confira o grupo."));
    }
  }

  send(socket: any, jid: string, id: string, relay: () => Promise<unknown>): Promise<void> {
    if (!socket || socket.ws?.isOpen === false) return Promise.reject(new Error("Socket closed before relay"));
    if (!id || !jid || this.pending.has(id)) return Promise.reject(new Error("Identificador de envio inválido ou repetido."));
    this.bind(socket);
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(id, entry, new UnconfirmedSend("Sem confirmação do WhatsApp. Confira o grupo antes de reenviar."));
      }, this.waitMs);
      const entry = { jid, timer, resolve, reject };
      this.pending.set(id, entry);
      // Register before calling relay, since even an immediate ACK must be seen.
      const relayError = (error: unknown) => {
        const cause = error instanceof Error ? error : new Error(String(error));
        // An interrupted write may already have reached the server.
        const ambiguous = /timed?\s*out|connection (?:is )?closed|socket (?:is )?closed|websocket|ECONNRESET|EPIPE/i.test(cause.message);
        this.fail(id, entry, ambiguous ? new UnconfirmedSend("Transporte interrompido sem confirmação do WhatsApp.") : cause);
      };
      try {
        Promise.resolve(relay()).catch(relayError);
      } catch (error) {
        relayError(error);
      }
    });
  }

  private fail(id: string, entry: Pending, error: Error) {
    if (this.pending.get(id) !== entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.reject(error);
  }

  private accept(jid: string, id: string, delivered: boolean) {
    if (!id || !jid) return;
    const entry = this.pending.get(id);
    if (entry) {
      if (entry.jid !== jid) return;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve();
    }
    // A participant receipt can arrive well after the server ACK.
    this.evidence(jid, id, delivered);
  }

  private reject(jid: string, id: string, code: unknown, waitRequested = false) {
    const entry = this.pending.get(id);
    if (entry && entry.jid === jid) this.fail(id, entry, new RejectedSend(String(code || "desconhecido").slice(0, 32), waitRequested));
  }

  private onAck = (node: any) => {
    const attrs = node?.attrs;
    if (node?.tag !== "ack" || attrs?.class !== "message" || !attrs.id || !attrs.from) return;
    if (attrs.error && attrs.error !== "0") this.reject(attrs.from, attrs.id, attrs.error,
      attrs.retry_after != null || attrs["retry-after"] != null || attrs.retryAfter != null);
    else this.accept(attrs.from, attrs.id, false);
  };

  private onUpdates = (updates: any[]) => {
    for (const { key, update } of updates || []) {
      if (!key?.fromMe || !key.remoteJid || !key.id) continue;
      // WAProto WebMessageInfo.Status: ERROR, PENDING, SERVER_ACK, DELIVERY_ACK, READ, PLAYED.
      const status = update?.status;
      if (status === 0) this.reject(key.remoteJid, key.id, update.messageStubParameters?.[0]);
      if (status === 2 || status === 3 || status === 4 || status === 5) this.accept(key.remoteJid, key.id, status >= 3);
    }
  };

  private onReceipts = (updates: any[]) => {
    for (const { key, receipt } of updates || []) {
      if (key?.fromMe !== true || !key.remoteJid || !key.id || typeof receipt?.userJid !== "string") continue;
      if (!(Number(receipt.receiptTimestamp) > 0 || Number(receipt.readTimestamp) > 0)) continue;
      const participant = receipt.userJid.split(/[:@]/)[0];
      const me = this.socket?.user;
      if (!participant || [me?.id, me?.lid].some((jid) => jid?.split(/[:@]/)[0] === participant)) continue;
      this.accept(key.remoteJid, key.id, true);
    }
  };
}
