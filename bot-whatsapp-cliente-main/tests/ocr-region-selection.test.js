const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { selectPreferredNeighborhoodFromOcr, findManualRouteCandidatesFromOcr } = require("../dist/bot/ocrNeighborhoodSelection");
const { ConfigStore } = require("../dist/bot/config");
const { normalizeNeighborhoodPreferences, neighborhoodPreferenceLabel } = require("../dist/desktop/renderer/neighborhoodPreferences");

function line(text, top, left, confidence = 94) {
  let cursor = left;
  const words = text.split(/\s+/).map((text) => {
    const word = { text, top, left: cursor, width: text.length * 9, height: 18, confidence };
    cursor += word.width + 9;
    return word;
  });
  return { text, top, left, width: cursor - left, height: 18, confidence, words };
}

function table(rows, headers = false) {
  const lines = headers ? [line("ROTA", 10, 20), line("AT", 10, 180), line("PARADAS", 10, 430), line("PACOTES", 10, 520), line("CLUSTER", 10, 620), line("BAIRRO", 10, 1050)] : [];
  rows.forEach((row, index) => {
    const y = 60 + index * 40;
    lines.push(line(row.code, y, 20), line("AT20261029BX07R", y, 180), line(String(row.stops || 27), y, 430), line("99", y, 520));
    if (row.region !== undefined) lines.push(line(row.region, y, 620));
    lines.push(line(row.district || "Centro", y, 1050));
  });
  return { text: lines.map((item) => item.text).join("\n"), lines, source: "fixture" };
}

function consensus(rows, headers = false) {
  const first = table(rows, headers);
  return { ...first, variants: [first, structuredClone(first)] };
}

const preference = { cidade: "", bairro: "Centro", regiao: "Campos - Tamandaré" };
const desired = { code: "J-29", stops: 27, region: "Campos - Tamandaré" };
const other = { code: "J-21", stops: 10, region: "Campos - Centro" };

for (const headers of [true, false]) {
  test(`Centro da Tamandaré vence somente na região configurada (${headers ? "com" : "sem"} cabeçalho)`, () => {
    const result = selectPreferredNeighborhoodFromOcr(consensus([other, desired], headers), [preference]);
    assert.equal(result.status, "selected");
    assert.deepEqual(result.selections.map((item) => item.detection.code), ["J-29"]);
    assert.equal(result.detection.regiao, "Campos - Tamandaré");
  });
}

test("Centro de outra região ou sem região legível nunca libera o automático", () => {
  for (const row of [other, { ...desired, region: undefined }, { ...desired, region: "Campos - Tamandaré Norte" }, { ...desired, region: "SJB - Tamandaré" }]) {
    const result = selectPreferredNeighborhoodFromOcr(consensus([row]), [preference]);
    assert.notEqual(result.status, "selected");
    assert.deepEqual(result.selections, []);
  }
});

test("caso relatado confirma Tamandaré e explica bloqueio por 10 paradas e 20 pacotes", () => {
  const source = consensus([{ ...desired, region: "Campos Tamandaré" }, other]);
  const blocked = selectPreferredNeighborhoodFromOcr(source, [preference], 10, 20);
  assert.equal(blocked.status, "unsafe");
  assert.match(blocked.reason, /J-29: Centro \/ Campos Tamandaré confirmados/);
  assert.match(blocked.reason, /27 paradas acima do limite geral de 10/);
  assert.match(blocked.reason, /99 pacotes acima do limite geral de 20/);
  const candidates = findManualRouteCandidatesFromOcr(source);
  assert.equal(candidates.find((candidate) => candidate.code === "J-29").regiao, "Campos Tamandaré");
  const withoutLimits = selectPreferredNeighborhoodFromOcr(source, [preference], 0, 0);
  assert.equal(withoutLimits.status, "selected");
  assert.equal(withoutLimits.detection.code, "J-29");
  assert.ok(withoutLimits.selections.every((item) => item.detection.code !== "J-21"));
});

test("CLUSTER continua sendo isolado quando também existe uma coluna CIDADE", () => {
  const first = table([desired], true);
  first.lines.push(line("CIDADE", 10, 555), line("Campos", 60, 555));
  const result = selectPreferredNeighborhoodFromOcr({ ...first, variants: [first, structuredClone(first)] }, [preference]);
  assert.equal(result.status, "selected");
  assert.equal(result.detection.regiao, "Campos - Tamandaré");
});

test("região da linha vizinha não é usada para liberar Centro", () => {
  const result = selectPreferredNeighborhoodFromOcr(consensus([
    other, { ...desired, district: "Parque Penha" }
  ]), [preference]);
  assert.notEqual(result.status, "selected");
});

