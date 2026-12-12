/* Subtitle OCR with PaddleOCR (PP-OCRv5 mobile, Apache-2.0) on ONNX Runtime Web.
   detect(): DB text detection -> boxes. recognize(): CRNN/SVTR + CTC -> text.
   Images are { data: RGBA Uint8ClampedArray, width, height }. No DOM needed (works in workers and Node). */

/** Parse the character list from a PaddleOCR inference.yml (PostProcess.character_dict). */
export function parseDict(yml) {
  const lines = yml.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim() === 'character_dict:');
  if (at < 0) throw new Error('character_dict not found');
  const chars = [];
  for (let i = at + 1; i < lines.length; i++) {
    const m = lines[i].match(/^\s+- (.*)$/);
    if (!m) break;
    let v = m[1];
    if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") v = v.slice(1, -1).replace(/''/g, "'");
    else if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') v = JSON.parse(v);
    chars.push(v);
  }
  return chars;
}

/** Bilinear resize of a region of an RGBA image into a planar float tensor (3 x h x w), BGR order. */
function toTensor(img, sx, sy, sw, sh, w, h, norm) {
  const out = new Float32Array(3 * w * h);
  const { data, width } = img;
  const plane = w * h;
  for (let y = 0; y < h; y++) {
    const fy = sy + ((y + 0.5) * sh) / h - 0.5;
    const y0 = Math.max(sy, Math.min(sy + sh - 1, Math.floor(fy)));
    const y1 = Math.min(sy + sh - 1, y0 + 1);
    const wy = Math.min(1, Math.max(0, fy - y0));
    for (let x = 0; x < w; x++) {
      const fx = sx + ((x + 0.5) * sw) / w - 0.5;
      const x0 = Math.max(sx, Math.min(sx + sw - 1, Math.floor(fx)));
      const x1 = Math.min(sx + sw - 1, x0 + 1);
      const wx = Math.min(1, Math.max(0, fx - x0));
      const a = (y0 * width + x0) * 4, b = (y0 * width + x1) * 4, c = (y1 * width + x0) * 4, d = (y1 * width + x1) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const src = 2 - ch; // BGR: channel 0 is blue
        const v = (data[a + src] * (1 - wx) + data[b + src] * wx) * (1 - wy) + (data[c + src] * (1 - wx) + data[d + src] * wx) * wy;
        out[ch * plane + y * w + x] = norm(v, ch);
      }
    }
  }
  return out;
}

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

