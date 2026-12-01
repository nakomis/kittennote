/// <reference lib="webworker" />
import { type EnexParseResult, parseEnex } from '@kittennote/core';

export interface WorkerRequest {
  xml: string;
}
export type WorkerResponse = { ok: true; result: EnexParseResult } | { ok: false; message: string };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  try {
    const result = await parseEnex(event.data.xml);
    const transfer = result.notes.flatMap((n) => n.resources.map((r) => r.bytes.buffer));
    (self as unknown as Worker).postMessage(
      { ok: true, result } satisfies WorkerResponse,
      transfer as ArrayBuffer[],
    );
  } catch (e) {
    (self as unknown as Worker).postMessage({
      ok: false,
      message: e instanceof Error ? e.message : String(e),
    } satisfies WorkerResponse);
  }
};