test("duas regiões do mesmo bairro podem ter preferências independentes", () => {
  const result = selectPreferredNeighborhoodFromOcr(consensus([other, desired]), [
    preference, { bairro: "Centro", regiao: "Campos - Centro" }
  ], 0, 0, "preference");
  assert.deepEqual(result.selections.map((item) => item.detection.code), ["J-29", "J-21"]);
});

test("divergência de região na mesma gaiola bloqueia mesmo com duas leituras concordantes", () => {
  const first = table([desired], true);
  const result = selectPreferredNeighborhoodFromOcr({
    ...first, variants: [first, structuredClone(first), table([{ ...desired, region: "Campos - Centro" }], true)]
  }, [preference]);
  assert.equal(result.status, "unsafe");
  assert.match(result.reason, /região/);
});

test("região do Centro exige leituras concordantes sem nota mínima de confiança", () => {
  assert.equal(selectPreferredNeighborhoodFromOcr(table([desired], true), [preference]).status, "unsafe");
  const first = table([desired], true);
  const weak = structuredClone(first);
  weak.lines.find((item) => item.text === desired.region).words.find((word) => word.text === "Tamandaré").confidence = 35;
  const result = selectPreferredNeighborhoodFromOcr({ ...first, variants: [first, weak] }, [preference]);
  assert.equal(result.status, "selected");
  assert.equal(result.detection.code, "J-29");
  assert.equal(result.detection.regiao, "Campos - Tamandaré");
  assert.equal(result.detection.confidence, 35);
});

test("região incorreta bloqueia o mesmo código mesmo quando sua nota é baixa", () => {
  const first = table([desired], true);
  const otherRegion = table([{ ...desired, region: "Campos - Centro" }], true);
  for (const item of otherRegion.lines) {
    item.confidence = 10;
    for (const word of item.words) word.confidence = 10;
  }
  const result = selectPreferredNeighborhoodFromOcr({ ...first, variants: [first, structuredClone(first), otherRegion] }, [preference]);
  assert.equal(result.status, "unsafe");
  assert.match(result.reason, /região/);
});

test("acento e prefixo completo de Campos são normalizados sem confundir regiões", () => {
  const result = selectPreferredNeighborhoodFromOcr(consensus([{ ...desired, region: "Campos dos Goytacazes - Tamandare" }]), [preference]);
  assert.equal(result.status, "selected");
});

test("preferência antiga sem região continua aceitando Centro de qualquer região", () => {
  const result = selectPreferredNeighborhoodFromOcr(consensus([other]), [{ bairro: "Centro" }]);
  assert.equal(result.status, "selected");
  assert.equal(result.detection.code, "J-21");
});

test("bairro sem filtro de região mantém leitura estrutural única", () => {
  const source = table([{ code: "F-2", stops: 20, region: "Campos - Penha", district: "Parque Penha" }], true);
  const result = selectPreferredNeighborhoodFromOcr(source, [{ bairro: "Parque Penha" }]);
  assert.equal(result.status, "selected");
  assert.equal(result.detection.evidenceCount, 1);
});

for (const headers of [true, false]) {
  test("qualquer bairro exige a região escolhida na mesma linha, cabeçalho " + headers, () => {
    const filter = { bairro: "Jardim Azul", regiao: "Campos - Penha" };
    const right = { code: "F-2", stops: 35, region: filter.regiao, district: filter.bairro };
    const wrong = { ...right, code: "F-3", stops: 10, region: "Campos - Caju" };
    const selected = selectPreferredNeighborhoodFromOcr(consensus([wrong, right], headers), [filter]);
    assert.deepEqual(selected.selections.map(item => item.detection.code), ["F-2"]);
    for (const row of [wrong, { ...wrong, region: undefined }, { ...wrong, region: "Campos - Penha Norte" }]) {
      const rows = [row, { ...right, district: "Outro bairro" }];
      assert.deepEqual(selectPreferredNeighborhoodFromOcr(consensus(rows, headers), [filter]).selections, []);
    }
  });
}

