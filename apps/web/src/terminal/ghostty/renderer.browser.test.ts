import { describe, expect, it } from "vite-plus/test";

import type { GhosttyCell, GhosttySnapshot } from "@t3tools/terminal-ghostty/core";
import { renderGhosttySnapshot } from "@t3tools/terminal-ghostty/renderer";

const background = { r: 255, g: 255, b: 255 };

const blank: GhosttyCell = {
  text: "",
  wide: 0,
  foreground: { r: 0, g: 0, b: 0 },
  background,
  bold: false,
  italic: false,
  invisible: false,
  strikethrough: false,
  overline: false,
  underline: false,
  selected: false,
};

/** Counts device pixels that are not the terminal background. */
function pixelsOffBackground(context: CanvasRenderingContext2D): number {
  const { data } = context.getImageData(0, 0, context.canvas.width, context.canvas.height);
  let count = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index] !== 255 || data[index + 1] !== 255 || data[index + 2] !== 255) count += 1;
  }
  return count;
}

/** A 40 by 60 CSS pixel canvas drawn at the given device pixel ratio. */
function scaledContext(scale: number): CanvasRenderingContext2D {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(40 * scale);
  canvas.height = Math.round(60 * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("2D canvas unavailable");
  context.setTransform(scale, 0, 0, scale, 0, 0);
  return context;
}

const layout = {
  metrics: { width: 7.8, height: 17, baseline: 13 },
  fontSize: 13,
  fontFamily: "monospace",
  padding: 4,
  originY: 4,
};

describe.each([1.25, 2.2])("renderGhosttySnapshot at a %sx device pixel ratio", (scale) => {
  it.each([
    ["bar", 0],
    ["block", 1],
  ])("erases a %s cursor completely when it blinks off", (_name, cursorStyle) => {
    const context = scaledContext(scale);
    const snapshot: GhosttySnapshot = {
      cols: 3,
      rows: 3,
      foreground: { r: 0, g: 0, b: 0 },
      background,
      cursor: { r: 0, g: 0, b: 0 },
      cursorX: 2,
      cursorY: 1,
      cursorVisible: true,
      cursorBlinking: true,
      cursorStyle,
      dirtyRows: new Set(),
      rowData: [0, 1, 2].map(() => ({
        cells: [blank, blank, blank],
        text: "",
        isWrapContinuation: false,
        wrapsToNext: false,
      })),
    };
    const options = { ...layout, context, snapshot };

    renderGhosttySnapshot({ ...options, forceFull: true, cursorOn: true });
    expect(pixelsOffBackground(context)).toBeGreaterThan(0);

    renderGhosttySnapshot({ ...options, forceFull: false, cursorOn: false, previousCursorY: 1 });
    expect(pixelsOffBackground(context)).toBe(0);
  });
});

function renderLine(context: CanvasRenderingContext2D, cells: GhosttyCell[], cursorX = -1) {
  renderGhosttySnapshot({
    ...layout,
    context,
    forceFull: true,
    cursorOn: true,
    snapshot: {
      cols: cells.length,
      rows: 1,
      foreground: blank.foreground,
      background,
      cursor: blank.foreground,
      cursorX,
      cursorY: 0,
      cursorVisible: cursorX >= 0,
      cursorBlinking: false,
      cursorStyle: 1,
      dirtyRows: new Set(),
      rowData: [
        {
          cells,
          text: cells.map((cell) => cell.text).join(""),
          isWrapContinuation: false,
          wrapsToNext: false,
        },
      ],
    },
  });
}

it.each([1, 1.25, 2, 2.2])("fills shade cells with pixel-aligned patterns at %sx", (scale) => {
  const context = scaledContext(scale);
  const cells = Array.from("░▒▓█", (text) => ({ ...blank, text }));
  for (const cursor of [-1, 1]) {
    renderLine(context, cells, cursor);
    const edge = (column: number) =>
      Math.round((layout.padding + column * layout.metrics.width) * scale);
    const y = Math.round(layout.originY * scale);
    const h = Math.round((layout.originY + layout.metrics.height) * scale) - y;
    for (let i = 0; i < 4; i++) {
      const data = context.getImageData(edge(i), y, edge(i + 1) - edge(i), h).data;
      const red = data.filter((_, index) => index % 4 === 0);
      expect(red.every((value) => value === 0 || value === 255)).toBe(true);
      expect(
        Math.abs(red.filter((value) => value === 0).length / red.length - (i + 1) / 4),
      ).toBeLessThan(0.05);
    }
  }
});

it("corrects low-contrast prompt text without recoloring adjacent graphics", () => {
  const context = scaledContext(2);
  const colors = { foreground: { r: 227, g: 229, b: 229 }, background: { r: 118, g: 159, b: 240 } };
  renderLine(
    context,
    Array.from("M█", (text) => ({ ...blank, text, ...colors })),
  );
  const pixels = context.getImageData(8, 8, 15, 34).data;
  expect(Math.min(...pixels.filter((_, i) => i % 4 === 0))).toBeLessThan(60);
  expect([...context.getImageData(30, 20, 1, 1).data]).toEqual([227, 229, 229, 255]);
});
