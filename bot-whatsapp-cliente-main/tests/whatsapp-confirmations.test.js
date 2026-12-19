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
  bot.armedAt = Date.now();
  bot.recordSocketResponse();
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

test("48 horas com o grupo fechado mantêm a mesma sessão e uma única saída quando abre", async t => {
  const { bot, sock, reconnects } = overnight(t);
  let pings = 0;
  sock.query = async () => { pings++; return { tag: "iq" }; };
  for (let i = 0; i < 48 * 3600 / 25; i++) {
    t.mock.timers.tick(25_000);
    sock.ws.emit("pong");
    await bot.runHealthCheck();
  }
  assert.ok(pings > 0);
  assert.deepEqual(reconnects, []);
  assert.equal(bot.sock, sock);
  assert.equal(sock.calls.length, 0);
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  assert.equal(sock.calls.length, 1);
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
});

test("conexão ociosa com socket fechado recupera o vínculo sem rearmar nem enviar", async t => {
  const { bot, sock, reconnects, check } = overnight(t);
  delete bot.keepIdlePreparationAlive;
  bot.startWarmKeepAlive = async () => true;
  bot.disableMonitoring();
  assert.ok(bot.healthCheckTimer);
  sock.ws.isOpen = false;
  await check();
  await check();
  assert.deepEqual(reconnects, [false]);
  assert.equal(bot.monitoringEnabled, false);
  assert.equal(bot.pendingOcrReconnectDispatch, undefined);
  assert.equal(bot.healthCheckTimer, undefined);
  assert.equal(sock.calls.length, 0);
});

test("tráfego de entrada não esconde falhas de ida e volta após um dia armado", async t => {
  const { bot, sock, reconnects } = overnight(t);
  let checks = 0;
  sock.query = async () => { sock.ws.emit("message"); return undefined; };
  sock.groupMetadata = async () => { checks++; throw new Error("Timed Out"); };
  t.mock.timers.tick(24 * 3600_000);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(reconnects, []);
    t.mock.timers.tick(25_000);
    sock.ws.emit("pong");
    await bot.runHealthCheck();
  }
  assert.equal(checks, 2);
  assert.deepEqual(reconnects, [false]);
  assert.equal(bot.monitoringEnabled, true);
  assert.equal(bot.pendingOcrReconnectDispatch.analysisId, "photo");
  assert.equal(sock.calls.length, 0);
});

test("ping falho com grupo respondendo ou acesso negado não derruba a sessão", async t => {
  const { bot, sock, reconnects } = overnight(t);
  sock.query = async () => undefined;
  let checks = 0;
  sock.groupMetadata = async () => {
    checks++;
    if (checks % 2 === 0) throw new Error("not-authorized");
    return { id: group, announce: true };
  };
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(310_000);
    sock.ws.emit("message");
    await bot.runHealthCheck();
  }
  assert.ok(checks >= 2);
  assert.deepEqual(reconnects, []);
  assert.equal(bot.groupCheckTimeouts, 0);
  assert.equal(sock.calls.length, 0);
});

test("consulta atrasada do verificador não desconecta após parada, troca de socket ou resposta válida", async t => {
  for (const event of ["stop", "replace", "response"]) {
    await t.test(event, async t => {
      const { bot, sock, reconnects } = overnight(t);
      sock.query = async () => undefined;
      bot.missedRoundTrips = 2;
      bot.groupCheckTimeouts = bot.consecutiveHealthCheckFailures = 1;
      let fail;
      sock.groupMetadata = () => new Promise((_, reject) => { fail = reject; });
      t.mock.timers.tick(24 * 3600_000);
      sock.ws.emit("pong");
      const pending = bot.runHealthCheck();
      await tick();
      if (event === "stop") bot.disableMonitoring();
      if (event === "replace") bot.sock = transport();
      if (event === "response") bot.recordSocketResponse();
      fail(new Error("Timed Out"));
      await pending;
      assert.deepEqual(reconnects, []);
      assert.equal(sock.calls.length, 0);
    });
  }
});

