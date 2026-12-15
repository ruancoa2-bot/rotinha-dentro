const { EventEmitter } = require("node:events");

function acknowledgeRelays(socket) {
  const relay = socket.relayMessage;
  if (!socket.ws?.emit) socket.ws = new EventEmitter();
  socket.relayMessage = async (jid, content, options) => {
    await relay(jid, content, options);
    socket.ws.emit("CB:ack,class:message", { tag: "ack", attrs: { class: "message", from: jid, id: options.messageId } });
  };
}

module.exports = { acknowledgeRelays };
