const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { BotService } = require("../dist/bot/connection");
const { GroupSendConfirmations, UnconfirmedSend, RejectedSend } = require("../dist/bot/groupSendConfirmations");

const group = "rotas@g.us";
const tick = () => new Promise(resolve => setImmediate(resolve));
function transport() {
  const ws = new EventEmitter(), ev = new EventEmitter();
  const calls = [];
  return {
    ws, ev, user: { id: "111:4@s.whatsapp.net", lid: "222@lid" }, calls,
    relayMessage: async (jid, content, opts) => { calls.push({ jid, content, ...opts }); return opts.messageId; },
    ack(id, error, from = group) {
      ws.emit("CB:ack,class:message", { tag: "ack", attrs: { class: "message", id, error, from } });
    },
    receipt(id, userJid = "333@lid", fromMe = true, remoteJid = group) {
      ev.emit("message-receipt.update", [{ key: { id, remoteJid, fromMe }, receipt: { userJid, receiptTimestamp: 123 } }]);
    },
    status(id, status, fromMe = true, remoteJid = group) {
      ev.emit("messages.update", [{ key: { id, remoteJid, fromMe }, update: { status, messageStubParameters: ["403"] } }]);
    }
  };
}

function fixture(t, count = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "group-confirmations-"));
  const file = name => path.join(dir, name + ".json");
  const bot = new BotService({ clientEmail: "client@test.com", configPath: file("config"), routeStorePath: file("routes"),
    dispatchQueuePath: file("queue"), telemetryPath: file("metrics"), ocrAnalysisHistoryPath: file("analysis"), logStorePath: file("logs") });
  const sock = transport();
  bot.configStore.save({ grupoAlvoJid: group, nomeEnvio: "Cliente", targetDispatchMode: "ocr" });
  bot.sock = sock;
  bot.status = "connected";
  bot.monitoringEnabled = true;
  bot.monitoringMode = "target";
  bot.preparedTargetJid = group;
  bot.preparedTargetDispatchMode = "ocr";
  bot.groupState = "open";
  bot.pendingOcrMessages = bot.preparedMessages = ["Cliente A-1", "Cliente B-2"].slice(0, count);
  bot.lastOcrInsight = { analysisId: "photo", analysisOptions: [] };
  bot.ocrRouteSelection = { status: "confirmed", analysisId: "photo", options: [], preparedMessages: bot.preparedMessages, dispatchState: "waiting" };
  let next = 0;
  bot.buildRelayTextMessage = (_socket, _jid, text) => ({ key: { id: "message-" + (++next) }, message: { conversation: text } });
  bot.keepIdlePreparationAlive = bot.emitSnapshot = () => {};
  bot.sendSelfNotification = async () => {};
  bot.delay = async () => {};
  bot.groupConfirmations.waitMs = 500;
  t.after(async () => {
    bot.groupConfirmations.detach(sock);
    await bot.activeSendCycle;
    bot.disableMonitoring();
    await bot.logger.flush();
    await Promise.all([bot.routeStore.flush(), bot.ocrAnalysisHistoryStore.flush(), bot.dispatchQueueStore.flush(), bot.telemetryStore.flush()]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { bot, sock, start: async () => {
    assert.equal(await bot.dispatchPreparedOcrIfGroupOpen("automatic"), true);
    await tick();
    assert.equal(sock.calls.length, 1);
    return sock.calls[0].messageId;
  }};
}

function overnight(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T23:59:00-03:00") });
  const { bot, sock } = fixture(t);
  bot.armedAt = bot.lastSocketActivityAt = Date.now();
  bot.groupState = "closed";
  bot.trackSocketActivity(sock);
  sock.ws.isOpen = true;
  sock.groupMetadata = async () => ({ id: group, announce: true });
  sock.generateMessageTag = () => "ping";
  const reconnects = [];
  bot.scheduleReconnect = fresh => { reconnects.push(fresh); bot.status = "reconnecting"; };
  t.after(() => bot.removeSocketActivityListener?.());
  return { bot, sock, reconnects, check: async () => {
    t.mock.timers.tick(25_000);
    await bot.runHealthCheck();
  } };
}

test("rota de ontem permanece pronta por oito horas com tráfego saudável e sai uma vez na abertura", async t => {
  const { bot, sock, reconnects } = overnight(t);
  let pings = 0;
  sock.query = async () => { pings++; return {}; };
  for (let i = 0; i < 8 * 60 * 60 / 25; i++) {
    t.mock.timers.tick(25_000);
    sock.ws.emit("message", Buffer.from("keepalive"));
    const before = pings;
    await bot.runHealthCheck();
    assert.equal(pings, before);
    // Regular warmup has its own RTT probe independent of the health check.
    if (i % 12 === 0) await bot.runWarmKeepAlive("timer");
  }
  assert.ok(pings > 0);
  assert.deepEqual(reconnects, []);
  assert.equal(bot.ocrRouteSelection.dispatchState, "waiting");
  assert.equal(sock.calls.length, 0);
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  assert.equal(sock.calls.length, 1);
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
});

test("reset diário revalida o estado no worker e preserva a rota armada na virada do dia", async t => {
  const { bot, sock } = overnight(t);
  let stops = 0;
  bot.stop = async () => { stops++; };
  bot.start = async () => {};
  t.mock.timers.tick(60_000);
  await bot.restart({ idleOnly: true });
  assert.equal(stops, 0);
  assert.equal(bot.sock, sock);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1"]);
  bot.monitoringEnabled = false;
  bot.criticalDispatchInProgress = true;
  await bot.restart({ idleOnly: true });
  assert.equal(stops, 0);
  bot.criticalDispatchInProgress = false;
  await bot.restart({ idleOnly: true });
  assert.equal(stops, 1);
});

test("recuperar o manual só dispara se o grupo estava fechado antes da queda", async t => {
  for (const wasClosed of [false, true]) {
    const { bot, sock } = fixture(t);
    bot.configStore.save({ targetDispatchMode: "manual", codigosMensagensAlvo: ["A-1"] });
    bot.pendingOcrMessages = [];
    bot.preparedTargetDispatchMode = "manual";
    bot.grupoJaFechouDepoisDoInicio = wasClosed;
    bot.groupState = "unknown";
    bot.groups = [{ id: group, name: "Rotas" }];
    sock.groupMetadata = async () => ({ id: group, announce: false });
    await bot.handleConnectionUpdate({ connection: "open" }, ++bot.activeConnectionId);
    await tick();
    assert.equal(sock.calls.length, wasClosed ? 1 : 0);
    if (wasClosed) {
      sock.receipt(sock.calls[0].messageId);
      await bot.activeSendCycle;
    }
  }
});

test("silêncio persistente com ping vazio recupera a sessão, conserva a foto e aguarda a abertura real", async t => {
  const { bot, sock, reconnects, check } = overnight(t);
  const armedAt = bot.armedAt;
  sock.query = async () => undefined;
  bot.groupMetadataCache.set(group, { id: group, announce: false });
  bot.lastGroupCryptoWarmAt = Date.now();
  await check();
  await check();
  assert.equal(bot.socketProbeFailures, 2);
  assert.deepEqual(reconnects, []);
  await check();
  assert.deepEqual(reconnects, [false]);
  assert.equal(bot.status, "reconnecting");
  assert.equal(bot.groupState, "unknown");
  assert.equal(bot.lastGroupCryptoWarmAt, 0);
  assert.equal(bot.groupMetadataCache.has(group), false);
  assert.equal(bot.pendingOcrReconnectDispatch.analysisId, "photo");
  assert.equal(bot.armedAt, armedAt);
  assert.equal(sock.calls.length, 0);

  const next = transport();
  next.groupMetadata = async () => ({ id: group, announce: true });
  next.groupFetchAllParticipating = async () => { throw new Error("list timed out"); };
  bot.sock = next;
  await bot.handleConnectionUpdate({ connection: "open" }, ++bot.activeConnectionId);
  await tick();
  assert.equal(bot.status, "connected");
  assert.equal(bot.monitoringEnabled, true);
  assert.equal(bot.ocrRouteSelection.dispatchState, "waiting");
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1"]);
  assert.equal(next.calls.length, 0);
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  assert.equal(next.calls.length, 1);
  assert.equal(next.calls[0].content.conversation, "Cliente A-1");
  next.receipt(next.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  assert.deepEqual(reconnects, [false]);
});

test("conexão fechada sem evento não gasta o disparo e recupera mesmo com foto aguardando download", async t => {
  const { bot, sock, reconnects, check } = overnight(t);
  sock.ws.isOpen = false;
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  assert.equal(sock.calls.length, 0);
  assert.equal(bot.getRoutes().length, 0);
  assert.equal(bot.ocrRouteSelection.dispatchState, "waiting");
  bot.processingImageIds.add("b");
  bot.pendingRouteImageBatch = [{ messageId: "b", groupJid: group, msg: {} }];
  await check();
  assert.deepEqual(reconnects, []);
  await check();
  assert.deepEqual(reconnects, [false]);
  assert.equal(bot.pendingRouteImageBatch[0].messageId, "b");
  assert.equal(bot.monitoringEnabled, true);
});

test("tráfego volta antes da terceira falha e o bot armado evita reconexão desnecessária", async t => {
  const { bot, sock, reconnects, check } = overnight(t);
  sock.query = async () => { throw new Error("timeout"); };
  await check();
  await check();
  sock.ws.emit("message", Buffer.from("new frame"));
  sock.query = async () => ({ tag: "iq" });
  await check();
  assert.equal(bot.socketProbeFailures, 0);
  assert.equal(bot.consecutiveHealthCheckFailures, 0);
  assert.deepEqual(reconnects, []);
  assert.equal(bot.sock, sock);
});

test("uma consulta travada do grupo expira e a verificação seguinte consegue despachar", async t => {
  const { bot, sock } = fixture(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-14T23:59:55-03:00") });
  bot.groupState = "closed";
  sock.groupMetadata = () => new Promise(() => {});
  const checking = bot.dispatchPreparedOcrIfGroupOpen("automatic");
  t.mock.timers.tick(15_001);
  assert.equal(await checking, false);
  assert.equal(bot.ocrRouteSelection.dispatchState, "waiting");
  assert.equal(bot.metadataRequests.size, 0);
  sock.groupMetadata = async () => ({ id: group, announce: false });
  assert.equal(await bot.runWarmKeepAlive("timer"), true);
  await tick();
  assert.equal(sock.calls.length, 1);
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  t.mock.timers.reset();
});

test("a verificação pendente não fecha uma conexão que começou a enviar", async t => {
  const { bot, sock, reconnects, check } = overnight(t);
  sock.query = async () => undefined;
  await check();
  await check();
  let finish;
  sock.query = () => new Promise(resolve => { finish = resolve; });
  const pending = check();
  await tick();
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  finish(undefined);
  await pending;
  assert.deepEqual(reconnects, []);
  assert.equal(sock.calls.length, 1);
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
});

test("imagem pronta com grupo fechado só vai ao WhatsApp na abertura e só mostra entrega com recibo", async t => {
  const { bot, sock } = fixture(t);
  bot.groupState = "closed";
  sock.groupMetadata = async () => ({ id: group, announce: true });
  assert.equal(await bot.dispatchPreparedOcrIfGroupOpen("automatic"), false);
  await bot.handleMessages([{ key: { remoteJid: group, id: "aviso" },
    message: { documentMessage: { mimetype: "application/pdf", caption: "Ainda não abriu" } } }], bot.activeConnectionId);
  await tick();
  assert.equal(bot.groupState, "closed");
  assert.equal(bot.monitoringEnabled, true);
  assert.equal(bot.ocrRouteSelection.dispatchState, "waiting");
  assert.equal(sock.calls.length, 0);
  assert.equal(bot.getRoutes().length, 0);
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  assert.equal(sock.calls.length, 1);
  const id = sock.calls[0].messageId;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sending");
  sock.ack(id);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "accepted");
  sock.receipt(id);
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  assert.equal(sock.calls.length, 1);
});

test("relay resolvido e eco local não confirmam envio. Só um recibo do grupo confirma entrega", async t => {
  const { bot, sock, start } = fixture(t);
  const id = await start();
  sock.ev.emit("messages.upsert", { messages: [{ key: { remoteJid: group, fromMe: true, id } }] });
  sock.ack("outro");
  sock.ack(id, undefined, "outro@g.us");
  sock.status(id, 1);
  sock.status(id, 3, false);
  sock.receipt(id, "111@s.whatsapp.net");
  sock.receipt(id, "222:7@lid");
  sock.receipt(id, "999@lid", true, "outro@g.us");
  await tick();
  assert.equal(bot.ocrRouteSelection.dispatchState, "sending");
  assert.equal(bot.getRoutes()[0].confirmedCount, 0);
  sock.ack(id);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "accepted");
  assert.equal(bot.getRoutes()[0].status, "accepted");
  assert.equal(bot.getRoutes()[0].confirmedCount, 1);
  assert.equal(bot.ocrRouteSelection.deliveryCount, 0);
  sock.receipt(id);
  sock.receipt(id, "444@lid");
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  assert.equal(bot.ocrRouteSelection.deliveryCount, 1);
  assert.equal(bot.getRoutes()[0].status, "sent");
  assert.deepEqual(bot.getRoutes()[0].dispatchTimeline.deliveredMessages, [1]);
  assert.equal(sock.calls.length, 1);
});

test("recusa do servidor não vira sucesso e não gera repetição automática", async t => {
  const { bot, sock, start } = fixture(t);
  const id = await start();
  sock.ack(id, "403");
  sock.status(id, 0);
  await bot.activeSendCycle;
  assert.equal(sock.calls.length, 1);
  assert.equal(bot.getRoutes()[0].confirmedCount, 0);
  assert.equal(bot.getRoutes()[0].status, "failed");
  assert.equal(bot.ocrRouteSelection.dispatchState, "failed");
  assert.ok(bot.getRoutes()[0].dispatchTimeline.events.some(event => /403/.test(event.detail)));
  assert.equal(bot.dispatchQueueStore.all()[0].status, "failed");
});

test("recusa temporária permite só uma nova tentativa sem cache e exige ACK do novo ID", async t => {
  const { bot, sock, start } = fixture(t);
  const id = await start();
  sock.ack(id, "503");
  await tick();
  assert.equal(sock.calls.length, 2);
  const retry = sock.calls[1];
  assert.notEqual(id, retry.messageId);
  assert.equal(retry.useCachedGroupMetadata, false);
  assert.equal(retry.useUserDevicesCache, false);
  sock.ack(id);
  await tick();
  assert.equal(bot.ocrRouteSelection.dispatchState, "sending");
  sock.receipt(retry.messageId);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  assert.equal(bot.getRoutes()[0].confirmedCount, 1);
  assert.equal(bot.getRoutes()[0].dispatchTimeline.retryUsed, true);
});

test("primeira entregue e segunda recusada deixa o lote parcial", async t => {
  const { bot, sock, start } = fixture(t, 2);
  const first = await start();
  sock.receipt(first);
  await tick();
  assert.equal(sock.calls.length, 2);
  sock.status(sock.calls[1].messageId, 0);
  await bot.activeSendCycle;
  assert.equal(bot.getRoutes()[0].status, "partial");
  assert.equal(bot.ocrRouteSelection.dispatchState, "partial");
  assert.match(bot.ocrRouteSelection.message, /1\/2/);
  assert.equal(bot.dispatchQueueStore.all()[0].status, "partial");
  assert.equal(sock.calls.length, 2);
});

test("cada mensagem precisa do próprio recibo, mesmo com recibos repetidos ou fora de ordem", async t => {
  const { bot, sock, start } = fixture(t, 2);
  const first = await start();
  sock.ack(first);
  await tick();
  const second = sock.calls[1].messageId;
  sock.status(second, 3);
  await bot.activeSendCycle;
  sock.receipt(second);
  assert.equal(bot.ocrRouteSelection.dispatchState, "accepted");
  assert.equal(bot.ocrRouteSelection.deliveryCount, 1);
  sock.receipt(first);
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  assert.equal(bot.ocrRouteSelection.deliveryCount, 2);
});

test("sem ACK não repete nem confirma. Recibo tardio atualiza a tentativa certa", async t => {
  const { bot, sock, start } = fixture(t);
  bot.groupConfirmations.waitMs = 50;
  const id = await start();
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "failed");
  assert.equal(bot.getRoutes()[0].confirmedCount, 0);
  assert.equal(sock.calls.length, 1);
  bot.monitoringEnabled = true;
  assert.equal(await bot.dispatchPreparedOcrIfGroupOpen("automatic"), false);
  bot.ocrRouteSelection = { analysisId: "new", status: "analyzing", options: [] };
  sock.receipt(id);
  assert.equal(bot.getRoutes()[0].status, "sent");
  assert.equal(bot.getRoutes()[0].confirmedCount, 1);
  assert.equal(bot.dispatchQueueStore.all()[0].confirmedCount, 1);
  assert.equal(bot.ocrRouteSelection.analysisId, "new");
  assert.equal(bot.ocrRouteSelection.status, "analyzing");
  assert.equal(sock.calls.length, 1);
});

test("fechamento durante a espera de prioridade mantém a foto pronta e a próxima abertura envia uma vez", async t => {
  const { bot, sock } = fixture(t);
  bot.scheduleClosingWarmup = () => {};
  let release;
  const firstWait = new Promise(resolve => { release = resolve; });
  let requests = 0;
  bot.dispatchGateRequester = async () => {
    if (++requests === 1) await firstWait;
    return { token: "test", waitedMs: 0 };
  };
  await bot.dispatchPreparedOcrIfGroupOpen("automatic");
  const firstCycle = bot.activeSendCycle;
  assert.equal(sock.calls.length, 0);
  bot.handleGroupsUpdate([{ id: group, announce: true }], bot.activeConnectionId);
  assert.equal(bot.ocrRouteSelection.dispatchState, "waiting");
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  assert.equal(sock.calls.length, 1);
  release();
  await firstCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sending");
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  assert.equal(sock.calls.length, 1);
});

test("fechar e reabrir o grupo antes do ACK não dispara a mesma rota duas vezes", async t => {
  const { bot, sock, start } = fixture(t);
  bot.scheduleClosingWarmup = () => {};
  const id = await start();
  const cycle = bot.activeSendCycle;
  bot.handleGroupsUpdate([{ id: group, announce: true }], bot.activeConnectionId);
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  assert.equal(sock.calls.length, 1);
  sock.receipt(id);
  await cycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
});

test("erro de transporte depois da chamada não cria outra mensagem nem simula um ACK", async t => {
  const { bot, sock } = fixture(t);
  let writes = 0;
  sock.relayMessage = async () => { writes++; throw new Error("Timed Out"); };
  await bot.dispatchPreparedOcrIfGroupOpen("automatic");
  await bot.activeSendCycle;
  assert.equal(writes, 1);
  assert.equal(bot.getRoutes()[0].confirmedCount, 0);
  assert.equal(bot.getRoutes()[0].dispatchTimeline.firstAckAt, undefined);
  assert.deepEqual(bot.getRoutes()[0].dispatchTimeline.unconfirmedMessages, [1]);
  assert.equal(bot.pendingOcrReconnectDispatch, undefined);
});

test("no modo manual o retorno local também não basta para registrar envio", async t => {
  const { bot, sock } = fixture(t);
  bot.preparedTargetDispatchMode = "manual";
  bot.configStore.save({ targetDispatchMode: "manual" });
  assert.equal(bot.enviarMensagensRapidas(++bot.sendCycleId, "manual"), true);
  await tick();
  assert.equal(bot.getRoutes()[0].status, "sending");
  assert.equal(bot.getRoutes()[0].confirmedCount, 0);
  sock.status(sock.calls[0].messageId, 2);
  await bot.activeSendCycle;
  assert.equal(bot.getRoutes()[0].status, "accepted");
  sock.receipt(sock.calls[0].messageId);
  assert.equal(bot.getRoutes()[0].status, "sent");
  assert.equal(sock.calls.length, 1);
});

test("ACK imediato não se perde e a troca de socket descarta eventos da conexão anterior", async () => {
  const first = transport(), second = transport(), evidence = [];
  const tracker = new GroupSendConfirmations((...args) => evidence.push(args), 300);
  await tracker.send(first, group, "a", async () => first.ack("a"));
  const interrupted = tracker.send(first, group, "b", async () => {});
  tracker.bind(second);
  await assert.rejects(interrupted, UnconfirmedSend);
  assert.equal(first.ws.listenerCount("CB:ack,class:message"), 0);
  first.receipt("b");
  assert.deepEqual(evidence, [[group, "a", false]]);
  await assert.rejects(tracker.send(second, group, "c", async () => second.status("c", 0)), RejectedSend);
  tracker.detach(second);
  assert.equal(second.ev.listenerCount("message-receipt.update"), 0);
});