test("após reiniciar, histórico de tentativa incerta impede repetir a imagem e reconhece confirmação tardia", async t => {
  const { bot, sock } = fixture(t);
  const store = bot.routeStore;
  const attempt = { id: "previous", ocr: { analysisId: "photo" }, confirmedCount: 0, totalCount: 1 };
  store.create(attempt);
  assert.equal(store.findOcrAttempt("photo"), undefined);
  store.update("previous", { dispatchTimeline: { unconfirmedMessages: [1] } });
  store.create({ ...attempt, id: "second" });
  store.flush();
  bot.routeStore = new store.constructor(store.filePath);
  assert.equal(bot.routeStore.findOcrAttempt("photo").id, "previous");
  bot.deferOcrDispatchUntilReconnect("automatic");
  await bot.resumeOcrDispatchAfterReconnect();
  assert.equal(bot.ocrRouteSelection.dispatchState, "failed");
  assert.equal(sock.calls.length, 0);
  bot.routeStore.update("previous", { confirmedCount: 1, dispatchTimeline: { acceptedMessages: [1] } });
  bot.deferOcrDispatchUntilReconnect("automatic");
  await bot.resumeOcrDispatchAfterReconnect();
  assert.equal(bot.ocrRouteSelection.dispatchState, "accepted");
  assert.equal(sock.calls.length, 0);
  bot.routeStore.clear();
  assert.equal(bot.routeStore.findOcrAttempt("photo"), undefined);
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

const groupInfo = (announce = false) => ({ id: group, announce, participants: [{ id: "222@lid" }] });

function armCodes(bot) {
  bot.configStore.save({ targetDispatchMode: "manual", codigosMensagensAlvo: ["A-1"] });
  bot.preparedTargetDispatchMode = "manual";
  bot.pendingOcrMessages = [];
  bot.groupState = "closed";
  bot.grupoJaFechouDepoisDoInicio = true;
  bot.prepareSendPlan();
}

for (const mode of ["manual", "ocr"]) {
  test("abertura perdida durante consulta lenta de dispositivos dispara uma vez em " + mode, async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
    const { bot, sock } = fixture(t);
    if (mode === "manual") armCodes(bot);
    bot.groupState = "closed";
    let closed = true, finish, lookups = 0;
    sock.groupMetadata = async () => groupInfo(closed);
    sock.getUSyncDevices = () => new Promise(resolve => { lookups++; finish = resolve; });
    sock.assertSessions = async () => {};
    const warm = bot.startWarmKeepAlive("armado");
    await tick();
    assert.equal(lookups, 1);
    t.mock.timers.tick(bot.warmKeepAliveIntervalMs);
    await tick();
    assert.equal(sock.calls.length, 0);
    closed = false;
    t.mock.timers.tick(bot.warmKeepAliveIntervalMs);
    await tick();
    assert.equal(sock.calls.length, 1);
    assert.equal(lookups, 1);
    bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
    finish([{ jid: "111:4@s.whatsapp.net" }]);
    await warm;
    sock.receipt(sock.calls[0].messageId);
    await bot.activeSendCycle;
    assert.equal(sock.calls.length, 1);
    assert.equal(bot.getRoutes()[0].status, "sent");
    assert.equal(bot.getRoutes()[0].dispatchTimeline.openingSignal, "metadata_check");
    t.mock.timers.reset();
  });
}

test("a consulta de abertura não aceita outro grupo e reutiliza a resposta válida no preparo", async t => {
  const { bot, sock } = fixture(t);
  bot.groupState = "closed";
  sock.groupMetadata = async () => ({ ...groupInfo(false), id: "outra@g.us" });
  assert.equal(await bot.dispatchPreparedOcrIfGroupOpen("automatic", { refreshState: true }), false);
  assert.equal(bot.groupMetadataCache.has(group), false);
  let queries = 0;
  sock.groupMetadata = async () => { queries++; return groupInfo(true); };
  await bot.runWarmKeepAlive("timer");
  assert.equal(queries, 1);
  assert.equal(sock.calls.length, 0);
});

test("códigos armados recuperam uma abertura perdida pelo timer sem esperar nova mensagem", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  bot.groupMetadataCache.set(group, groupInfo(true));
  bot.lastFullMetadataWarmAt = Date.now();
  let queries = 0;
  sock.groupMetadata = async () => { queries++; return groupInfo(); };
  await Promise.all([bot.runWarmKeepAlive("timer"), bot.runWarmKeepAlive("timer")]);
  assert.equal(queries, 1);
  assert.equal(sock.calls.length, 1);
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(sock.calls.length, 1);
  assert.equal(bot.getRoutes()[0].dispatchTimeline.openingSignal, "metadata_check");
  assert.equal(bot.getRoutes()[0].status, "sent");
});

