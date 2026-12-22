// The sandbox has an opaque origin. Keep the query, document text and selection inside it.
export function listenForFind() {
  let bar;
  let input;
  let previous;
  let matches = [];
  let index = 0;
  let count;
  let style;

  function select(delta) {
    CSS.highlights.delete("t3-current");
    if (!matches.length) {
      count.textContent = input.value ? "0/0" : "";
      return;
    }
    index = (index + delta + matches.length) % matches.length;
    const range = matches[index];
    count.textContent = String(index + 1) + "/" + matches.length;
    const active = new Highlight(range);
    active.priority = 1;
    CSS.highlights.set("t3-current", active);
    range.startContainer.parentElement.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = range.getBoundingClientRect();
    if (rect.top < 48 || rect.bottom > innerHeight) window.scrollBy(0, rect.top - innerHeight / 2);
  }

  function search() {
    matches = [];
    index = 0;
    CSS.highlights.delete("t3-results");
    const query = input.value;
    if (query) {
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const results = new Highlight();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.parentElement.closest("script,style,noscript,textarea,select")) continue;
        for (const match of node.data.matchAll(pattern)) {
          const range = new Range();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          if (
            !range.getClientRects().length ||
            getComputedStyle(node.parentElement).visibility !== "visible"
          )
            continue;
          results.add(range);
          matches.push(range);
        }
      }
      CSS.highlights.set("t3-results", results);
    }
    select(0);
  }

  function close() {
    CSS.highlights.delete("t3-results");
    CSS.highlights.delete("t3-current");
    matches = [];
    style.remove();
    bar.remove();
    previous?.focus?.({ preventScroll: true });
    bar = null;
  }

  function open() {
    previous = document.activeElement;
    bar = document.createElement("div");
    bar.style.cssText =
      "all:initial;position:fixed;inset:8px 8px auto auto;z-index:2147483647;max-width:95vw";
    const root = bar.attachShadow({ mode: "closed" });
    style = document.createElement("style");
    style.textContent =
      "::highlight(t3-results){background:#ffe27a;color:#151515}::highlight(t3-current){background:#ff932e;color:#151515}";
    document.head.append(style);
    const layout = document.createElement("div");
    layout.style.cssText =
      "display:flex;align-items:center;gap:4px;padding:6px;border:1px solid GrayText;border-radius:8px;background:Canvas;color:CanvasText;font:13px system-ui;box-shadow:0 2px 10px #0002";
    input = document.createElement("input");
    input.type = "search";
    input.style.cssText = "min-width:0;font:inherit";
    input.ariaLabel = "Find";
    input.addEventListener("input", search);
    count = document.createElement("output");
    layout.append(input, count);
    for (const [label, action] of [
      ["↑", () => select(-1)],
      ["↓", () => select(1)],
      ["×", close],
    ]) {
      const button = document.createElement("button");
      button.textContent = label;
      button.onclick = action;
      layout.append(button);
    }
    root.append(layout);
    document.body.append(bar);
  }

  window.addEventListener(
    "keydown",
    (event) => {
      if (event.isComposing || !bar) return;
      if (event.key === "Escape") close();
      else if (event.target === bar && event.key === "Enter" && input.matches(":focus"))
        select(event.shiftKey ? -1 : 1);
      else return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true,
  );

  // On bubble, so a page that handles its own Find keeps it. Ctrl+F moves the cursor on macOS.
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  window.addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.shiftKey ||
      event.metaKey !== mac ||
      event.ctrlKey === mac ||
      event.key.toLowerCase() !== "f" ||
      !CSS.highlights ||
      !window.Highlight
    )
      return;
    event.preventDefault();
    if (!bar) open();
    input.focus();
    input.select();
  });
}
