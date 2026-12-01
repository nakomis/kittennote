import { type EnexParseResult, parseEnex } from '@kittennote/core';
import type { WorkerResponse } from './enex.worker';

/**
 * Parses an ENEX export off the main thread when Web Workers are available, otherwise inline.
 * Large exports (hundreds of MB of base64) would otherwise freeze the page.
 */
export async function parseEnexFile(file: File): Promise<EnexParseResult> {
  const xml = await file.text();
  if (typeof Worker === 'undefined') return parseEnex(xml);
  return new Promise<EnexParseResult>((resolve, reject) => {
    const worker = new Worker(new URL('./enex.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      worker.terminate();
      if (e.data.ok) resolve(e.data.result);
      else reject(new Error(e.data.message));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || 'Could not parse the export.'));
    };
    worker.postMessage({ xml });
  });
}