test("aviso do sistema exige fechamento anterior e confirma a permissão atual para enviar os códigos", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  bot.groupState = "open";
  bot.grupoJaFechouDepoisDoInicio = false;
  bot.scheduleClosingWarmup = () => {};
  const notice = () => bot.handleMessages([{ key: { remoteJid: group }, messageStubType: 26,
    messageStubParameters: ["off"] }], bot.activeConnectionId);
  sock.groupMetadata = async () => groupInfo();
  await notice();
  assert.equal(sock.calls.length, 0);
  sock.groupMetadata = async () => groupInfo(true);
  await notice();
  assert.equal(bot.groupState, "closed");
  assert.equal(sock.calls.length, 0);
  sock.groupMetadata = async () => ({ ...groupInfo(), participants: [] });
  await notice();
  assert.equal(sock.calls.length, 0);
  sock.groupMetadata = async () => groupInfo();
  await notice();
  assert.equal(sock.calls.length, 1);
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.getRoutes()[0].status, "sent");
});

test("resposta atrasada da checagem manual não vence fechamento oficial, parada ou troca de grupo", async t => {
  for (const change of ["close", "stop", "group"]) {
    const { bot, sock } = fixture(t);
    armCodes(bot);
    bot.scheduleClosingWarmup = () => {};
    let release;
    sock.groupMetadata = () => new Promise(resolve => { release = resolve; });
    const check = bot.runWarmKeepAlive("timer");
    if (change === "close") bot.handleGroupsUpdate([{ id: group, announce: true }], bot.activeConnectionId);
    if (change === "stop") bot.disableMonitoring();
    if (change === "group") bot.configStore.save({ grupoAlvoJid: "outro@g.us" });
    release(groupInfo());
    await check;
    assert.equal(sock.calls.length, 0);
  }
});

for (const mode of ["manual", "ocr"]) {
  test(`queda durante prioridade em ${mode} preserva o plano e ignora a autorização da conexão antiga`, async t => {
    const { bot, sock } = fixture(t);
    if (mode === "manual") armCodes(bot);
    bot.scheduleReconnect = () => { bot.status = "reconnecting"; };
    bot.groups = [{ id: group, name: "Rotas" }];
    let release, requests = 0;
    bot.dispatchGateRequester = () => ++requests === 1
      ? new Promise(resolve => { release = resolve; })
      : Promise.resolve({ token: "new", waitedMs: 0 });
    bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
    const firstCycle = bot.activeSendCycle;
    // Cover a disconnect both before and after the audit microtask.
    if (mode === "manual") await tick();
    assert.equal(sock.calls.length, 0);
    await bot.handleConnectionUpdate({ connection: "close", lastDisconnect: { error: Object.assign(new Error("closed"), { output: { statusCode: 408 } }) } }, bot.activeConnectionId);
    assert.equal(bot.monitoringEnabled, true);
    assert.equal(bot.activeSendCycle, undefined);
    assert.equal(bot.dispatchQueueStore.pending().length, 0);
    const next = transport();
    next.groupMetadata = async () => groupInfo();
    bot.sock = next;
    await bot.handleConnectionUpdate({ connection: "open" }, ++bot.activeConnectionId);
    await tick();
    assert.equal(requests, 2);
    assert.equal(next.calls.length, 1);
    assert.equal(next.calls[0].content.conversation, "Cliente A-1");
    next.receipt(next.calls[0].messageId);
    await bot.activeSendCycle;
    release({ token: "old", waitedMs: 600 });
    await firstCycle;
    assert.equal(sock.calls.length, 0);
    assert.equal(next.calls.length, 1);
    assert.equal(bot.getRoutes().filter(route => route.status === "sent").length, 1);
    assert.equal(bot.performanceMetrics.lastDispatchTimeline.deliveredMessages.length, 1);
    if (mode === "ocr") assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  });
}

