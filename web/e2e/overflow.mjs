// Shared by mobile.mjs, run.mjs, protect.mjs and break.mjs: what sticks out
// past the right edge of the viewport (overflowReport), and what overlaps
// inside a row (overlapReport). An element counts only if no ancestor clips or
// scrolls it (overflow other than visible), because a table inside a
// horizontally scrolling box is the intended narrow-screen layout.

/** @returns {Promise<{ scrollWidth: number, offenders: string[] }>} */
export async function overflowReport(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const clipped = (el) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== "visible") return true;
      }
      return false;
    };
    const offenders = [];
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.right <= vw + 0.5) continue;
      if (clipped(el)) continue;
      // Report the outermost offender only: skip an element whose parent already overflows.
      const pr = el.parentElement?.getBoundingClientRect();
      if (pr && pr.right > vw + 0.5 && el.parentElement !== document.body && !clipped(el.parentElement)) continue;
      const id = el.getAttribute("data-testid");
      const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).join(".")}` : "";
      const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 50);
      offenders.push(`${el.tagName.toLowerCase()}${cls}${id ? `[${id}]` : ""} right=${Math.round(r.right)} (+${Math.round(r.right - vw)} px) "${text}"`);
    }
    return { scrollWidth: document.documentElement.scrollWidth, offenders };
  });
}

/**
 * Parts of the same row that overlap on screen: for each element matching
 * `rowSel`, every pair of its parts (matching any of `partSels`) whose line
 * boxes intersect by more than half a pixel. Line boxes (getClientRects), so a
 * label that wraps is judged by its lines, not the box around them.
 * @returns {Promise<string[]>}
 */
export async function overlapReport(page, rowSel, partSels) {
  return page.evaluate(
    (rowSel, partSels) => {
      const out = [];
      const label = (el) => `${el.getAttribute("data-testid") ?? el.className} "${(el.textContent ?? "").trim().slice(0, 30)}"`;
      for (const row of document.querySelectorAll(rowSel)) {
        const parts = partSels.flatMap((s) => [...row.querySelectorAll(s)]).filter((el) => el.getClientRects().length > 0);
        for (let i = 0; i < parts.length; i++) {
          for (let j = i + 1; j < parts.length; j++) {
            const a = parts[i];
            const b = parts[j];
            if (a.contains(b) || b.contains(a)) continue;
            const hit = [...a.getClientRects()].some((p) =>
              [...b.getClientRects()].some((q) => p.width > 0 && q.width > 0 && p.left < q.right - 0.5 && q.left < p.right - 0.5 && p.top < q.bottom - 0.5 && q.top < p.bottom - 0.5),
            );
            if (hit) out.push(`${label(a)} overlaps ${label(b)}`);
          }
        }
      }
      return out;
    },
    rowSel,
    partSels,
  );
}
