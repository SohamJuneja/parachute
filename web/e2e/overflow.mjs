// Shared by mobile.mjs, run.mjs and protect.mjs: what sticks out past the
// right edge of the viewport. An element counts only if no ancestor clips or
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
