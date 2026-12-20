const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { BotService } = require("../dist/bot/connection");
const isolated = require("../dist/bot/ocrIsolated");

function deferred() {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
}

function reading(rows) {
  const lines = rows.map((text, index) => {
    const words = text.split(" ").map((word, column) => ({ text: word, top: 40 + index * 40, left: column * 130, width: 100, height: 20, confidence: 95 }));
    return { text, words, top: 40 + index * 40, left: 0, width: 600, height: 20, confidence: 95 };
  });
  return { text: rows.join("\n"), lines, source: "fixture", variants: [0, 1].map((index) => ({ text: rows.join("\n"), lines: structuredClone(lines), source: `fixture-${index}` })) };
}

function createBot(t, email = "client@test.com") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "neighborhood-flow-"));
  const bot = new BotService({
    clientEmail: email,
    configPath: path.join(directory, "config.json"),
    routeStorePath: path.join(directory, "routes.json"),
    dispatchQueuePath: path.join(directory, "queue.json"),
    telemetryPath: path.join(directory, "telemetry.json"),
    ocrAnalysisHistoryPath: path.join(directory, "ocr.json"),
    logStorePath: path.join(directory, "logs.json")
  });
  bot.configStore.save({ targetDispatchMode: "ocr", nomeEnvio: "Cliente", grupoAlvoJid: "group@g.us", rotasMonitoradasDetalhadas: [{ cidade: "Cidade", bairro: "Centro" }, { cidade: "Cidade", bairro: "Jardim Azul" }] });
  bot.sock = {};
  bot.status = "connected";
  bot.monitoringEnabled = true;
  bot.preparedTargetDispatchMode = "ocr";
  bot.latestRouteImageSequence = 1;
  bot.downloadRouteImage = async () => Buffer.from(email);
  bot.rebuildPreparedRelayMessages = () => undefined;
  bot.emitSnapshot = () => undefined;
  bot.dispatchPreparedOcrIfGroupOpen = async () => false;
  const states = [];
  bot.dispatchRaceEventReporter = (event) => states.push(event);
  t.after(async () => {
    bot.cancelPendingRouteImageBatch();
    await bot.logger.flush();
    await bot.ocrAnalysisHistoryStore.flush();
    bot.dispatchQueueStore.flush();
    bot.routeStore.flush();
    bot.telemetryStore.flush();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { bot, states };
}

test("trava final bloqueia rota acima da condição individual salva", (t) => {
  const { bot } = createBot(t);
  bot.configStore.save({
    rotasMonitoradasDetalhadas: [
      { cidade: "", bairro: "Flamboyant", enabled: true, conditionMetric: "stops", conditionMax: 50 }
    ]
  });
  assert.match(bot.findOcrConditionViolation([
    { bairro: "Flamboyant", gaiola: "F-5", paradas: 57, pacotes: 118 }
  ]), /57 paradas.*máximo individual de 50/);
  assert.equal(bot.findOcrConditionViolation([
    { bairro: "Flamboyant", gaiola: "F-9", paradas: 50, pacotes: 119 }
  ]), undefined);
});

function mockReading(t, callback) {
  const original = isolated.readRouteImageOcrWithoutBlockingSocket;
  isolated.readRouteImageOcrWithoutBlockingSocket = callback;
  t.after(() => { isolated.readRouteImageOcrWithoutBlockingSocket = original; });
}

function batch(...ids) {
  return ids.map((messageId) => ({ messageId, msg: { key: { id: messageId } }, groupJid: "group@g.us" }));
}

test("aviso antes do álbum não corta fotos, duplicatas ou arquivos de imagem", async (t) => {
  const { bot } = createBot(t);
  bot.preparedTargetJid = "group@g.us";
  bot.armedAt = Date.now();
  const photo = (id, message, jid = "group@g.us") => ({ key: { id, remoteJid: jid }, message });
  const album = photo("album", { associatedChildMessage: { message: { imageMessage: {} } } });
  const downloaded = [];
  const dispatch = deferred();
  const preview = deferred();
  bot.createRouteImagePreview = async () => preview.promise;
  bot.downloadRouteImage = async (msg) => {
    downloaded.push(msg.key.id);
    return Buffer.from(msg.key.id);
  };
  mockReading(t, async (file) => reading([fs.readFileSync(file, "utf8") === "album" ? "A-1 Cidade Centro" : "B-2 Cidade Jardim Azul"]));
  const sent = [];
  bot.dispatchPreparedOcrIfGroupOpen = async (trigger, context) => {
    sent.push({ trigger, signal: context.openingSignal, messages: bot.pendingOcrMessages });
    dispatch.resolve();
  };
  await bot.handleMessages([
    photo("abertura", { conversation: "Grupo aberto" }), album, album,
    photo("arquivo", { documentMessage: { mimetype: "application/octet-stream", fileName: "Rotas.JPEG" } }),
    photo("externo", { imageMessage: {} }, "outro@g.us"),
    { ...photo("antiga", { imageMessage: {} }), messageTimestamp: Math.floor(Date.now() / 1000) - 3600 }
  ], bot.activeConnectionId);
  let timer;
  try {
    await Promise.race([dispatch.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Fila presa na prévia ou na abertura")), 2000);
    })]);
    await bot.handleMessages([album], bot.activeConnectionId);
    assert.deepEqual(downloaded, ["album", "arquivo"]);
    assert.equal(bot.hasQueuedRouteImageWork(), false);
    assert.deepEqual(sent, [{ trigger: "automatic", signal: "opening_message", messages: ["Cliente A-1", "Cliente B-2"] }]);
  } finally {
    clearTimeout(timer);
    bot.cancelPendingRouteImageBatch();
    preview.resolve("preview");
  }
});

