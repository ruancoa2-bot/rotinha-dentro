import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import type { OcrWord, RouteOcrResult } from "./ocr";

type Anchor = { word: OcrWord; code: string; at: string };
type ImageVariant = { path: string; label: string };
export const darkTableBorder = { top: 16, bottom: 16, left: 16, right: 16, background: "white" };
const codeOf = (text: string) => {
  const match = text.trim().match(/^([MmNnIi1|l])\s*[-_–—:.]?\s*(\d{1,2})$/);
  return match ? `${match[1].toUpperCase()}-${match[2]}` : undefined;
};
const sameRow = (a: OcrWord, b: OcrWord) => {
  const overlap = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return overlap >= Math.min(a.height, b.height) * 0.45
    && Math.abs(a.top + a.height / 2 - b.top - b.height / 2) <= Math.max(a.height, b.height) * 0.6;
};

// On tight dark screenshots Tesseract can turn an O touching the left edge
// into D. A real D has a continuous stem. Check both corners and the hole
// inside the first glyph, stopping at the whitespace before the hyphen.
function roundCageShape(word: OcrWord, pixels: Buffer, stride: number) {
  const columns: { top: number; bottom: number; count: number }[] = [];
  const end = Math.min(stride, word.left + word.height + 2);
  for (let x = word.left; x < end; x++) {
    let top = word.height, bottom = -1, count = 0;
    for (let y = 0; y < word.height; y++) {
      if (pixels[(word.top + y) * stride + x] > 120) continue;
      top = Math.min(top, y);
      bottom = y;
      count++;
    }
    if (!count && columns.length) break;
    if (count) columns.push({ top, bottom, count });
  }
  if (columns.length < 8 || columns.length < word.height * 0.5 || columns.length > word.height) return;
  const top = Math.min(...columns.map(c => c.top));
  const bottom = Math.max(...columns.map(c => c.bottom));
  const height = bottom - top + 1;
  const middle = columns[Math.floor(columns.length / 2)];
  if (height < 12 || middle.count > height * 0.55 || middle.top > top + 1 || middle.bottom < bottom - 1) return;
  // A Q can have the same loop but its tail descends below the digits.
  // With a tail we must not infer O, even if both OCR passes return zero.
  let baseline = -1;
  for (let x = word.left + Math.ceil(word.width / 2); x < word.left + word.width; x++) {
    for (let y = word.height - 1; y > baseline; y--) {
      if (pixels[(word.top + y) * stride + x] <= 120) baseline = y;
    }
  }
  if (baseline < 0) return;
  if (bottom - baseline >= Math.max(3, height * 0.12)) return "descender";
  const left = columns[0];
  if (left.top > top && left.bottom < bottom && left.count >= height * 0.5
    && left.count <= height * 0.9 && columns[columns.length - 1].count < height * 0.8) return "O";
}

/** Use the already inverted pixels. No extra OCR pass or new image file. */
export async function verifyClippedRoundCages(readings: RouteOcrResult[], variants: ImageVariant[]) {
  const image = variants.find(item => item.label === "bairros-tabela-escura-invertida");
  if (!image) return;
  const words = readings.filter(item => variants.some(v => v.path === image.path && item.source.endsWith(":" + v.label)))
    .flatMap(item => item.lines.flatMap(line => line.words));
  const clipped = words.filter(w => w.left === darkTableBorder.left && w.height >= 12 && /^[D0]-\d{1,2}$/.test(w.text));
  if (!clipped.length) return;
  const ats = words.filter(w => /^AT[A-Z0-9]{8,}/i.test(w.text));
  const candidates = clipped.filter(w => ats.some(at => at.left > w.left + w.width && sameRow(w, at)));
  if (!candidates.length) return;
  const { default: sharp } = await import("sharp");
  const width = Math.max(...candidates.map(w => w.left + w.width));
  const height = Math.max(...candidates.map(w => w.top + w.height));
  const data = await sharp(image.path).extract({ left: 0, top: 0, width, height }).grayscale().raw().toBuffer();
  for (const word of candidates) {
    const shape = roundCageShape(word, data, width);
    if (shape === "descender") word.cageLetterConflict = true;
    if (shape !== "O") continue;
    word.verifiedCageCode = "O" + word.text.slice(1);
    // Sparse and dense passes use the exact same pixels. A clipped loop
    // sometimes becomes "0D", "D0" or "p" in the other pass. Only reconcile
    // overlapping boxes with identical digits and the same right edge.
    for (const other of words) {
      if (/^(?:0D|D0|p)-\d{1,2}$/.test(other.text) && other.text.endsWith(word.text.slice(1))
        && Math.abs(other.left - word.left) <= 5
        && Math.abs(other.left + other.width - word.left - word.width) <= 3 && sameRow(word, other)) {
        other.verifiedCageCode = word.verifiedCageCode;
      }
    }
  }
}

function anchors(reading: RouteOcrResult): Anchor[] {
  const words = reading.lines.flatMap(line => line.words || []);
  const ats = words.filter(word => /^AT[A-Z0-9]{8,}$/i.test(word.text));
  return words.flatMap(word => {
    const code = codeOf(word.text);
    if (!code) return [];
    const candidates = ats.filter(at => at.left > word.left + word.width && sameRow(word, at));
    return candidates.length === 1 ? [{ word, code, at: candidates[0].text.toUpperCase() }] : [];
  });
}

