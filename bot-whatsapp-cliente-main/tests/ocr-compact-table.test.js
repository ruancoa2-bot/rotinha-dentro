const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readRouteImageOcr, shutdownRouteOcrEngine } = require("../dist/bot/ocr");
const { selectPreferredNeighborhoodFromOcr, findManualRouteCandidatesFromOcr } = require("../dist/bot/ocrNeighborhoodSelection");

const bairro = "Parque Santa Clara";
const regiao = "Campos - Parque Santa Clara";
const choose = (ocr, preference = { bairro }) => selectPreferredNeighborhoodFromOcr(ocr, [preference]);

function table(code, at = "AT20261218FKPNL", district = bairro) {
  const lines = [];
  const cell = (text, left, top) => {
    const words = text.split(" ").map(text => {
      const word = { text, left, top, width: text.length * 6, height: 11, confidence: 85 };
      left += word.width + 4;
      return word;
    });
    lines.push({ text, words });
  };
  for (const [i, row] of [
    ["O-21", "AT20261218FKQ13", "Campos - Santa Rosa", "Parque Santa Rosa"],
    ["O-31", "AT20261218FKMIK", regiao, "Parque Santo Antônio"],
    [code, at, regiao, district],
    ["P-7", "AT20261218FKPLQ", "Campos - Flamboyant", "Parque Califórnia"]
  ].entries()) {
    row.forEach((text, col) => { if (text) cell(text, [0, 89, 207, 420][col], 10 + i * 26); });
  }
  return { lines, text: lines.map(line => line.text).join("\n"), source: "compact" };
}

function pair(a, b = structuredClone(a)) {
  return { ...a, variants: [a, b] };
}

test("O-32 é o bairro Santa Clara, O-31 tem Santa Clara apenas no cluster", () => {
  for (const code of ["O-32", "o-32", "0-32", "0 - 32", "0_32"]) {
    const ocr = pair(table(code));
    for (const preference of [{ bairro }, { bairro, regiao }, { bairro: "Campos - Parque Santa Clara" }]) {
      const result = choose(ocr, preference);
      assert.deepEqual(result.selections.map(item => item.detection.code), ["O-32"], code);
      assert.equal(result.detection.regiao, regiao);
      assert.equal(result.detection.paradas, undefined);
      assert.equal(result.detection.pacotes, undefined);
    }
    assert.equal(choose(ocr, { bairro: "Parque Santo Antônio", regiao }).detection.code, "O-31");
    assert.deepEqual(choose(ocr, { bairro, regiao: "Campos - Caju" }).selections, []);
    assert.equal(findManualRouteCandidatesFromOcr(ocr).find(item => item.bairro === bairro).code, "O-32");
  }
});

test("não completa uma célula de bairro vazia com o nome da região ou da linha vizinha", () => {
  const ocr = pair(table("O-32", "AT20261218FKPNL", ""));
  assert.deepEqual(choose(ocr).selections, []);
  assert.deepEqual(choose(ocr, { bairro, regiao }).selections, []);
  assert.ok(!findManualRouteCandidatesFromOcr(ocr).some(item => item.bairro === bairro));
});

test("na coluna das gaiolas aceita letra repetida, sem juntar iniciais diferentes", () => {
  assert.equal(choose(pair(table("PpP-27"), table("Pp-27"))).detection.code, "P-27");
  assert.deepEqual(choose(pair(table("PqP-27"))).selections, []);
});

test("zero precisa de AT e confirmação, sem confundir D, I, Q e números soltos com O", () => {
  const first = table("0-32");
  assert.deepEqual(choose(first).selections, []);
  assert.equal(choose(pair(first, table("0-32", "À 20261218FKPNL")), { bairro, regiao }).detection.code, "O-32");
  for (const other of ["D-32", "Q-32", "I-32"]) {
    assert.equal(choose(pair(table(other))).detection.code, other);
    assert.deepEqual(choose(pair(first, table(other))).selections, []);
  }
  for (const invalid of [table("0-32", ""), table("0-32", "AT123"), table("0.32"), table("0:32"), table("032"), table("0-321")]) {
    assert.deepEqual(choose(pair(invalid)).selections, []);
  }
  assert.deepEqual(choose(pair(first, table("0-32", "20261218FKPNX"))).selections, []);
});