test("falha no download do meio não apaga a primeira foto nem impede a terceira", async (t) => {
  const { bot } = createBot(t);
  const attempts = [];
  bot.downloadRouteImage = async (msg) => {
    attempts.push(msg.key.id);
    if (msg.key.id === "falha") throw new Error("download indisponível");
    return Buffer.from(msg.key.id);
  };
  bot.createRouteImagePreview = async (buffer) => "preview-" + buffer.toString();
  mockReading(t, async (file) => reading([fs.readFileSync(file, "utf8") === "primeira" ? "A-1 Cidade Centro" : "B-2 Cidade Jardim Azul"]));
  await bot.processRouteImageBatch(batch("primeira", "falha", "ultima"), 1);
  assert.deepEqual(attempts, ["primeira", "falha", "falha", "ultima"]);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1", "Cliente B-2"]);
  assert.equal(bot.ocrRouteSelection.imagePreviewUrl, "preview-primeira");
  assert.equal(bot.ocrRouteSelection.failedImages, 1);
  assert.equal(bot.ocrRouteSelection.status, "confirmed");
});

test("download vazio e leitura vazia são recuperados sem repetir a foto boa", async (t) => {
  const { bot } = createBot(t);
  let downloads = 0;
  const readings = [], stages = [];
  bot.emitSnapshot = () => stages.push(bot.ocrRouteSelection.progress?.stage);
  bot.downloadRouteImage = async (msg) => Buffer.from(++downloads === 1 ? "" : msg.key.id);
  mockReading(t, async (file, options) => {
    const name = fs.readFileSync(file, "utf8");
    readings.push([name, options.maxReadings, options.fastFirst]);
    if (name === "boa") return reading(["B-2 Cidade Jardim Azul"]);
    return options.maxReadings === 1 ? reading([]) : reading(["A-1 Cidade Centro"]);
  });
  await bot.processRouteImageBatch(batch("boa", "dificil"), 1);
  assert.deepEqual(readings, [["boa", 1, true], ["dificil", 1, true], ["dificil", 5, false]]);
  assert.equal(downloads, 3);
  assert.deepEqual(stages.filter((stage, i) => stage && stage !== stages[i - 1]),
    ["downloading", "retrying", "reading", "downloading", "reading", "retrying"]);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1", "Cliente B-2"]);
  assert.equal(bot.ocrRouteSelection.failedImages, 0);
});

test("falha do motor em uma foto não cancela o restante do lote", async (t) => {
  const { bot } = createBot(t);
  bot.downloadRouteImage = async (msg) => Buffer.from(msg.key.id);
  mockReading(t, async (file, options) => {
    if (fs.readFileSync(file, "utf8") === "quebrada" || options.maxReadings === 1) throw new Error("motor indisponível");
    return reading(["A-1 Cidade Centro"]);
  });
  await bot.processRouteImageBatch(batch("quebrada", "recuperada"), 1);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1"]);
  assert.equal(bot.ocrRouteSelection.failedImages, 1);
});

test("foto totalmente em branco informa o erro e pode ser lida novamente", async (t) => {
  const { bot } = createBot(t);
  let empty = true;
  mockReading(t, async () => reading(empty ? [] : ["A-1 Cidade Centro"]));
  await bot.processRouteImageBatch(batch("foto"), 1);
  assert.equal(bot.ocrRouteSelection.status, "error");
  assert.match(bot.ocrRouteSelection.message, /ler texto/);
  assert.deepEqual(bot.pendingOcrMessages, []);
  empty = false;
  await bot.processRouteImageBatch(batch("foto"), 1);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1"]);
});