export function createOcr({ ort, det, rec, dict }) {
  const chars = ['', ...dict, ' ']; // CTC blank first, space last (use_space_char)

  /** Text boxes in image coordinates: [{ x, y, w, h, score }]. */
  async function detect(img, { maxSide = 960, thresh = 0.3, boxThresh = 0.6, unclip = 1.5 } = {}) {
    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
    const w = Math.max(32, Math.round((img.width * scale) / 32) * 32);
    const h = Math.max(32, Math.round((img.height * scale) / 32) * 32);
    const input = toTensor(img, 0, 0, img.width, img.height, w, h, (v, ch) => (v / 255 - MEAN[ch]) / STD[ch]);
    const out = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, h, w]) });
    const prob = out[det.outputNames[0]].data;

    // Connected regions above the threshold -> boxes.
    const seen = new Uint8Array(w * h);
    const boxes = [];
    const stack = [];
    for (let i = 0; i < w * h; i++) {
      if (seen[i] || prob[i] < thresh) continue;
      let minX = w, minY = h, maxX = 0, maxY = 0, sum = 0, n = 0;
      stack.push(i);
      seen[i] = 1;
      while (stack.length) {
        const p = stack.pop();
        const px = p % w, py = (p - px) / w;
        sum += prob[p]; n++;
        if (px < minX) minX = px; if (px > maxX) maxX = px;
        if (py < minY) minY = py; if (py > maxY) maxY = py;
        for (const q of [p - 1, p + 1, p - w, p + w]) {
          if (q < 0 || q >= w * h || seen[q] || prob[q] < thresh) continue;
          if ((q === p - 1 && px === 0) || (q === p + 1 && px === w - 1)) continue;
          seen[q] = 1;
          stack.push(q);
        }
      }
      const bw = maxX - minX + 1, bh = maxY - minY + 1;
      if (n < 6 || bh < 3 || sum / n < boxThresh) continue;
      const d = (bw * bh * unclip) / (2 * (bw + bh)); // DB "unclip": grow the shrunk text kernel back
      const sx = img.width / w, sy = img.height / h;
      const x0 = Math.max(0, (minX - d) * sx), y0 = Math.max(0, (minY - d) * sy);
      const x1 = Math.min(img.width, (maxX + 1 + d) * sx), y1 = Math.min(img.height, (maxY + 1 + d) * sy);
      boxes.push({ x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0), score: sum / n });
    }
    return boxes;
  }

  /** Text in one box: { text, score }. */
  async function recognize(img, box) {
    // A little margin: DB boxes can clip the tops of characters, which changes what is read.
    const py = Math.round(box.h * 0.06), px = Math.round(box.h * 0.06);
    const x0 = Math.max(0, box.x - px), y0 = Math.max(0, box.y - py);
    box = { x: x0, y: y0, w: Math.min(img.width, box.x + box.w + px) - x0, h: Math.min(img.height, box.y + box.h + py) - y0 };
    const h = 48;
    const w = Math.max(16, Math.min(3200, Math.round((h * box.w) / Math.max(1, box.h))));
    const input = toTensor(img, box.x, box.y, box.w, box.h, w, h, (v) => (v / 255 - 0.5) / 0.5);
    const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, h, w]) });
    const t = out[rec.outputNames[0]];
    const [, steps, classes] = t.dims;
    const p = t.data;
    let text = '', sum = 0, n = 0, last = 0;
    for (let s = 0; s < steps; s++) {
      let best = 0, bestP = -Infinity;
      for (let c = 0; c < classes; c++) {
        const v = p[s * classes + c];
        if (v > bestP) { bestP = v; best = c; }
      }
      if (best !== 0 && best !== last) { text += chars[best] || ''; sum += bestP; n++; }
      last = best;
    }
    return { text, score: n ? sum / n : 0 };
  }

  /** Read the text lines in an image, top to bottom: [{ text, score, box }]. */
  async function read(img, opts = {}) {
    const boxes = await detect(img, opts);
    // Group boxes into lines (overlapping vertically), each line read left to right.
    boxes.sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2));
    const lines = [];
    for (const b of boxes) {
      const line = lines.find((l) => Math.abs(l.cy - (b.y + b.h / 2)) < Math.max(l.h, b.h) * 0.5);
      if (line) { line.boxes.push(b); line.h = Math.max(line.h, b.h); } else lines.push({ cy: b.y + b.h / 2, h: b.h, boxes: [b] });
    }
    const out = [];
    for (const line of lines) {
      line.boxes.sort((a, b) => a.x - b.x);
      // Boxes close together on one line are one phrase: read them as one image, so a character
      // detected on its own (e.g. the single stroke 一) is read in context.
      const spans = [];
      for (const b of line.boxes) {
        const last = spans[spans.length - 1];
        if (last && b.x - (last.x + last.w) < line.h * 1.2) {
          const x1 = Math.max(last.x + last.w, b.x + b.w), y0 = Math.min(last.y, b.y), y1 = Math.max(last.y + last.h, b.y + b.h);
          last.w = x1 - last.x; last.y = y0; last.h = y1 - y0;
        } else spans.push({ ...b });
      }
      line.boxes = spans;
      const parts = [];
      let score = 0;
      for (const b of line.boxes) {
        const r = await recognize(img, b);
        if (r.text) { parts.push(r.text); score += r.score; }
      }
      if (!parts.length) continue;
      const x0 = Math.min(...line.boxes.map((b) => b.x)), y0 = Math.min(...line.boxes.map((b) => b.y));
      const x1 = Math.max(...line.boxes.map((b) => b.x + b.w)), y1 = Math.max(...line.boxes.map((b) => b.y + b.h));
      out.push({ text: parts.join(' ').replace(/\s+/g, ' ').trim(), score: score / parts.length, box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } });
    }
    return out;
  }

  return { detect, recognize, read };
}
