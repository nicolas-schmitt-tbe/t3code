export function isCellGraphic(text: string) {
  const code = text.charCodeAt(0);
  return (
    text.length === 1 && ((code >= 0x2500 && code <= 0x259f) || (code >= 0x2800 && code <= 0x28ff))
  );
}

// Quadrants in reading order, starting at U+2596.
const quadrants = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14];
const braille = [1, 8, 2, 16, 4, 32, 64, 128];

function block(
  ctx: CanvasRenderingContext2D,
  code: number,
  w: number,
  h: number,
  x: number,
  y: number,
) {
  if (code === 0x2580) return ctx.fillRect(0, 0, w, Math.round(h / 2));
  if (code <= 0x2588) {
    const top = Math.round((h * (0x2588 - code)) / 8);
    return ctx.fillRect(0, top, w, h - top);
  }
  if (code <= 0x258f) return ctx.fillRect(0, 0, Math.round((w * (0x2590 - code)) / 8), h);
  if (code === 0x2590 || code === 0x2595) {
    const left = Math.round(w * (code === 0x2590 ? 0.5 : 7 / 8));
    return ctx.fillRect(left, 0, w - left, h);
  }
  if (code === 0x2594) return ctx.fillRect(0, 0, w, Math.round(h / 8));
  if (code <= 0x2593) {
    // Anchor the dither to the canvas so odd cell sizes never restart the pattern.
    ctx.beginPath();
    for (let row = 0; row < h; row++) {
      const sparse = code !== 0x2592;
      if (sparse && (row + y) % 2) continue;
      for (let col = (x + (sparse ? (row + y) / 2 : row + y)) & 1; col < w; col += 2)
        ctx.rect(col, row, 1, 1);
    }
    if (code === 0x2593) ctx.rect(0, 0, w, h);
    ctx.fill("evenodd");
    return;
  }
  const mask = quadrants[code - 0x2596]!;
  const midX = Math.round(w / 2),
    midY = Math.round(h / 2);
  for (let i = 0; i < 4; i++) {
    if (mask & (1 << i))
      ctx.fillRect(
        i & 1 ? midX : 0,
        i & 2 ? midY : 0,
        i & 1 ? w - midX : midX,
        i & 2 ? h - midY : midY,
      );
  }
}

// Each direction lists light, heavy and double connections respectively.
const leftArms = [
  "─┐┒┘┚┤┦┧┨┬┮┰┲┴┶┸┺┼┾╀╁╂╄╆╊╖╜╢╥╨╫╴╼",
  "━┑┓┙┛┥┩┪┫┭┯┱┳┵┷┹┻┽┿╃╅╇╈╉╋╸╾",
  "═╕╗╛╝╡╣╤╦╧╩╪╬",
];
const rightArms = [
  "─┌┎└┖├┞┟┠┬┭┰┱┴┵┸┹┼┽╀╁╂╃╅╉╓╙╟╥╨╫╶╾",
  "━┍┏┕┗┝┡┢┣┮┯┲┳┶┷┺┻┾┿╄╆╇╈╊╋╺╼",
  "═╒╔╘╚╞╠╤╦╧╩╪╬",
];
const upArms = [
  "│└┕┘┙├┝┟┢┤┥┧┪┴┵┶┷┼┽┾┿╁╅╆╈╘╛╞╡╧╪╵╽",
  "┃┖┗┚┛┞┠┡┣┦┨┩┫┸┹┺┻╀╂╃╄╇╉╊╋╹╿",
  "║╙╚╜╝╟╠╢╣╨╩╫╬",
];
const downArms = [
  "│┌┍┐┑├┝┞┡┤┥┦┩┬┭┮┯┼┽┾┿╀╃╄╇╒╕╞╡╤╪╷╿",
  "┃┎┏┒┓┟┠┢┣┧┨┪┫┰┱┲┳╁╂╅╆╈╉╊╋╻╽",
  "║╓╔╖╗╟╠╢╣╥╦╫╬",
];
function arm(groups: string[], text: string) {
  return groups.findIndex((group) => group.includes(text)) + 1;
}

