import { createRequire } from "node:module";
import { dirname, sep } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";

const { data, start, limit, maxChars } = workerData;
const packageDir = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const loadingTask = getDocument({
  data,
  isEvalSupported: false,
  enableXfa: false,
  disableFontFace: true,
  useSystemFonts: false,
  useWorkerFetch: false,
  cMapUrl: packageDir + sep + "cmaps" + sep,
  standardFontDataUrl: packageDir + sep + "standard_fonts" + sep,
  verbosity: VerbosityLevel.ERRORS,
  stopAtErrors: true
});

async function pageText(page) {
  const reader = page.streamTextContent().getReader();
  let text = "";
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text, truncated };
    // Drain within the worker deadline without retaining the remainder of the page.
    if (truncated) continue;
    for (const item of value.items) {
      if (typeof item.str !== "string") continue;
      const ending = item.hasEOL ? "\n" : "";
      const room = maxChars - text.length;
      text += item.str.slice(0, room) + ending;
      if (item.str.length + ending.length > room) {
        text = text.slice(0, maxChars);
        truncated = true;
        break;
      }
    }
  }
}

let result;
try {
  const pdf = await loadingTask.promise;
  const items = [];
  const end = Math.min(start + limit - 1, pdf.numPages);
  for (let index = start; index <= end; ++index) {
    const page = await pdf.getPage(index);
    items.push({ index, ...await pageText(page) });
    page.cleanup();
  }
  result = { items, next_start: end < pdf.numPages ? end + 1 : null };
} catch {
  result = { invalid: true };
} finally {
  await loadingTask.destroy();
}
parentPort.postMessage(result);
