const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const test = require("node:test");
const { createWhatsAppVersionResolver, parseWhatsAppVersion } = require("../dist/bot/versionLookup.js");

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wa-version-"));
  const cachePath = path.join(directory, "shared", "wa-version.json");
  return { directory, cachePath, close: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

function resolver(cachePath, fetchVersion, options = {}) {
  return createWhatsAppVersionResolver({ cachePath, fetchVersion, operationTimeoutMs: 1000, fetchTimeoutMs: 500, sleep: async () => undefined, random: () => 0.5, ...options });
}

test("versão oficial válida é validada, persistida e registrada como aceita só após open", async t => {
  const f = fixture(); t.after(f.close);
  let calls = 0;
  const lookup = resolver(f.cachePath, async () => { calls += 1; return { version: [2, 3000, 1056670190], isLatest: true }; });
  const result = await lookup.resolve();
  assert.deepEqual(result.version, [2, 3000, 1056670190]);
  assert.equal(result.origin, "whatsapp-web");
  assert.equal(result.lastAcceptedAt, undefined);
  assert.equal(calls, 1);
  await lookup.markAccepted(result.version);
  assert.ok(JSON.parse(fs.readFileSync(f.cachePath, "utf8")).accepted);
});

test("consulta que passa de cinco segundos ainda pode concluir dentro do limite configurado", async t => {
  const f = fixture(); t.after(f.close);
  const startedAt = Date.now();
  const lookup = resolver(f.cachePath, async () => {
    await new Promise(resolve => setTimeout(resolve, 5100));
    return { version: [2, 3000, 1056670191], isLatest: true };
  }, { fetchTimeoutMs: 6000, operationTimeoutMs: 7000 });
  const result = await lookup.resolve();
  assert.equal(result.origin, "whatsapp-web");
  assert.ok(Date.now() - startedAt >= 5000);
});

test("timeout aborta a requisição e classifica a causa", async t => {
  const f = fixture(); t.after(f.close);
  let signal;
  const lookup = resolver(f.cachePath, ({ signal: received }) => {
    signal = received;
    return new Promise((resolve, reject) => received.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
  }, { fetchTimeoutMs: 25, operationTimeoutMs: 50, maxAttempts: 1 });
  await assert.rejects(lookup.resolve(), error => error.causeCode === "timeout" && error.attempts === 1);
  assert.equal(signal.aborted, true);
});

test("falha transitória é repetida e recuperada sem repetir indefinidamente", async t => {
  const f = fixture(); t.after(f.close);
  let calls = 0;
  const lookup = resolver(f.cachePath, async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" });
    return { version: [2, 3000, 1056670192], isLatest: true };
  }, { maxAttempts: 3 });
  assert.equal((await lookup.resolve()).origin, "whatsapp-web");
  assert.equal(calls, 2);
});

test("indisponibilidade usa última versão aceita no cache persistente inclusive após recriar o resolver", async t => {
  const f = fixture(); t.after(f.close);
  const known = resolver(f.cachePath, async () => ({ version: [2, 3000, 1056670193], isLatest: true }));
  const resolved = await known.resolve();
  await known.markAccepted(resolved.version);
  let calls = 0;
  const afterRestart = resolver(f.cachePath, async () => { calls += 1; throw Object.assign(new Error("Failed to fetch sw.js: Service Unavailable"), { output: { statusCode: 503 } }); }, {
    cacheTtlMs: 0, maxAttempts: 2, maxFallbackAgeMs: 60_000
  });
  const fallback = await afterRestart.resolve();
  assert.equal(fallback.origin, "accepted-cache");
  assert.deepEqual(fallback.version, resolved.version);
  assert.ok(fallback.lastAcceptedAt);
  assert.equal(calls, 2);
});

test("cache expirado, inválido ou rejeitado não é usado como fallback", async t => {
  const f = fixture(); t.after(f.close);
  const state = {
    schemaVersion: 1,
    latest: { version: [2, 3000, 1056670194], at: new Date(Date.now() - 86_400_000).toISOString() },
    accepted: { version: [2, 3000, 1056670194], at: new Date(Date.now() - 86_400_000).toISOString() },
    rejected: {}
  };
  fs.mkdirSync(path.dirname(f.cachePath), { recursive: true });
  fs.writeFileSync(f.cachePath, JSON.stringify(state));
  const expired = resolver(f.cachePath, async () => { throw new Error("getaddrinfo ENOTFOUND"); }, {
    cacheTtlMs: 0, maxFallbackAgeMs: 60_000, maxAttempts: 1
  });
  await assert.rejects(expired.resolve(), /DNS|dns|ENOTFOUND/i);
  await expired.markRejected([2, 3000, 1056670194]);
  assert.equal(JSON.parse(fs.readFileSync(f.cachePath, "utf8")).latest, undefined);

  fs.writeFileSync(f.cachePath, "{cache quebrado");
  const repaired = resolver(f.cachePath, async () => ({ version: [2, 3000, 1056670199], isLatest: true }));
  assert.equal((await repaired.resolve()).origin, "whatsapp-web");
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cachePath, "utf8")).latest.version, [2, 3000, 1056670199]);
});