test("socket fechado antes do primeiro relay mantém códigos armados para verificação posterior", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  bot.dispatchGateRequester = async () => {
    sock.ws.isOpen = false;
    return { token: "old", waitedMs: 100 };
  };
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await bot.activeSendCycle;
  assert.equal(sock.calls.length, 0);
  assert.equal(bot.monitoringEnabled, true);
  assert.equal(bot.grupoJaFechouDepoisDoInicio, true);
  sock.ws.isOpen = true;
  sock.groupMetadata = async () => groupInfo();
  bot.dispatchGateRequester = undefined;
  bot.lastOpeningSignalAt = Date.now() - 5000;
  await bot.runWarmKeepAlive("timer");
  await tick();
  assert.equal(sock.calls.length, 1);
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.getRoutes()[0].status, "sent");
});

test("queda após a escrita conserva o resultado incerto sem disparar novamente ao reconectar", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  bot.scheduleReconnect = () => { bot.status = "reconnecting"; };
  bot.groups = [{ id: group, name: "Rotas" }];
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  const first = bot.activeSendCycle;
  assert.equal(sock.calls.length, 1);
  await bot.handleConnectionUpdate({ connection: "close", lastDisconnect: { error: Object.assign(new Error("closed"), { output: { statusCode: 408 } }) } }, bot.activeConnectionId);
  await first;
  const next = transport();
  next.groupMetadata = async () => groupInfo();
  next.groupFetchAllParticipating = async () => ({ [group]: { ...groupInfo(), subject: "Rotas" } });
  bot.sock = next;
  await bot.handleConnectionUpdate({ connection: "open" }, ++bot.activeConnectionId);
  await tick();
  assert.equal(next.calls.length, 0);
  assert.deepEqual(bot.getRoutes()[0].dispatchTimeline.unconfirmedMessages, [1]);
});

test("o botão manual não anuncia um disparo se a conta mudar de grupo durante a consulta", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  bot.getCurrentInternalWarmState = () => "ready";
  sock.groupMetadata = async () => {
    bot.configStore.save({ grupoAlvoJid: "outro@g.us" });
    return groupInfo();
  };
  assert.equal(await bot.manualDispatch(), false);
  assert.equal(sock.calls.length, 0);
});

test("outro grupo já aberto não aproveita fechamento ou autorização do alvo anterior", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  bot.resolveConfiguredGroup = async () => {};
  bot.startWarmKeepAlive = async () => true;
  const other = "new@g.us";
  await bot.saveGroup("Novo", other, "Novo");
  bot.prepareSendPlan();
  assert.equal(bot.grupoJaFechouDepoisDoInicio, false);
  sock.groupMetadata = async () => ({ ...groupInfo(), id: other });
  await bot.runWarmKeepAlive("timer");
  assert.equal(sock.calls.length, 0);
  bot.scheduleClosingWarmup = () => {};
  let release;
  bot.dispatchGateRequester = () => new Promise(resolve => { release = resolve; });
  bot.handleGroupsUpdate([{ id: other, announce: true }, { id: other, announce: false }], bot.activeConnectionId);
  const previousCycle = bot.activeSendCycle;
  await bot.saveGroup("Rotas", group, "Rotas");
  release({ token: "stale", waitedMs: 600 });
  await previousCycle;
  assert.equal(sock.calls.length, 0);
  assert.equal(bot.dispatchQueueStore.pending().length, 0);
});