// Recriação da tabela de 15 linhas sem cabeçalho, com a borda esquerda cortada.
function compactTable(letter) {
  const rows = [
    ["O-2", "FKP40", "Caju", "Parque Leopoldina"],
    ["O-12", "FKPNI", "Aldeia", "Parque Aldeia"],
    ["O-13", "FKQ8C", "Aldeia", "Parque Guarus"],
    ["O-14", "FKQ8D", "Aldeia", "Parque Guarus"],
    ["O-15", "FKPNJ", "Aldeia", "Parque Vera Cruz"],
    ["O-17", "FKMII", "Aldeia", "Parque Aldeia"],
    ["O-21", "FKQ13", "Santa Rosa", "Parque Santa Rosa"],
    ["O-31", "FKMIK", "Parque Santa Clara", "Parque Santo Ant\u00f4nio"],
    ["O-32", "FKPNL", "Parque Santa Clara", "Parque Santa Clara"],
    ["P-7", "FKPLQ", "Flamboyant", "Parque Calif\u00f3rnia"],
    ["P-24", "FKPWP", "Parque Aurora", "Parque Aurora"],
    ["P-25", "FKPBX", "Parque Aurora", "Parque Aurora"],
    ["P-27", "FKPWQ", "Parque Aurora", "Parque Aurora"],
    ["P-28", "FKM6V", "Parque Aurora", "Parque Aurora"],
    ["Q-1", "FKQKG", "Parque Jo\u00e3o Maria", "Parque Ros\u00e1rio"]
  ];
  rows[8][0] = letter + "-32";
  const cells = rows.map(([code, at, cluster, bairro], i) => {
    const y = i * 26 + 18;
    return `<rect y="${i*26}" width="557" height="26" fill="${i===2?"#282124":"#191e24"}" stroke="#2a3037"/>
      <text x="-1" y="${y}" font-family="Consolas, monospace" font-weight="bold" font-size="13" fill="#ecf1f5">${code}</text>
      <text x="89" y="${y}" font-family="Consolas, monospace" font-size="12" fill="#a9bccb">AT20261218${at}</text>
      <text x="207" y="${y}" fill="#a9bccb">Campos - ${cluster}</text>
      <text x="420" y="${y}" fill="#ecf1f5">${bairro}</text>`;
  }).join("");
  return Buffer.from(`<svg width="557" height="393" xmlns="http://www.w3.org/2000/svg"><g font-family="Arial" font-size="12">${cells}</g><path d="M78 0V390M200 0V390M414 0V390" stroke="#2a3037"/><rect y="390" width="557" height="3" fill="#fff"/></svg>`);
}

test("OCR real distingue O e D na borda da tabela e não aceita a cauda de um Q como O", {
  skip: process.env.RUN_REAL_OCR_TESTS !== "1", timeout: 180000
}, async () => {
  const sharp = require("sharp");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocr-compact-"));
  try {
    for (const [letter, quality] of [["O", 100], ["O", 74], ["O", 55], ["D", 74], ["Q", 74]]) {
      const image = path.join(dir, letter + quality + (quality === 100 ? ".png" : ".jpg"));
      const input = sharp(compactTable(letter));
      await (quality === 100 ? input.png() : input.jpeg({ quality })).toFile(image);
      const ocr = await readRouteImageOcr(image, { maxReadings: 5, fastFirst: true, preferCageCrop: false });
      if (letter === "O") {
        const manual = findManualRouteCandidatesFromOcr(ocr);
        const expected = ["O-2", "O-12", "O-13", "O-14", "O-15", "O-17", "O-21", "O-31", "O-32",
          "P-7", "P-24", "P-25", "P-27", "P-28", "Q-1"];
        assert.deepEqual(manual.map(item => item.code).sort(), expected.sort());
        assert.equal(manual.find(item => item.code === "O-31").bairro, "Parque Santo Antônio");
        assert.equal(manual.find(item => item.code === "O-32").bairro, bairro);
      }
      for (const preference of [{ bairro }, { bairro, regiao }]) {
        const result = choose(ocr, preference);
        if (letter === "Q") {
          assert.ok(!result.selections.some(item => item.detection.code === "O-32"));
        } else {
          assert.deepEqual(result.selections.map(item => item.detection.code), [letter + "-32"],
            JSON.stringify({ letter, quality, preference, result, text: ocr.text }));
        }
      }
    }
  } finally {
    await shutdownRouteOcrEngine();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