test("queda de conexão no meio do download guarda só as pendentes e retoma sem duplicar", async (t) => {
  const { bot } = createBot(t);
  bot.preparedTargetJid = "group@g.us";
  const attempts = [];
  const waiting = deferred(), sent = deferred();
  const deliveries = [];
  bot.downloadRouteImage = async ({ key }) => {
    attempts.push(key.id);
    if (attempts.length === 2) {
      bot.status = "reconnecting";
      bot.sock = undefined;
    }
    if (!bot.sock) throw new Error("offline");
    return Buffer.from(key.id);
  };
  bot.emitSnapshot = () => {
    if (bot.ocrRouteSelection.progress?.stage === "reconnecting") waiting.resolve();
  };
  bot.dispatchPreparedOcrIfGroupOpen = async () => {
    deliveries.push([...bot.pendingOcrMessages]);
    sent.resolve();
  };
  mockReading(t, async (file) => reading([fs.readFileSync(file, "utf8") === "a" ? "A-1 Cidade Centro" : "B-2 Cidade Jardim Azul"]));
  const messages = ["a", "b"].map((id) => ({ key: { id, remoteJid: "group@g.us" }, message: { imageMessage: {} } }));
  await bot.handleMessages(messages, bot.activeConnectionId);
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("A fila não retomou")), 4000); });
  try {
    await Promise.race([waiting.promise, timeout]);
    assert.equal(deliveries.length, 0);
    assert.deepEqual(bot.pendingRouteImageBatch.map(item => item.messageId), ["b"]);
    await bot.handleMessages(messages, bot.activeConnectionId);
    assert.equal(bot.pendingRouteImageBatch.length, 1);
    bot.status = "connected";
    bot.sock = {};
    await Promise.race([sent.promise, timeout]);
    assert.deepEqual(deliveries, [["Cliente A-1", "Cliente B-2"]]);
    assert.equal(bot.processingImageIds.size, 0);
  } finally { clearTimeout(timer); }
});

test("a fila confere os metadados ao terminar mesmo se o aviso de abertura se perdeu", async (t) => {
  const { bot } = createBot(t);
  bot.preparedTargetJid = "group@g.us";
  bot.groupState = "closed";
  delete bot.dispatchPreparedOcrIfGroupOpen;
  bot.refreshGroupMetadata = async () => ({ announce: false });
  const sends = [];
  bot.enviarMensagensRapidas = () => {
    sends.push([...bot.pendingOcrMessages]);
    return true;
  };
  mockReading(t, async () => reading(["A-1 Cidade Centro"]));
  const photos = batch("foto");
  bot.routeImageBatchProcessing = true;
  await bot.processRouteImageBatch(photos, 1);
  assert.equal(sends.length, 0);
  bot.finishRouteImageBatch(photos);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sends, [["Cliente A-1"]]);
});

test("parada cancela uma leitura travada sem esperar o temporizador do OCR", async (t) => {
  const { bot } = createBot(t);
  const started = deferred(), last = deferred();
  mockReading(t, async () => { started.resolve(); return last.promise; });
  const work = bot.processRouteImageBatch(batch("abandonada"), 1);
  await started.promise;
  bot.disableMonitoring();
  let timer;
  try {
    await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Leitura continuou travada")), 1000);
    })]);
    assert.equal(bot.ocrRouteSelection.status, "error");
    assert.deepEqual(bot.pendingOcrMessages, []);
  } finally { clearTimeout(timer); last.resolve(reading(["A-1 Cidade Centro"])); }
});

function lowConfidenceReading() {
  const source = reading(["A-1 AT2026110700001 27 99 Campos Centro"]);
  source.variants = [source.variants[0]];
  for (const result of [source, ...source.variants]) for (const item of result.lines) {
    item.confidence = 20;
    for (const word of item.words) word.confidence = 20;
  }
  return source;
}

test("nota baixa em uma linha completa chega ao disparo automático sem leitura extra", async (t) => {
  const { bot } = createBot(t);
  bot.setMessageSettings("Cliente", [], ["Centro"], [{ cidade: "", bairro: "Centro" }], "ocr");
  const calls = [];
  mockReading(t, async (_imagePath, options) => { calls.push(options.maxReadings); return lowConfidenceReading(); });
  delete bot.dispatchPreparedOcrIfGroupOpen;
  bot.groupState = "open";
  const sent = [];
  // Exercise analysis, the final preference gate and the open-group dispatcher.
  // Replace only the WhatsApp transport with a recorded acknowledgement.
  bot.enviarMensagensRapidas = (_cycleId, trigger) => {
    assert.equal(trigger, "automatic");
    sent.push(...bot.pendingOcrMessages);
    bot.routeStore.create({
      id: "low-confidence-send", clientEmail: "client@test.com", groupJid: "group@g.us", groupName: "Rotas",
      mode: "target", trigger, messages: [...bot.pendingOcrMessages], sentMessageIds: ["sent-low-confidence"],
      confirmedCount: 1, totalCount: 1, status: "sent", ocr: bot.lastOcrInsight
    });
    bot.activeSendCycle = Promise.resolve();
    return true;
  };
  await bot.processRouteImageBatch(batch("low-confidence-image"), bot.latestRouteImageSequence);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [1]);
  assert.deepEqual(sent, ["Cliente A-1"]);
  assert.equal(bot.ocrRouteSelection.dispatchState, "accepted");
  assert.equal(bot.ocrRouteSelection.options[0].score, 20);
  assert.equal(bot.ocrRouteSelection.options[0].manualOnly, undefined);
  assert.equal(bot.routeStore.all()[0].confirmedCount, 1);
});