/** Re-read just the route cells, never a different row or a guessed M/N alias. */
export async function verifyAmbiguousCageLetters(
  readings: RouteOcrResult[], variants: ImageVariant[],
  readColumn: (file: string, label: string, psm: number) => Promise<RouteOcrResult>
) {
  const all = readings.map(anchors);
  const contradictory = new Set<string>();
  const seen = new Map<string, Set<string>>();
  for (const item of all.flat()) {
    const codes = seen.get(item.at) || new Set<string>(); codes.add(item.code); seen.set(item.at, codes);
    if (codes.size > 1) contradictory.add(item.at);
  }
  const index = all.findIndex(items => items.some(item => /^[MN]-/.test(item.code) && (item.word.confidence < 85 || contradictory.has(item.at))));
  if (index < 0) return { verified: 0, conflicts: 0 };
  const reading = readings[index], items = all[index];
  const image = variants.find(variant => reading.source.endsWith(`:${variant.label}`));
  const words = reading.lines.flatMap(line => line.words || []);
  const header = words.find(word => /^(ROTA|GAIOLA)$/i.test(word.text));
  const atHeader = header && words.find(word => /^AT$/i.test(word.text) && word.left > header.left && sameRow(word, header));
  if (!image || !header || !atHeader || !items.length) return { verified: 0, conflicts: 0 };
  // The first treatment may read 1-22 while another reads M-22. Include the
  // ambiguous cell only when a genuine M/N anchor has the exact same AT;
  // otherwise a real I-22 must never be reinterpreted as M/N.
  const mnAts = new Set(all.flat().filter(item => /^[MN]-/.test(item.code)).map(item => item.at));
  const candidates = items.filter(item => mnAts.has(item.at) && item.word.left < atHeader.left && item.word.top > header.top + header.height);
  if (!candidates.length) return { verified: 0, conflicts: 0 };
  const { default: sharp } = await import("sharp");
  const metadata = await sharp(image.path).metadata();
  const left = Math.max(0, Math.floor(Math.min(header.left, ...candidates.map(item => item.word.left)) - 12));
  const right = Math.min(metadata.width || 0, Math.floor(atHeader.left - 12));
  const top = Math.max(0, Math.floor(Math.min(...candidates.map(item => item.word.top)) - 12));
  const bottom = Math.min(metadata.height || 0, Math.ceil(Math.max(...candidates.map(item => item.word.top + item.word.height)) + 12));
  if (right - left < 20 || bottom - top < 15) return { verified: 0, conflicts: 0 };
  const width = Math.min(800, Math.max(500, (right - left) * 2));
  const scale = width / (right - left);
  const base = path.join(os.tmpdir(), `ocr-mn-${randomUUID()}`);
  const files = [`${base}-soft.png`, `${base}-binary.png`];
  let verified = 0, conflicts = 0;
  try {
    const crop = await sharp(image.path).extract({ left, top, width: right - left, height: bottom - top })
      .resize({ width }).removeAlpha().grayscale().normalize().png().toBuffer();
    await sharp(crop).png().toFile(files[0]);
    await sharp(crop).threshold(165).png().toFile(files[1]);
    // The normal recognizer owns CPU admission and the JS worker mutex.
    const attempts = await Promise.allSettled(files.map((file, i) => readColumn(file, `coluna-gaiola-mn-${i}`, 6)));
    if (attempts.some(result => result.status === "rejected")) return { verified, conflicts };
    const checks = attempts.map(result => (result as PromiseFulfilledResult<RouteOcrResult>).value);
    for (const candidate of candidates) {
      const found = checks.map(check => check.lines.flatMap(line => {
        const match = line.text.toUpperCase().match(/^\s*([MN])\s*[-_–—:.]?\s*(\d{1,2})\s*$/);
        if (!match) return [];
        const mapped = { ...candidate.word, top: top + line.top / scale, height: line.height / scale };
        return sameRow(candidate.word, mapped) ? [{ code: `${match[1]}-${match[2]}`, confidence: line.confidence }] : [];
      }));
      if (found.some(items => items.length !== 1)) continue;
      const [first, second] = found.map(items => items[0]);
      const confirmed = first.code === second.code && first.code.slice(1) === candidate.code.slice(1);
      const rowAnchors = all.flat().filter(item => item.at === candidate.at && item.code.slice(1) === candidate.code.slice(1));
      if (confirmed) {
        for (const anchor of rowAnchors) {
          anchor.word.verifiedCageCode = first.code;
          anchor.word.cageVerificationConfidence = Math.min(first.confidence, second.confidence);
        }
        verified++;
      } else {
        for (const anchor of rowAnchors) anchor.word.cageLetterConflict = true;
        conflicts++;
      }
    }
    return { verified, conflicts };
  } finally {
    for (const file of files) try { fs.rmSync(file, { force: true }); } catch { /* Temporary image cleanup only. */ }
  }
}