test("configuração e presets preservam região após reiniciar; duplicação considera região", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "region-config-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "config.json");
  const leopoldina = { bairro: "Parque Leopoldina", regiao: "Campos - Parque Leopoldina" };
  const joquei = { bairro: "Novo Jóquei", regiao: "Campos - Penha" };
  const routes = normalizeNeighborhoodPreferences([preference, { ...preference, regiao: "Campos - Centro" }, { ...preference }, leopoldina, leopoldina,
    joquei, { ...joquei, bairro: "Novo Jockey" }, { ...joquei, regiao: "Campos - Caju" },
    { bairro: "Parque Penha", regiao: "Campos - Penha" }]);
  assert.equal(routes.length, 6);
  assert.equal(routes[3].regiao, joquei.regiao);
  assert.equal(routes[4].regiao, "Campos - Caju");
  assert.equal(routes[5].regiao, "Campos - Penha");
  const store = new ConfigStore(file);
  store.save({ rotasMonitoradasDetalhadas: routes, routePresets: [{ id: "region", name: "Centro certo", routes, createdAt: "2026-10-29", updatedAt: "2026-10-29" }] });
  const reloaded = new ConfigStore(file).load();
  assert.deepEqual(reloaded.rotasMonitoradasDetalhadas, routes);
  assert.deepEqual(reloaded.routePresets[0].routes, routes);
  assert.match(neighborhoodPreferenceLabel(routes[0]), /Centro.*Campos - Tamandaré/);
});


for (const headers of [true, false]) {
  test("Novo Jóquei respeita região antes da quantidade, cabeçalho " + headers, () => {
    const preference = { bairro: "Campos - Novo Joquei", regiao: "Campos - Penha" };
    const candidate = { code: "F-9", district: "Novo Jockey", stops: 35, region: "Campos - Penha" };
    const other = { code: "F-5", district: "Novo Jóquei", stops: 5, region: "Campos - Caju" };
    const result = selectPreferredNeighborhoodFromOcr(consensus([other, candidate], headers), [preference]);
    assert.deepEqual(result.selections.map(item => item.detection.code), ["F-9"]);
    assert.equal(result.detection.regiao, "Campos - Penha");
    for (const row of [other, { ...candidate, region: undefined }, { ...candidate, district: "Jockey" },
      { ...candidate, region: "Campos - Penha Norte" }, { ...candidate, district: "Novo Jockey Clube" }]) {
      assert.deepEqual(selectPreferredNeighborhoodFromOcr(consensus([row], headers), [preference]).selections, []);
    }
    const noFilter = selectPreferredNeighborhoodFromOcr(consensus([other], headers), [{ bairro: "Novo Jockey" }]);
    assert.equal(noFilter.detection.code, "F-5");
  });
}

test("Parque Leopoldina pode ser filtrado pela regiao configurada", () => {
  const preference = { cidade: "", bairro: "Parque Leopoldina", regiao: "Campos - Parque Leopoldina" };
  const desired = { code: "L-31", stops: 28, region: "Campos - Parque Leopoldina", district: "Parque Leopoldina" };
  const otherRegion = { code: "L-30", stops: 14, region: "Campos - Parque Joao Maria", district: "Parque Leopoldina" };
  const result = selectPreferredNeighborhoodFromOcr(consensus([otherRegion, desired], true), [preference], 0, 0, "preference");
  assert.equal(result.status, "selected");
  assert.deepEqual(result.selections.map((item) => item.detection.code), ["L-31"]);
  assert.equal(result.detection.regiao, "Campos - Parque Leopoldina");
});

test("Parque Leopoldina com regiao diferente ou ilegivel nao e enviado automaticamente", () => {
  const preference = { bairro: "Parque Leopoldina", regiao: "Campos - Parque Leopoldina" };
  for (const row of [
    { code: "L-30", stops: 14, region: "Campos - Parque Joao Maria", district: "Parque Leopoldina" },
    { code: "L-31", stops: 28, district: "Parque Leopoldina" }
  ]) {
    const result = selectPreferredNeighborhoodFromOcr(consensus([row], true), [preference]);
    assert.notEqual(result.status, "selected");
    assert.deepEqual(result.selections, []);
  }
  const withoutRegion = selectPreferredNeighborhoodFromOcr(
    consensus([{ code: "L-30", stops: 14, region: "Campos - Parque Joao Maria", district: "Parque Leopoldina" }]),
    [{ bairro: "Parque Leopoldina" }]
  );
  assert.equal(withoutRegion.status, "selected");
});

test("preferencia e editor preservam a regiao configurada do Parque Leopoldina", () => {
  const routes = normalizeNeighborhoodPreferences([
    { bairro: "Parque Leopoldina", regiao: "Campos - Parque Leopoldina" },
    { bairro: "Parque Penha", regiao: "Campos - Outra regiao" }
  ]);
  assert.deepEqual(routes, [{ cidade: "", bairro: "Parque Leopoldina", regiao: "Campos - Parque Leopoldina", enabled: true }, { cidade: "", bairro: "Parque Penha", regiao: "Campos - Outra regiao", enabled: true }]);
});