test("reajuste de confiança não ultrapassa o máximo de paradas configurado", async (t) => {
  const { bot } = createBot(t);
  bot.setMessageSettings("Cliente", [], ["Centro"], [{ cidade: "", bairro: "Centro" }], "ocr");
  bot.configStore.save({ ocrMaxStops: 10 });
  mockReading(t, async () => lowConfidenceReading());
  let sends = 0;
  bot.dispatchPreparedOcrIfGroupOpen = async () => { sends++; return true; };
  await bot.processRouteImageBatch(batch("low-confidence-over-limit"), bot.latestRouteImageSequence);
  assert.equal(sends, 0);
  assert.deepEqual(bot.pendingOcrMessages, []);
  assert.match(bot.ocrRouteSelection.message, /limite geral de 10/);
});

test("restrição regional persiste no caminho real e na trava final antes do automático", async (t) => {
  const { bot } = createBot(t);
  bot.setMessageSettings("Cliente", [], ["Centro"], [{ cidade: "", bairro: "Centro", regiao: "Campos - Tamandaré" }], "ocr");
  mockReading(t, async () => reading([
    "J-21 AT20261029BXC68 10 93 Campos - Centro Centro",
    "J-29 AT20261029BX07R 27 99 Campos - Tamandaré Centro"
  ]));
  await bot.processRouteImageBatch(batch("region-restricted"), bot.latestRouteImageSequence);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente J-29"]);
  assert.equal(bot.ocrRouteSelection.options[0].regiao, "Campos - Tamandaré");
  assert.equal(bot.findOcrConditionViolation(bot.ocrRouteSelection.options), undefined);
  assert.match(bot.findOcrConditionViolation([{ bairro: "Centro", regiao: "Campos - Centro" }]), /região/);
  assert.match(bot.findOcrConditionViolation([{ bairro: "Centro" }]), /região/);
  bot.saveRoutePreset("Centro Tamandaré", bot.configStore.load().rotasMonitoradasDetalhadas);
  assert.equal(bot.configStore.load().routePresets[0].routes[0].regiao, "Campos - Tamandaré");
  bot.configStore.save({ rotasMonitoradasDetalhadas: [
    { cidade: "", bairro: "Centro", regiao: "Campos - Tamandaré", conditionMetric: "stops", conditionMax: 30 },
    { cidade: "", bairro: "Centro", regiao: "Campos - Centro", conditionMetric: "stops", conditionMax: 5 }
  ] });
  assert.equal(bot.findOcrConditionViolation(bot.ocrRouteSelection.options), undefined);
  assert.match(bot.findOcrConditionViolation([{ bairro: "Centro", regiao: "Campos - Centro", paradas: 27 }]), /máximo individual de 5/);
});

test("a tabela sem cabeçalho prepara O-32 de Parque Santa Clara, sem disparar O-31 do mesmo cluster", async t => {
  const { bot } = createBot(t);
  const bairro = "Parque Santa Clara";
  const regiao = "Campos - Parque Santa Clara";
  bot.setMessageSettings("Cliente", [], [bairro], [{ cidade: "", bairro, regiao }], "ocr");
  mockReading(t, async (_path, options) => {
    const source = reading([
      "0-31 AT20261218FKMIK Campos - Parque Santa Clara Parque Santo Antônio",
      "0-32 AT20261218FKPNL Campos - Parque Santa Clara Parque Santa Clara"
    ]);
    for (const variant of [source, ...source.variants]) {
      for (const row of variant.lines) {
        row.words.forEach((word, i) => {
          word.left = [0, 89, 207, 255, 265, 305, 340, 420, 467, 505][i];
          word.width = word.text.length * 6;
          word.height = 11;
        });
      }
    }
    if (options.maxReadings === 1) source.variants = [source.variants[0]];
    return source;
  });
  await bot.processRouteImageBatch(batch("parque-santa-clara"), bot.latestRouteImageSequence);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente O-32"]);
  assert.equal(bot.ocrRouteSelection.options[0].regiao, regiao);
});