test("diagnósticos separam erros HTTP, TLS e parsing sem imprimir dados de autenticação", async t => {
  const f = fixture(); t.after(f.close);
  const cases = [
    ["http", async () => ({ isLatest: false, error: Object.assign(new Error("Bad Request"), { output: { statusCode: 400 } }) })],
    ["tls", async () => { throw Object.assign(new Error("certificate verify failed"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }); }],
    ["parse", async () => ({ isLatest: false, error: new Error("Could not find client_revision in fetched content") })]
  ];
  for (const [expectedCause, fetchVersion] of cases) {
    const logs = [];
    const lookup = resolver(path.join(f.directory, `${expectedCause}.json`), fetchVersion, { maxAttempts: 1, logger: message => logs.push(message) });
    await assert.rejects(lookup.resolve(), error => error.causeCode === expectedCause);
    assert.ok(logs.some(message => message.includes(`causa=${expectedCause}`)));
  }
});

test("versão manual válida é explícita; inválida e anteriormente rejeitada são recusadas", async t => {
  const f = fixture(); t.after(f.close);
  assert.deepEqual(parseWhatsAppVersion("2.3000.1056670195"), [2, 3000, 1056670195]);
  for (const invalid of ["2.3000", "2.3000.-1", "latest", "2.3.4.5", "0.3000.5"]) assert.equal(parseWhatsAppVersion(invalid), undefined);
  assert.throws(() => resolver(f.cachePath, async () => ({}), { manualVersion: "latest" }), /WA_WEB_VERSION inválida/);
  const manual = resolver(f.cachePath, async () => { throw new Error("must not be called"); }, { manualVersion: "2.3000.1056670195" });
  assert.equal((await manual.resolve()).origin, "manual");
  await manual.markRejected([2, 3000, 1056670195]);
  await assert.rejects(manual.resolve(), /rejeitada anteriormente/);
});

test("consultas simultâneas no mesmo processo compartilham um único lookup", async t => {
  const f = fixture(); t.after(f.close);
  let calls = 0;
  let release;
  const fetchVersion = () => {
    calls += 1;
    return new Promise(resolve => { release = () => resolve({ version: [2, 3000, 1056670196], isLatest: true }); });
  };
  const one = resolver(f.cachePath, fetchVersion);
  const two = resolver(f.cachePath, fetchVersion);
  const first = one.resolve();
  const second = two.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await Promise.all([first, second]).then(values => values.map(value => value.version)), [[2, 3000, 1056670196], [2, 3000, 1056670196]]);
});

test("processos separados compartilham o lock e evitam downloads redundantes", async t => {
  const f = fixture(); t.after(f.close);
  const countPath = path.join(f.directory, "fetch-count.txt");
  const code = `
    const fs=require('node:fs');
    const {createWhatsAppVersionResolver}=require('./dist/bot/versionLookup.js');
    const r=createWhatsAppVersionResolver({cachePath:process.env.TEST_WA_CACHE,fetchTimeoutMs:1000,maxAttempts:1,operationTimeoutMs:2000,
      fetchVersion:async()=>{fs.appendFileSync(process.env.TEST_WA_COUNT,'x');await new Promise(ok=>setTimeout(ok,250));return {version:[2,3000,1056670198],isLatest:true}}});
    r.resolve().then(v=>console.log(v.version.join('.'))).catch(e=>{console.error(e.message);process.exitCode=1});`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", code], { cwd: process.cwd(), env: { ...process.env, TEST_WA_CACHE: f.cachePath, TEST_WA_COUNT: countPath }, windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)));
  });
  assert.deepEqual(await Promise.all([run(), run()]), ["2.3000.1056670198", "2.3000.1056670198"]);
  assert.equal(fs.readFileSync(countPath, "utf8"), "x");
});

test("versão oficial já rejeitada com 405 nunca volta a ser escolhida; falha completa tem causa acionável", async t => {
  const f = fixture(); t.after(f.close);
  const first = resolver(f.cachePath, async () => ({ version: [2, 3000, 1056670197], isLatest: true }));
  const selected = await first.resolve();
  await first.markRejected(selected.version, "405");
  let calls = 0;
  const next = resolver(f.cachePath, async () => { calls += 1; return { version: [2, 3000, 1056670197], isLatest: true }; }, { maxAttempts: 2 });
  await assert.rejects(next.resolve(), /já rejeitada/);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.cachePath, "utf8")).rejected["2.3000.1056670197"] !== undefined, true);
});

