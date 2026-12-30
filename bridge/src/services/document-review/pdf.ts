import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { RepoReaderError } from "../../runtime/errors.js";
import { MAX_ITEM_CHARS, type ExtractedDocument, type ReviewWindow } from "./types.js";

const require = createRequire(import.meta.url);
const TIMEOUT_MS = 8_000;
const MAX_WORKERS = 2;
let activeWorkers = 0;

type WorkerResult = ExtractedDocument | { invalid: true };

export async function extractPdf(bytes: Buffer, { start, limit }: ReviewWindow): Promise<ExtractedDocument> {
  const invalidPdf = () => new RepoReaderError("UNSUPPORTED_FILE_TYPE", "Invalid or password-protected PDF");
  if (!bytes.subarray(0, 1024).includes("%PDF-")) throw invalidPdf();
  if (activeWorkers >= MAX_WORKERS) {
    throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", "All PDF review workers are busy; try again", { retryable: true });
  }

  ++activeWorkers;
  let worker: Worker | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const data = new Uint8Array(bytes);
    const parser = worker = new Worker(require.resolve("#document-pdf-worker"), {
      workerData: { data, start, limit, maxChars: MAX_ITEM_CHARS },
      transferList: [data.buffer],
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
      // Text extraction needs no rendering. Keep PDF.js's optional native
      // canvas binding out of these short-lived workers on Windows and Unix.
      execArgv: ["--no-addons"],
      env: {},
      stdout: true,
      stderr: true
    });
    // Parser diagnostics may contain unreviewed document content.
    parser.stdout.resume();
    parser.stderr.resume();

    const result = await new Promise<WorkerResult>((resolve, reject) => {
      timeout = setTimeout(() => reject(new RepoReaderError("SIZE_LIMIT_EXCEEDED", "PDF review exceeded its time limit")), TIMEOUT_MS);
      parser.once("message", resolve);
      parser.once("error", (error: Error & { code?: string }) => {
        reject(error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? new RepoReaderError("SIZE_LIMIT_EXCEEDED", "PDF review exceeded its memory limit")
          : new RepoReaderError("INTERNAL_ERROR", "PDF review worker failed"));
      });
      parser.once("exit", () => reject(new RepoReaderError("INTERNAL_ERROR", "PDF review worker exited")));
    });
    if ("invalid" in result) throw invalidPdf();
    return result;
  } finally {
    clearTimeout(timeout);
    try {
      await worker?.terminate();
    } finally {
      --activeWorkers;
    }
  }
}
