const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { BotService, QR_CODE_LIFETIME_MS } = require("../dist/bot/connection.js");

function createBot() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bot-qr-"));
  const authDir = path.join(directory, "auth");
  const bot = new BotService({
    authDir,
    configPath: path.join(directory, "config.json"),
    routeStorePath: path.join(directory, "routes.json"),
    dispatchQueuePath: path.join(directory, "queue.json"),
    telemetryPath: path.join(directory, "telemetry.json"),
    logStorePath: path.join(directory, "logs.json"),
    clientEmail: "cliente@teste.com"
  });
  return { bot, authDir, directory };
}

test("QR permanece válido por 60 segundos e informa sua geração", async () => {
  const { bot, directory } = createBot();
  try {
    bot.activeConnectionId = 3;
    const before = Date.now();

    await bot.handleConnectionUpdate({ qr: "qr-atual" }, 3);

    const snapshot = bot.getSnapshot();
    const generatedAt = new Date(snapshot.qrGeneratedAt).getTime();
    const expiresAt = new Date(snapshot.qrExpiresAt).getTime();
    assert.equal(QR_CODE_LIFETIME_MS, 60_000);
    assert.equal(snapshot.status, "waiting_qr");
    assert.equal(snapshot.qrCode, "qr-atual");
    assert.equal(snapshot.qrAttempt, 1);
    assert.ok(generatedAt >= before);
    assert.equal(expiresAt - generatedAt, QR_CODE_LIFETIME_MS);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("QR novo substitui o anterior sem manter validade antiga", async () => {
  const { bot, directory } = createBot();
  try {
    bot.activeConnectionId = 8;
    await bot.handleConnectionUpdate({ qr: "qr-antigo" }, 8);
    const firstExpiry = bot.getSnapshot().qrExpiresAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await bot.handleConnectionUpdate({ qr: "qr-novo" }, 8);

    const snapshot = bot.getSnapshot();
    assert.equal(snapshot.qrCode, "qr-novo");
    assert.equal(snapshot.qrAttempt, 2);
    assert.ok(new Date(snapshot.qrExpiresAt).getTime() > new Date(firstExpiry).getTime());
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("confirmação de leitura remove o QR e salva a sessão imediatamente", async () => {
  const { bot, directory } = createBot();
  try {
    let saves = 0;
    bot.activeConnectionId = 4;
    bot.saveCredsNow = async () => {
      saves += 1;
    };
    await bot.handleConnectionUpdate({ qr: "qr-lido" }, 4);

    await bot.handleConnectionUpdate({ isNewLogin: true }, 4);

    const snapshot = bot.getSnapshot();
    assert.equal(snapshot.qrCode, "");
    assert.equal(snapshot.qrGeneratedAt, undefined);
    assert.equal(snapshot.qrExpiresAt, undefined);
    assert.equal(snapshot.status, "reconnecting");
    assert.equal(saves, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("atualizações próximas da sessão são salvas em série", async () => {
  const { bot, directory } = createBot();
  try {
    let saves = 0;
    let activeSaves = 0;
    let maxActiveSaves = 0;
    let releaseFirst;
    bot.saveCredsNow = async () => {
      saves += 1;
      activeSaves += 1;
      maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
      if (saves === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      activeSaves -= 1;
    };
    bot.credsSaveDirty = true;
    const first = bot.flushCreds();
    await new Promise((resolve) => setImmediate(resolve));
    bot.scheduleCredsSave();
    const second = bot.flushCreds();
    releaseFirst();

    await Promise.all([first, second]);

    assert.equal(saves, 2);
    assert.equal(maxActiveSaves, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("socket fechado nunca deixa QR vencido visível e persiste antes de reiniciar", async () => {
  const { bot, directory } = createBot();
  try {
    let saves = 0;
    let reconnect;
    bot.activeConnectionId = 6;
    bot.saveCredsNow = async () => {
      saves += 1;
    };
    bot.isRestartRequired = () => true;
    bot.isFatalRuntimeError = () => false;
    bot.isConnectionConflict = () => false;
    bot.isQrRefAttemptLimit = () => false;
    bot.isInvalidSession = () => false;
    bot.scheduleReconnect = (freshQr) => {
      reconnect = freshQr;
    };
    bot.sock = {
      ev: { removeAllListeners: () => undefined },
      end: () => undefined,
      ws: { close: () => undefined }
    };
    await bot.handleConnectionUpdate({ qr: "qr-que-nao-pode-ficar" }, 6);

    await bot.handleConnectionUpdate({
      connection: "close",
      lastDisconnect: { error: new Error("restart required") }
    }, 6);

    const snapshot = bot.getSnapshot();
    assert.equal(snapshot.qrCode, "");
    assert.equal(snapshot.qrExpiresAt, undefined);
    assert.equal(saves, 1);
    assert.equal(reconnect, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("regenerar QR apaga tentativa parcial antes de abrir outro socket", async () => {
  const { bot, authDir, directory } = createBot();
  try {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), "{}");
    let stopped = 0;
    let started = 0;
    bot.status = "waiting_qr";
    bot.sock = { authState: { creds: { registered: false } } };
    bot.stop = async () => {
      stopped += 1;
      bot.status = "disconnected";
      bot.sock = undefined;
    };
    bot.start = async () => {
      started += 1;
    };

    await bot.refreshQrCode();

    assert.equal(stopped, 1);
    assert.equal(started, 1);
    assert.equal(fs.existsSync(authDir), false);
    assert.equal(bot.getSnapshot().qrCode, "");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("erro transitório com palavra invalid não é confundido com logout", () => {
  const { bot, directory } = createBot();
  try {
    assert.equal(bot.isInvalidSession(undefined, "invalid frame received from websocket"), false);
    assert.equal(bot.isInvalidSession(undefined, "invalid session"), true);
    assert.equal(bot.isInvalidSession(undefined, "logged out"), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("quedas sem código preservam a sessão e continuam reconectando", async () => {
  const { bot, authDir, directory } = createBot();
  try {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), "{}");
    bot.activeConnectionId = 9;
    bot.isFatalRuntimeError = () => false;
    bot.isRestartRequired = () => false;
    bot.isConnectionConflict = () => false;
    bot.isQrRefAttemptLimit = () => false;
    bot.isInvalidSession = () => false;
    let reconnects = 0;
    bot.scheduleReconnect = () => {
      reconnects += 1;
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      bot.sock = {
        ev: { removeAllListeners: () => undefined },
        end: () => undefined,
        ws: { close: () => undefined }
      };
      await bot.handleConnectionUpdate({
        connection: "close",
        lastDisconnect: { error: new Error("socket closed without status") }
      }, 9);
    }

    assert.equal(reconnects, 3);
    assert.notEqual(bot.getSnapshot().status, "error");
    assert.equal(fs.existsSync(path.join(authDir, "creds.json")), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("explicit WhatsApp logout is the only automatic auth reset", async () => {
  const { bot, authDir, directory } = createBot();
  try {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), '{"registered":true}');
    bot.autoClearInvalidSession = true;
    bot.authWasRegistered = true;
    bot.activeConnectionId = 20;
    bot.isFatalRuntimeError = () => false;
    let reconnect;
    bot.scheduleReconnect = (freshQr) => { reconnect = freshQr; };
    bot.sock = { ev: { removeAllListeners: () => undefined }, end: () => undefined, ws: { close: () => undefined } };
    const error = new Error("logged out");
    error.output = { statusCode: 401 };

    await bot.handleConnectionUpdate({ connection: "close", lastDisconnect: { error } }, 20);

    assert.equal(fs.existsSync(path.join(authDir, "creds.json")), false);
    assert.equal(bot.authWasRegistered, false);
    assert.equal(reconnect, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
test("bad session preserves paired credentials instead of forcing a new QR", async () => {
  const { bot, authDir, directory } = createBot();
  try {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), '{"registered":true}');
    bot.autoClearInvalidSession = true;
    bot.authWasRegistered = true;
    bot.activeConnectionId = 21;
    bot.isFatalRuntimeError = () => false;
    bot.sock = { ev: { removeAllListeners: () => undefined }, end: () => undefined, ws: { close: () => undefined } };
    const error = new Error("bad session");
    error.output = { statusCode: 500 };

    await bot.handleConnectionUpdate({ connection: "close", lastDisconnect: { error } }, 21);

    assert.equal(fs.existsSync(path.join(authDir, "creds.json")), true);
    assert.equal(bot.status, "error");
    assert.match(bot.error, /credenciais foram preservadas/i);
    assert.equal(bot.authWasRegistered, true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("unclassified stream error mapped to 500 keeps reconnecting with saved auth", async () => {
  const { bot, authDir, directory } = createBot();
  try {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), '{"registered":true}');
    bot.autoClearInvalidSession = true;
    bot.authWasRegistered = true;
    bot.activeConnectionId = 23;
    bot.isFatalRuntimeError = () => false;
    let reconnect;
    bot.scheduleReconnect = (freshQr) => { reconnect = freshQr; };
    bot.sock = { ev: { removeAllListeners: () => undefined }, end: () => undefined, ws: { close: () => undefined } };
    const error = new Error("Stream Errored (unknown)");
    error.output = { statusCode: 500 };

    await bot.handleConnectionUpdate({ connection: "close", lastDisconnect: { error } }, 23);

    assert.equal(bot.isInvalidSession(500, error.message), false);
    assert.equal(fs.existsSync(path.join(authDir, "creds.json")), true);
    assert.equal(reconnect, false);
    assert.notEqual(bot.status, "error");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("QR attempt timeout preserves a session already paired", async () => {
  const { bot, authDir, directory } = createBot();
  try {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), '{"registered":true}');
    bot.authWasRegistered = true;
    bot.activeConnectionId = 22;
    bot.isFatalRuntimeError = () => false;
    let reconnect;
    bot.scheduleReconnect = (freshQr) => { reconnect = freshQr; };
    bot.sock = { ev: { removeAllListeners: () => undefined }, end: () => undefined, ws: { close: () => undefined } };
    const error = new Error("QR refs attempts ended");
    error.output = { statusCode: 408 };

    await bot.handleConnectionUpdate({ connection: "close", lastDisconnect: { error } }, 22);

    assert.equal(fs.existsSync(path.join(authDir, "creds.json")), true);
    assert.equal(reconnect, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("passive socket probe failures never close a live websocket", () => {
  const { bot, directory } = createBot();
  try {
    let ends = 0;
    const socket = { end: () => { ends += 1; } };
    bot.sock = socket;
    bot.status = "connected";
    bot.groupState = "closed";
    bot.socketProbeFailures = 3;
    bot.lastSocketActivityAt = Date.now() - 60_000;
    bot.lastOpeningSignalAt = 0;

    bot.recoverUnresponsiveSocket(socket);

    assert.equal(ends, 0);
    assert.equal(bot.status, "connected");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
test("erro 405 preserva credenciais, invalida a revisão e tenta outra automaticamente", async () => {
  const { bot, authDir, directory } = createBot();
  try {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), "{} ");
    bot.activeConnectionId = 10;
    bot.isFatalRuntimeError = () => false;
    let reconnects = 0;
    bot.scheduleReconnect = () => { reconnects += 1; };
    bot.sock = {
      ev: { removeAllListeners: () => undefined },
      end: () => undefined,
      ws: { close: () => undefined }
    };
    const error = new Error("Connection Failure");
    error.output = { statusCode: 405 };

    await bot.handleConnectionUpdate({ connection: "close", lastDisconnect: { error } }, 10);

    assert.equal(reconnects, 1);
    assert.equal(fs.readFileSync(path.join(authDir, "creds.json"), "utf8"), "{} ");
    assert.equal(bot.getSnapshot().status, "disconnected");
    assert.equal(bot.getSnapshot().error, "");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("falha inicial transitória preserva a sessão e agenda recuperação automática", async () => {
  const { bot, authDir, directory } = createBot();
  try {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), "{} ");
    let reconnects = 0;
    bot.connect = async () => { throw new Error("temporary DNS failure"); };
    bot.isFatalRuntimeError = () => false;
    bot.scheduleReconnect = () => { reconnects += 1; };

    await bot.start();

    assert.equal(reconnects, 1);
    assert.equal(fs.readFileSync(path.join(authDir, "creds.json"), "utf8"), "{} ");
    assert.equal(bot.getSnapshot().status, "error");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("reconexão usa backoff exponencial com jitter e não abandona sessão válida", () => {
  const { bot, directory } = createBot();
  const originalSetTimeout = global.setTimeout;
  const originalRandom = Math.random;
  const delays = [];
  try {
    global.setTimeout = (_callback, delay) => {
      delays.push(delay);
      return { unref() {} };
    };
    Math.random = () => 0.5;

    for (let attempt = 0; attempt < 7; attempt += 1) bot.scheduleReconnect(false);
    assert.deepEqual(delays.filter((delay) => delay >= 1000), [5000, 10000, 20000, 40000, 80000, 160000, 300000]);

    assert.equal(delays.filter((delay) => delay >= 1000).length, 7);
    assert.equal(bot.getSnapshot().status, "reconnecting");
    assert.equal(bot.getSnapshot().error, "");
  } finally {
    global.setTimeout = originalSetTimeout;
    Math.random = originalRandom;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
