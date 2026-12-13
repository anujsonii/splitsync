import { preprocessToCanvas } from '@/features/receipts/preprocess';
import { parseReceipt, type ParsedReceipt } from '@/features/receipts/parse';

/**
 * Running Tesseract in the browser.
 *
 * ## Where the work happens
 *
 * tesseract.js spawns its own Web Worker and runs WebAssembly inside it, so
 * recognition never touches the main thread. That matters more than it might
 * sound: OCR on a phone takes several seconds, and doing it on the main thread
 * would freeze the page — no spinner, no progress, no scrolling — which reads
 * as a crash rather than as work in progress.
 *
 * The preprocessing *does* run on the main thread, because it needs a canvas.
 * It is a few hundred milliseconds on a downscaled image, which is why that is
 * acceptable where seconds would not be.
 *
 * ## What it takes to work offline
 *
 * Two of the three pieces are served from this origin: the worker script and
 * the WebAssembly core are copied out of `node_modules` at build time (see
 * `scripts/copy-tesseract.mjs`) and cached on first use.
 *
 * The third — the trained English model, around 10 MB — is not in the npm
 * package and has no business in a git repository, so it is fetched from
 * jsdelivr the first time and then cached by the service worker *and* by
 * tesseract.js in IndexedDB. The honest consequence: **the first scan needs a
 * connection; every scan after it does not.** The UI says so rather than
 * failing with a network error, because "it worked yesterday on the train"
 * has to be a true statement about this app.
 */

export type OcrStage = 'preparing' | 'loading' | 'recognising' | 'parsing' | 'done';

export interface OcrProgress {
  readonly stage: OcrStage;
  /** 0–1 across the whole operation, for a determinate progress bar. */
  readonly progress: number;
  /** A short phrase for the user, not Tesseract's internal status string. */
  readonly label: string;
}

export interface OcrResult {
  readonly receipt: ParsedReceipt;
  /** The full recognised text, for the "show raw text" fallback. */
  readonly text: string;
  /** Tesseract's own confidence, 0–100. Low means "check this carefully". */
  readonly confidence: number;
}

/** Raised for something the user can act on, with wording they can act on. */
export class OcrError extends Error {
  readonly recoverable: boolean;

  constructor(message: string, options?: { recoverable?: boolean; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'OcrError';
    this.recoverable = options?.recoverable ?? true;
  }
}

/** Served from this origin; see scripts/copy-tesseract.mjs. */
const WORKER_PATH = '/tesseract/worker.min.js';
const CORE_PATH = '/tesseract/core';

/**
 * Weights for the overall progress bar.
 *
 * Loading the model dominates the first run and is nearly free afterwards, so
 * the bar would stall at 10% once and fly past it forever after. These weights
 * keep it honest in the common case rather than exact in the rare one.
 */
const STAGE_WEIGHT = { preparing: 0.1, loading: 0.25, recognising: 0.6, parsing: 0.05 } as const;

function overallProgress(stage: OcrStage, within: number): number {
  switch (stage) {
    case 'preparing':
      return STAGE_WEIGHT.preparing * within;
    case 'loading':
      return STAGE_WEIGHT.preparing + STAGE_WEIGHT.loading * within;
    case 'recognising':
      return STAGE_WEIGHT.preparing + STAGE_WEIGHT.loading + STAGE_WEIGHT.recognising * within;
    case 'parsing':
      return 1 - STAGE_WEIGHT.parsing * (1 - within);
    case 'done':
      return 1;
  }
}

const STAGE_LABEL: Record<OcrStage, string> = {
  preparing: 'Preparing the photo',
  loading: 'Loading the text recogniser',
  recognising: 'Reading the receipt',
  parsing: 'Finding the items',
  done: 'Done',
};

/** Decode a file into something a canvas can draw. */
async function decode(file: File): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      // Preferred: decoding happens off the main thread, and the result needs
      // no document to exist.
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => {
          bitmap.close();
        },
      };
    } catch {
      // Fall through: some browsers reject HEIC and other camera formats here
      // but will still decode them through an <img>.
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => {
        resolve(element);
      };
      element.onerror = () => {
        reject(new OcrError('That file could not be opened as an image'));
      };
      element.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      release: () => {
        URL.revokeObjectURL(url);
      },
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export interface RecognizeOptions {
  readonly onProgress?: (progress: OcrProgress) => void;
  /** Injected in tests. */
  readonly isOnline?: () => boolean;
}

/**
 * Read a receipt photograph.
 *
 * The worker is created and terminated per scan rather than kept alive. A
 * resident worker holds several hundred megabytes of WebAssembly heap, which
 * on a mid-range phone is the difference between the app staying open in the
 * background and being killed by the system.
 */
export async function recognizeReceipt(
  file: File,
  { onProgress, isOnline = () => globalThis.navigator?.onLine !== false }: RecognizeOptions = {},
): Promise<OcrResult> {
  const report = (stage: OcrStage, within: number) => {
    onProgress?.({ stage, progress: overallProgress(stage, within), label: STAGE_LABEL[stage] });
  };

  if (!file.type.startsWith('image/')) {
    throw new OcrError('Choose a photo of the receipt', { recoverable: false });
  }

  report('preparing', 0);
  const { source, width, height, release } = await decode(file);
  let canvas: HTMLCanvasElement;
  try {
    canvas = preprocessToCanvas(source, width, height);
  } finally {
    release();
  }
  report('preparing', 1);

  // Imported here, not at the top: tesseract.js is ~400 kB of JavaScript that
  // only someone who scans a receipt should ever download.
  const { createWorker } = await import('tesseract.js');

  report('loading', 0);
  let worker: Awaited<ReturnType<typeof createWorker>>;
  try {
    worker = await createWorker('eng', undefined, {
      workerPath: WORKER_PATH,
      corePath: CORE_PATH,
      logger: (message: { status: string; progress: number }) => {
        if (message.status === 'recognizing text') {
          report('recognising', message.progress);
        } else {
          report('loading', message.progress);
        }
      },
    });
  } catch (error) {
    // The overwhelmingly likely cause, and the one worth naming precisely.
    if (!isOnline()) {
      throw new OcrError(
        'Scanning needs to download its text recogniser once. Connect to the internet for the first scan — after that it works offline.',
        { cause: error },
      );
    }
    throw new OcrError('The text recogniser could not be loaded', { cause: error });
  }

  try {
    const { data } = await worker.recognize(canvas);
    report('parsing', 0);
    const receipt = parseReceipt(data.text);
    report('done', 1);
    return { receipt, text: data.text, confidence: data.confidence };
  } catch (error) {
    throw new OcrError('The receipt could not be read', { cause: error });
  } finally {
    // Always, including on failure: a leaked worker keeps its WebAssembly heap
    // alive for the lifetime of the tab.
    await worker.terminate();
  }
}