test("uma segunda opção pronta não pula a confirmação da letra O na primeira opção", async t => {
  const { bot } = createBot(t);
  bot.configStore.save({
    rotasMonitoradasDetalhadas: [{ bairro: "Parque Santa Clara" }, { bairro: "Flamboyant" }],
    ocrRouteChoiceMode: "preference", ocrCageMessageLimit: 1
  });
  const calls = [];
  mockReading(t, async (_path, options) => {
    calls.push(options.maxReadings);
    const source = reading([
      "0-32 AT20261218FKPNL 50 80 Campos - Parque Santa Clara Parque Santa Clara",
      "P-7 AT20261218FKPLQ 20 90 Campos - Caju Flamboyant"
    ]);
    if (options.maxReadings === 1) source.variants = [source.variants[0]];
    return source;
  });
  await bot.processRouteImageBatch(batch("confirmar-letra-o"), bot.latestRouteImageSequence);
  assert.deepEqual(calls, [1, 5]);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente O-32"]);
});

test("imagem prepara I-6 apenas na região escolhida para um bairro comum", async t => {
  const { bot } = createBot(t);
  bot.setMessageSettings("Cliente", [], ["Flamboyant"], [{ cidade: "", bairro: "Flamboyant", regiao: "Campos - Penha" }], "ocr");
  mockReading(t, async () => reading([
    "L-6 AT20261113COFPN 10 93 Campos - Caju Flamboyant",
    "1-6 AT20261113COFPL 27 99 Campos - Penha Flamboyant"
  ]));
  await bot.processRouteImageBatch(batch("region-flamboyant-i"), bot.latestRouteImageSequence);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente I-6"]);
  assert.equal(bot.ocrRouteSelection.options[0].regiao, "Campos - Penha");
  assert.equal(bot.findOcrConditionViolation(bot.ocrRouteSelection.options), undefined);
  assert.match(bot.findOcrConditionViolation([{ bairro: "Flamboyant", regiao: "Campos - Caju" }]), /região/);
  assert.match(bot.findOcrConditionViolation([{ bairro: "Flamboyant" }]), /região/);
});

test("a leitura rápida de Centro não elimina a conferência regional de Novo Jóquei", async t => {
  const { bot } = createBot(t);
  bot.configStore.save({ rotasMonitoradasDetalhadas: [
    { bairro: "Novo Joquei", regiao: "Campos - Penha" }, { bairro: "Centro" }
  ] });
  const calls = [];
  mockReading(t, async (_path, options) => {
    calls.push(options.maxReadings);
    const source = reading([
      "F-1 AT20261029BX01R 10 91 Campos - Caju Novo Jockey",
      "F-2 AT20261029BX02R 22 92 Campos - Penha Novo Jockey",
      "F-3 AT20261029BX03R 31 99 Campos - Tamandaré Centro"
    ]);
    // reading() spaces every token like a column. Novo and Jockey share
    // one BAIRRO cell, with a regular word gap inside that cell.
    for (const variant of [source, ...source.variants]) {
      for (const row of variant.lines.slice(0, 2)) row.words.at(-1).left = row.words.at(-2).left + 108;
    }
    if (options.maxReadings === 1) source.variants = [source.variants[0]];
    return source;
  });
  await bot.processRouteImageBatch(batch("novo-joquei-centro"), 1);
  assert.deepEqual(calls, [1, 5]);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente F-2", "Cliente F-3"]);
  assert.match(bot.findOcrConditionViolation([{ bairro: "Novo Jockey", regiao: "Campos - Caju" }]), /região/);
  assert.match(bot.findOcrConditionViolation([{ bairro: "Novo Jóquei" }]), /região/);
});

test("região de Novo Jóquei não exige leitura adicional para Centro sem restrição", async t => {
  const { bot } = createBot(t);
  bot.configStore.save({ rotasMonitoradasDetalhadas: [
    { bairro: "Novo Jóquei", regiao: "Campos - Penha" }, { bairro: "Centro" }
  ] });
  const calls = [];
  mockReading(t, async (_path, options) => {
    calls.push(options.maxReadings);
    const source = reading(["J-29 AT20261029BX07R 27 99 Campos - Tamandaré Centro"]);
    source.variants = [source.variants[0]];
    return source;
  });
  await bot.processRouteImageBatch(batch("centro-somente"), 1);
  assert.deepEqual(calls, [1]);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente J-29"]);
});

test("Centro fora da região configurada não prepara nenhuma mensagem automática", async (t) => {
  const { bot } = createBot(t);
  bot.configStore.save({ rotasMonitoradasDetalhadas: [{ cidade: "", bairro: "Centro", regiao: "Campos - Tamandaré" }] });
  mockReading(t, async () => reading(["J-21 AT20261029BXC68 10 93 Campos - Centro Centro"]));
  await bot.processRouteImageBatch(batch("outside-region"), 1);
  assert.deepEqual(bot.pendingOcrMessages, []);
  assert.notEqual(bot.ocrRouteSelection.status, "confirmed");
  assert.ok(bot.ocrRouteSelection.options.every((option) => option.manualOnly));
});