test("abertura oficial com código manual e recusa 420 revalida o grupo e exige confirmação do novo ID", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  const order = [];
  const changes = [];
  sock.authState = { keys: { set: async data => { changes.push(data); } } };
  bot.delay = async ms => { order.push(ms); };
  sock.groupMetadata = async jid => { order.push(jid); return groupInfo(); };
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  await tick();
  assert.equal(sock.calls.length, 1);
  assert.deepEqual(order, []);
  assert.deepEqual(changes, []);
  const first = sock.calls[0].messageId;
  sock.ack(first, "420");
  sock.status(first, 0);
  await tick();
  assert.deepEqual(order, [1000, group]);
  assert.deepEqual(changes, [{ "sender-key-memory": { [group]: null } }]);
  assert.equal(sock.calls.length, 2);
  const retry = sock.calls[1];
  assert.notEqual(first, retry.messageId);
  assert.deepEqual(retry.content, sock.calls[0].content);
  assert.equal(retry.useUserDevicesCache, false);
  assert.equal(retry.useCachedGroupMetadata, false);
  sock.ack(first);
  assert.equal(bot.getRoutes()[0].confirmedCount, 0);
  sock.ack(retry.messageId);
  await bot.activeSendCycle;
  assert.equal(bot.getRoutes()[0].status, "accepted");
  assert.deepEqual(bot.getRoutes()[0].sentMessageIds, [retry.messageId]);
  assert.equal(bot.getRoutes()[0].dispatchTimeline.retryUsed, true);
  assert.ok(bot.getRoutes()[0].dispatchTimeline.events.some(event => /420/.test(event.label)));
  sock.receipt(retry.messageId);
  assert.equal(bot.getRoutes()[0].status, "sent");
  assert.equal(sock.calls.length, 2);
});

test("420 no segundo código da imagem via messages.update não repete o primeiro", async t => {
  const { bot, sock, start } = fixture(t, 2);
  sock.groupMetadata = async () => groupInfo();
  sock.receipt(await start());
  await tick();
  sock.ev.emit("messages.update", [{ key: { id: sock.calls[1].messageId, fromMe: true, remoteJid: group },
    update: { status: 0, messageStubParameters: ["420"] } }]);
  await tick();
  assert.deepEqual(sock.calls.map(call => call.content.conversation), ["Cliente A-1", "Cliente B-2", "Cliente B-2"]);
  sock.receipt(sock.calls[2].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.getRoutes()[0].confirmedCount, 2);
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
});

test("nova recusa 420 encerra o lote com falha explícita, sem insistir nem liberar mais mensagens", async t => {
  const { bot, sock, start } = fixture(t, 2);
  sock.groupMetadata = async () => groupInfo();
  sock.ack(await start(), "420");
  await tick();
  sock.ack(sock.calls[1].messageId, "420");
  await bot.activeSendCycle;
  assert.equal(sock.calls.length, 2);
  assert.equal(bot.getRoutes()[0].status, "failed");
  assert.equal(bot.ocrRouteSelection.dispatchState, "failed");
  assert.ok(bot.logger.all().some(entry => /Nenhuma mensagem confirmada/.test(entry.message)));
  assert.equal(bot.monitoringEnabled, false);
});

for (const mode of ["ocr", "manual"]) {
  test(`420 com grupo fechado preserva ${mode} e aguarda uma nova abertura`, async t => {
    const { bot, sock } = fixture(t);
    if (mode === "manual") armCodes(bot);
    bot.scheduleClosingWarmup = () => {};
    sock.groupMetadata = async () => groupInfo(true);
    bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
    await tick();
    const cycle = bot.activeSendCycle;
    sock.ack(sock.calls[0].messageId, "420");
    await cycle;
    assert.equal(sock.calls.length, 1);
    assert.equal(bot.groupState, "closed");
    assert.equal(bot.monitoringEnabled, true);
    assert.equal(bot.getRoutes()[0].status, "failed");
    if (mode === "ocr") assert.equal(bot.ocrRouteSelection.dispatchState, "waiting");
    sock.groupMetadata = async () => groupInfo();
    bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
    await tick();
    assert.equal(sock.calls.length, 2);
    assert.deepEqual(sock.calls[1].content, sock.calls[0].content);
    sock.receipt(sock.calls[1].messageId);
    await bot.activeSendCycle;
    assert.equal(bot.getRoutes().filter(route => route.status === "sent").length, 1);
    if (mode === "ocr") assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
  });
}