function box(ctx: CanvasRenderingContext2D, text: string, w: number, h: number, line: number) {
  const x = Math.floor((w - line) / 2),
    y = Math.floor((h - line) / 2);
  const cx = x + line / 2,
    cy = y + line / 2;
  const dash = "╌╍╎╏┄┅┆┇┈┉┊┋".indexOf(text);
  if (dash >= 0) {
    const count = 2 + Math.floor(dash / 4);
    const horizontal = (dash & 2) === 0;
    const step = (horizontal ? w : h) / count;
    const size = line * (1 + (dash & 1));
    for (let i = 0; i < count; i++) {
      const start = Math.round((i + 0.12) * step);
      const length = Math.round((i + 0.88) * step) - start;
      if (horizontal) ctx.fillRect(start, Math.floor(cy - size / 2), length, size);
      else ctx.fillRect(Math.floor(cx - size / 2), start, size, length);
    }
    return;
  }
  const arc = "╭╮╯╰".indexOf(text);
  if (arc >= 0 || "╱╲╳".includes(text)) {
    ctx.beginPath();
    ctx.strokeStyle = ctx.fillStyle;
    ctx.lineWidth = line;
    if (arc >= 0) {
      const end = arc < 2 ? h : 0;
      ctx.moveTo(arc === 0 || arc === 3 ? w : 0, cy);
      ctx.arcTo(cx, cy, cx, end, Math.min(cx, w - cx, cy, h - cy));
      ctx.lineTo(cx, end);
    } else {
      if (text !== "╱") {
        ctx.moveTo(0, 0);
        ctx.lineTo(w, h);
      }
      if (text !== "╲") {
        ctx.moveTo(0, h);
        ctx.lineTo(w, 0);
      }
    }
    ctx.stroke();
    return;
  }
  const left = arm(leftArms, text),
    right = arm(rightArms, text),
    up = arm(upArms, text),
    down = arm(downArms, text);
  function axis(
    before: number,
    after: number,
    negative: number,
    positive: number,
    horizontal: boolean,
  ) {
    const length = horizontal ? w : h;
    const center = horizontal ? x : y;
    const cross = horizontal ? cy : cx;
    for (const direction of [-1, 1]) {
      const weight = direction < 0 ? before : after;
      if (!weight) continue;
      const size = weight === 2 ? line * 2 : line;
      for (const offset of weight === 3 ? [-line, line] : [0]) {
        const turn = offset < 0 ? negative : positive;
        const opposite = offset < 0 ? positive : negative;
        const inset = weight !== 3 ? 0 : turn === 3 ? -line : opposite === 3 ? line : 0;
        const start = direction < 0 ? 0 : center - inset;
        const extent = direction < 0 ? center + line + inset : length - start;
        const pos = Math.floor(cross - size / 2) + offset;
        if (horizontal) ctx.fillRect(start, pos, extent, size);
        else ctx.fillRect(pos, start, size, extent);
      }
    }
  }
  axis(left, right, up, down, true);
  axis(up, down, left, right, false);
}

export function drawCellGraphic(
  ctx: CanvasRenderingContext2D,
  text: string,
  left: number,
  top: number,
  width: number,
  height: number,
) {
  const scale = ctx.getTransform();
  const x = Math.round(left * scale.a),
    y = Math.round(top * scale.d);
  const w = Math.round((left + width) * scale.a) - x,
    h = Math.round((top + height) * scale.d) - y;
  const code = text.charCodeAt(0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, x, y);
  ctx.beginPath();
  ctx.rect(0, 0, w, h);
  ctx.clip();
  if (code >= 0x2800) {
    const radius = Math.min(w / 2, h / 4) * 0.35;
    for (const [index, bit] of braille.entries()) {
      if (!(code & bit)) continue;
      ctx.beginPath();
      ctx.arc(
        (((index % 2) + 0.5) * w) / 2,
        ((Math.floor(index / 2) + 0.5) * h) / 4,
        radius,
        0,
        2 * Math.PI,
      );
      ctx.fill();
    }
  } else if (code >= 0x2580) block(ctx, code, w, h, x, y);
  else box(ctx, text, w, h, Math.max(1, Math.round(scale.a)));
  ctx.restore();
}