test("Centro ausente não aumenta leituras para os outros bairros", async (t) => {
  const { bot } = createBot(t);
  bot.configStore.save({ rotasMonitoradasDetalhadas: [{ bairro: "Centro", regiao: "Campos - Tamandaré" }, { bairro: "Parque Penha" }] });
  const calls = [];
  mockReading(t, async (_path, options) => {
    calls.push(options.maxReadings);
    const source = reading(["F-2 AT20261029BX07R 20 90 Campos - Parque Penha Parque Penha"]);
    source.variants = [source.variants[0]];
    return source;
  });
  await bot.processRouteImageBatch(batch("no-centro-fast"), 1);
  assert.deepEqual(calls, [1]);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente F-2"]);
});

test("Centro presente pede confirmação regional sem pular a preferência pela leitura rápida de outro bairro", async (t) => {
  const { bot } = createBot(t);
  bot.configStore.save({ rotasMonitoradasDetalhadas: [{ bairro: "Centro", regiao: "Campos - Tamandaré" }, { bairro: "Parque Penha" }] });
  const calls = [];
  mockReading(t, async (_path, options) => {
    calls.push(options.maxReadings);
    const source = reading(["J-29 AT20261029BX07R 27 99 Campos - Tamandaré Centro", "F-2 AT20261029BX08R 40 90 Campos - Parque Penha Parque Penha"]);
    if (options.maxReadings === 1) source.variants = [source.variants[0]];
    return source;
  });
  await bot.processRouteImageBatch(batch("centro-confirm"), 1);
  assert.deepEqual(calls, [1, 5]);
  assert.ok(bot.pendingOcrMessages.includes("Cliente J-29"));
});

test("IA envia todos os bairros encontrados na ordem de preferencia, sem romaneio", async (t) => {
  const { bot, states } = createBot(t);
  // The lower preference is the first physical row. Configuration order wins.
  mockReading(t, async (_imagePath, options) => {
    assert.equal(options.preferCageCrop, false);
    assert.equal(options.fastFirst, true);
    return reading(["B-2 Cidade Jardim Azul", "A-1 Cidade Centro"]);
  });
  bot.romaneioStore = { routes() { throw new Error("No romaneio should be read"); }, getSettings() { throw new Error("No ranking should be used"); } };
  await bot.processRouteImageBatch(batch("image-1"), 1);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1", "Cliente B-2"]);
  assert.equal(bot.ocrRouteSelection.options[0].bairro, "Centro");
  assert.equal(bot.ocrRouteSelection.options[1].bairro, "Jardim Azul");
  assert.equal(bot.ocrRouteSelection.status, "confirmed");
  assert.deepEqual(states.map((event) => event.state), ["processing", "ready"]);
});

test("IA respeita escolha de uma mensagem e nunca ultrapassa tres", async (t) => {
  const { bot } = createBot(t);
  bot.configStore.save({ ocrCageMessageLimit: 1 });
  mockReading(t, async () => reading(["A-1 Cidade Centro", "B-2 Cidade Jardim Azul"]));
  await bot.processRouteImageBatch(batch("limited-image"), 1);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1"]);

  bot.configStore.save({ ocrCageMessageLimit: 99 });
  assert.equal(bot.configStore.load().ocrCageMessageLimit, 3);
});

test("fotos sucessivas ficam reunidas e uma terceira sem preferencia nao apaga as rotas", async (t) => {
  const { bot } = createBot(t);
  bot.configStore.save({ ocrRouteChoiceMode: "preference", ocrCageMessageLimit: 3 });
  bot.downloadRouteImage = async (message) => Buffer.from(message.key.id);
  mockReading(t, async (imagePath) => {
    const imageId = fs.readFileSync(imagePath, "utf8");
    if (imageId === "foto-secundaria") return reading(["B-2 AT2026121200002 8 14 Cidade Jardim Azul"]);
    if (imageId === "foto-principal") return reading(["A-1 AT2026121200001 5 10 Cidade Centro"]);
    return reading(["Z-9 AT2026121200003 3 4 Cidade Bairro Desconhecido"]);
  });

  await bot.processRouteImageBatch(batch("foto-secundaria"), bot.latestRouteImageSequence);
  await bot.processRouteImageBatch(batch("foto-principal"), bot.latestRouteImageSequence);
  await bot.processRouteImageBatch(batch("foto-sem-preferencia"), bot.latestRouteImageSequence);

  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1", "Cliente B-2"]);
  assert.deepEqual(bot.lastOcrInsight.analysisOptions.map((option) => option.gaiola), ["A-1", "B-2"]);
  assert.equal(bot.ocrRouteSelection.status, "confirmed");
  assert.match(bot.ocrRouteSelection.message, /3 imagem\(ns\)/);
  assert.deepEqual(bot.lastOcrInsight.sourceAnalysisIds, [
    "client@test.com:foto-secundaria",
    "client@test.com:foto-principal",
    "client@test.com:foto-sem-preferencia"
  ]);
});