for (const mode of ["ocr", "manual"]) {
  for (const reopened of [false, true]) {
    test(`420 chega depois de fechar o grupo em ${mode} com reabertura antecipada = ${reopened}`, async t => {
      const { bot, sock } = fixture(t);
      if (mode === "manual") armCodes(bot);
      bot.scheduleClosingWarmup = () => {};
      const announce = closed => bot.handleGroupsUpdate([{ id: group, announce: closed }], bot.activeConnectionId);
      sock.groupMetadata = async () => groupInfo();
      announce(false);
      await tick();
      const cycle = bot.activeSendCycle;
      announce(true);
      if (reopened) announce(false);
      assert.equal(sock.calls.length, 1);
      sock.ack(sock.calls[0].messageId, "420");
      await cycle;
      if (!reopened) {
        assert.equal(sock.calls.length, 1);
        assert.equal(bot.monitoringEnabled, true);
        if (mode === "ocr") assert.equal(bot.ocrRouteSelection.dispatchState, "waiting");
        announce(false);
      }
      await tick();
      assert.equal(sock.calls.length, 2);
      sock.receipt(sock.calls[1].messageId);
      await bot.activeSendCycle;
      assert.equal(bot.getRoutes().filter(route => route.status === "sent").length, 1);
      if (mode === "ocr") assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
    });
  }
}

test("420 não autoriza retry por cache, grupo errado, ausência de vínculo ou falha da consulta", async t => {
  for (const metadata of [{ ...groupInfo(), id: "outro@g.us" }, { ...groupInfo(), participants: [] },
    { ...groupInfo(), announce: undefined }, undefined]) {
    const { bot, sock, start } = fixture(t);
    bot.groupMetadataCache.set(group, groupInfo());
    bot.currentUserInTargetGroup = true;
    sock.groupMetadata = async () => {
      if (!metadata) throw new Error("timeout");
      return metadata;
    };
    sock.ack(await start(), "420");
    await bot.activeSendCycle;
    assert.equal(sock.calls.length, 1);
    assert.equal(bot.getRoutes()[0].status, "failed");
    assert.ok(!bot.getRoutes()[0].dispatchTimeline.retryUsed);
  }
});

test("recusa com solicitação para aguardar prevalece sobre updates simultâneos", async t => {
  const { bot, sock, start } = fixture(t);
  sock.ws.on("CB:ack,class:message", node => sock.ev.emit("messages.update", [{
    key: { id: node.attrs.id, remoteJid: group, fromMe: true }, update: { status: 0, messageStubParameters: ["420"] }
  }]));
  sock.groupMetadata = async () => groupInfo();
  const id = await start();
  sock.ws.emit("CB:ack,class:message", { tag: "ack", attrs: { class: "message", id, from: group, error: "420", retry_after: "60" } });
  await bot.activeSendCycle;
  assert.equal(sock.calls.length, 1);
  assert.equal(bot.getRoutes()[0].status, "failed");
  assert.ok(bot.logger.all().some(entry => /pediu para aguardar/.test(entry.message)));
});

test("fechamento e reabertura durante a conferência do 420 não duplicam a imagem", async t => {
  const { bot, sock, start } = fixture(t);
  bot.scheduleClosingWarmup = () => {};
  let release;
  sock.groupMetadata = () => new Promise(resolve => { release = resolve; });
  const id = await start();
  const rejected = bot.activeSendCycle;
  sock.ack(id, "420");
  await tick();
  bot.handleGroupsUpdate([{ id: group, announce: true }, { id: group, announce: false }], bot.activeConnectionId);
  await tick();
  release(groupInfo());
  await rejected;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sending");
  assert.equal(sock.calls.length, 2);
  sock.receipt(sock.calls[1].messageId);
  await bot.activeSendCycle;
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
});