test("fotos diferentes do mesmo bairro mantem a gaiola com menos paradas", async (t) => {
  const { bot } = createBot(t);
  bot.setMessageSettings("Cliente", [], ["Centro"], [{ cidade: "", bairro: "Centro" }], "ocr", 3, 0, 0, "quantity", "stops");
  bot.downloadRouteImage = async (message) => Buffer.from(message.key.id);
  mockReading(t, async (imagePath) => fs.readFileSync(imagePath, "utf8") === "foto-mais-paradas"
    ? reading(["C-1 AT2026121200001 9 18 Cidade Centro"])
    : reading(["A-1 AT2026121200002 4 11 Cidade Centro"]));

  await bot.processRouteImageBatch(batch("foto-mais-paradas"), bot.latestRouteImageSequence);
  await bot.processRouteImageBatch(batch("foto-menos-paradas"), bot.latestRouteImageSequence);

  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1"]);
  assert.equal(bot.lastOcrInsight.analysisOptions[0].paradas, 4);
});

test("painel recebe previa compacta enquanto OCR usa a imagem completa", async (t) => {
  const { bot } = createBot(t);
  const sharp = require("sharp");
  const source = await sharp({ create: { width: 1200, height: 500, channels: 3, background: "white" } }).png().toBuffer();
  bot.downloadRouteImage = async () => source;
  const inputs = [];
  mockReading(t, async (imagePath, options) => {
    inputs.push({ original: fs.readFileSync(imagePath).equals(source), fast: options.fastFirst, crop: options.preferCageCrop });
    return reading(["A-1 Cidade Centro"]);
  });
  await bot.processRouteImageBatch(batch("preview"), 1);
  assert.deepEqual(inputs, [{ original: true, fast: true, crop: false }]);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1"]);
  assert.match(bot.ocrRouteSelection.imagePreviewUrl, /^data:image\/jpeg;base64,/);
});

test("bairro repetido usa a primeira gaiola e continua para os demais bairros", async (t) => {
  const { bot, states } = createBot(t);
  mockReading(t, async () => reading(["A-1 Cidade Centro", "B-2 Cidade Centro", "C-3 Cidade Jardim Azul"]));
  await bot.processRouteImageBatch(batch("ambiguous"), 1);
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente A-1", "Cliente C-3"]);
  assert.equal(bot.ocrRouteSelection.status, "confirmed");
  assert.deepEqual(states.map((event) => event.state), ["processing", "ready"]);
});

test("parar durante download descarta a analise e nao prepara envio", async (t) => {
  const { bot, states } = createBot(t);
  const downloadStarted = deferred();
  const downloadRelease = deferred();
  bot.downloadRouteImage = async () => { downloadStarted.resolve(); await downloadRelease.promise; return Buffer.from("fixture"); };
  mockReading(t, async () => { throw new Error("OCR must not start after stop"); });
  const analysis = bot.processRouteImageBatch(batch("cancelled"), 1);
  await downloadStarted.promise;
  bot.disableMonitoring();
  downloadRelease.resolve();
  await analysis;
  assert.deepEqual(bot.pendingOcrMessages, []);
  assert.equal(bot.ocrRouteSelection.status, "error");
  assert.match(bot.ocrRouteSelection.message, /interrompida/);
  assert.deepEqual(states.map((event) => event.state), ["processing", "unavailable"]);
});

test("analise recebida sem conexao termina com erro em vez de ficar processando", async (t) => {
  const { bot } = createBot(t);
  bot.sock = undefined;
  await bot.processRouteImageBatch(batch("offline-before-ocr"), 1);
  assert.equal(bot.ocrRouteSelection.status, "error");
  assert.match(bot.ocrRouteSelection.message, /conexão mudou/);
  assert.deepEqual(bot.pendingOcrMessages, []);
});

test("parar enquanto a leitura OCR aguarda encerra a análise sem deixar o popup preso", async (t) => {
  const { bot } = createBot(t);
  const ocrStarted = deferred();
  const releaseOcr = deferred();
  mockReading(t, async () => { ocrStarted.resolve(); await releaseOcr.promise; return reading(["A-1 Cidade Centro"]); });
  const analysis = bot.processRouteImageBatch(batch("stop-during-ocr"), 1);
  await ocrStarted.promise;
  bot.disableMonitoring();
  releaseOcr.resolve();
  await analysis;
  assert.equal(bot.ocrRouteSelection.status, "error");
  assert.match(bot.ocrRouteSelection.message, /interrompida/);
  assert.deepEqual(bot.pendingOcrMessages, []);
});