test("parar, trocar a conexão ou mudar participantes durante a recuperação do 420 cancela o retry", async t => {
  for (const change of ["stop", "socket", "participants"]) {
    const { bot, sock, start } = fixture(t);
    sock.groupMetadata = async () => groupInfo();
    let release;
    sock.authState = { keys: { set: () => new Promise(resolve => { release = resolve; }) } };
    const id = await start();
    const cycle = bot.activeSendCycle;
    sock.ack(id, "420");
    await tick();
    if (change === "stop") bot.disableMonitoring();
    if (change === "socket") ++bot.activeConnectionId;
    if (change === "participants") bot.handleGroupParticipantsUpdate({ id: group }, bot.activeConnectionId);
    release();
    await cycle;
    assert.equal(sock.calls.length, 1);
    assert.equal(bot.getRoutes()[0].confirmedCount, 0);
  }
});

test("420 seguido de timeout no novo ID não gera outra tentativa e aceita um recibo tardio", async t => {
  const { bot, sock, start } = fixture(t);
  sock.groupMetadata = async () => groupInfo();
  const id = await start();
  bot.groupConfirmations.waitMs = 40;
  sock.ack(id, "420");
  await bot.activeSendCycle;
  assert.equal(sock.calls.length, 2);
  assert.equal(bot.getRoutes()[0].status, "failed");
  assert.deepEqual(bot.getRoutes()[0].dispatchTimeline.unconfirmedMessages, [1]);
  sock.receipt(sock.calls[1].messageId);
  assert.equal(bot.getRoutes()[0].status, "sent");
  assert.equal(bot.ocrRouteSelection.dispatchState, "sent");
});

test("aviso em texto não libera códigos no grupo fechado nem duplica o evento oficial", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  const notice = () => bot.handleMessages([{ key: { remoteJid: group }, message: { conversation: "Ainda não abriu" } }], bot.activeConnectionId);
  sock.groupMetadata = async () => groupInfo(true);
  await notice();
  assert.equal(sock.calls.length, 0);
  assert.equal(bot.groupState, "closed");
  let release;
  sock.groupMetadata = () => new Promise(resolve => { release = resolve; });
  const pending = notice();
  bot.handleGroupsUpdate([{ id: group, announce: false }], bot.activeConnectionId);
  assert.equal(sock.calls.length, 1);
  release(groupInfo());
  await pending;
  await tick();
  sock.receipt(sock.calls[0].messageId);
  await bot.activeSendCycle;
  assert.equal(sock.calls.length, 1);
  assert.equal(bot.getRoutes()[0].status, "sent");
});

test("disparo pelo botão não usa a abertura antiga se a permissão não puder ser consultada", async t => {
  const { bot, sock } = fixture(t);
  bot.getCurrentInternalWarmState = () => "ready";
  sock.groupMetadata = async () => { throw new Error("tempo esgotado"); };
  assert.equal(await bot.manualDispatch(), false);
  assert.equal(sock.calls.length, 0);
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

test("recibo positivo após fechar e reabrir consome o disparo manual, mesmo com outro aviso", async t => {
  const { bot, sock } = fixture(t);
  armCodes(bot);
  bot.scheduleClosingWarmup = () => {};
  const announce = closed => bot.handleGroupsUpdate([{ id: group, announce: closed }], bot.activeConnectionId);
  announce(false);
  await tick();
  const cycle = bot.activeSendCycle;
  assert.equal(await bot.manualDispatch(), false);
  announce(true);
  announce(false);
  sock.receipt(sock.calls[0].messageId);
  await cycle;
  announce(false);
  assert.equal(sock.calls.length, 1);
  assert.equal(bot.monitoringEnabled, false);
  assert.equal(bot.getRoutes()[0].status, "sent");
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