test("dois clientes com a mesma imagem usam temporarios independentes", async (t) => {
  const first = createBot(t, "first@test.com");
  const second = createBot(t, "second@test.com");
  const secondReadingStarted = deferred();
  const releaseSecond = deferred();
  const paths = [];
  mockReading(t, async (imagePath) => {
    paths.push(imagePath);
    const contents = fs.readFileSync(imagePath, "utf8");
    if (contents === "first@test.com") await secondReadingStarted.promise;
    else { secondReadingStarted.resolve(); await releaseSecond.promise; }
    assert.equal(fs.readFileSync(imagePath, "utf8"), contents);
    return reading(["A-1 Cidade Centro"]);
  });
  const firstAnalysis = first.bot.processRouteImageBatch(batch("shared-id"), 1);
  const secondAnalysis = second.bot.processRouteImageBatch(batch("shared-id"), 1);
  await firstAnalysis;
  releaseSecond.resolve();
  await secondAnalysis;
  assert.equal(new Set(paths).size, 2);
  assert.ok(paths.every((file) => !fs.existsSync(file)));
  assert.deepEqual(first.bot.pendingOcrMessages, ["Cliente A-1"]);
  assert.deepEqual(second.bot.pendingOcrMessages, ["Cliente A-1"]);
});

test("ordem de chegada das fotos nao altera identidade do evento entre clientes", async (t) => {
  const { bot, states } = createBot(t);
  mockReading(t, async () => reading(["A-1 Cidade Centro"]));
  await bot.processRouteImageBatch(batch("image-b", "image-a"), 1);
  assert.equal(states[0].eventKey, "image-a+image-b");
  assert.equal(bot.lastOcrInsight.analysisId, "client@test.com:image-a+image-b");
});

test("IA pode operar sem bairros preferidos para oferecer revisao manual", async (t) => {
  const { bot } = createBot(t);
  bot.configStore.save({ rotasMonitoradasDetalhadas: [], rotasMonitoradas: [], ocrSelectionMode: "cages", ocrDesiredCages: ["A-1"] });
  assert.equal(bot.hasReadyMessages(), true);
});

test("rota sem preferencia segura aparece para confirmacao manual e corrige F-2u", async (t) => {
  const { bot, states } = createBot(t);
  bot.configStore.save({ rotasMonitoradasDetalhadas: [], rotasMonitoradas: [] });
  mockReading(t, async () => reading([
    "ROTA AT SPR CLUSTER BAIRRO",
    "F-2u AT20261002AJK75 116 Campos - Parque Aurora Parque Aurora"
  ]));

  await bot.processRouteImageBatch(batch("manual-fallback"), 1);

  assert.equal(bot.ocrRouteSelection.status, "ready");
  assert.equal(bot.ocrRouteSelection.options.length, 1);
  assert.equal(bot.ocrRouteSelection.options[0].gaiola, "F-24");
  assert.equal(bot.ocrRouteSelection.options[0].manualOnly, true);
  assert.deepEqual(bot.pendingOcrMessages, []);
  assert.deepEqual(states.map((event) => event.state), ["processing", "unavailable"]);

  await bot.confirmOcrRouteSelection([bot.ocrRouteSelection.options[0].id]);
  assert.equal(bot.ocrRouteSelection.status, "confirmed");
  assert.deepEqual(bot.pendingOcrMessages, ["Cliente F-24"]);
});

test("grupo aberto troca a analise para sucesso somente apos confirmacao do envio", async (t) => {
  const { bot } = createBot(t);
  delete bot.dispatchPreparedOcrIfGroupOpen;
  const analysisId = "client@test.com:success-image";
  bot.groupState = "open";
  bot.pendingOcrMessages = ["Cliente F-30"];
  bot.preparedMessages = ["Cliente F-30"];
  bot.lastOcrInsight = { analysisId, source: "fixture", code: "F-30", processedAt: new Date().toISOString() };
  bot.ocrRouteSelection = {
    status: "confirmed", analysisId, options: [], preparedMessages: ["Cliente F-30"], dispatchState: "waiting"
  };
  let acknowledged = false;
  bot.routeStore.all = () => acknowledged ? [{ ocr: { analysisId }, confirmedCount: 1 }] : [];
  const sendCycle = deferred();
  bot.enviarMensagensRapidas = () => {
    bot.activeSendCycle = sendCycle.promise;
    return true;
  };

  assert.equal(await bot.dispatchPreparedOcrIfGroupOpen("manual"), true);
  assert.equal(bot.ocrRouteSelection.dispatchState, "sending");
  acknowledged = true;
  sendCycle.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bot.ocrRouteSelection.dispatchState, "accepted");
  assert.match(bot.ocrRouteSelection.message, /aceitou 1\/1/);
  assert.ok(bot.ocrRouteSelection.dispatchCompletedAt);
});
