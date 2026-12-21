/**
 * Download helper for off-ramp receipt bundles.
 *
 * Re-uses the File System Access API path from ../tax-lot-download.ts so the
 * receipt shares the same streaming/fallback behaviour without duplicating it.
 */

import { serializeReceipt, receiptFilename, type OfframpReceipt } from "./receipt.ts";

const FALLBACK_MAX_BYTES = 8 * 1024 * 1024;

interface FileWritable {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

interface SaveFilePicker {
  showSaveFilePicker?: (options: {
    suggestedName: string;
    types: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<{ createWritable(): Promise<FileWritable> }>;
}

export interface ReceiptDownloadResult {
  bytes: number;
  streamed: boolean;
  filename: string;
}

/**
 * Downloads a receipt bundle as a JSON file.
 *
 * Uses the File System Access API when available (Chrome / Edge) so the
 * download works for large bundles; falls back to a Blob URL anchor click
 * in other browsers.  Both paths work fully offline from already-fetched
 * status data — no network call is made here.
 */
export async function downloadReceiptBundle(
  receipt: OfframpReceipt,
  signal?: AbortSignal
): Promise<ReceiptDownloadResult> {
  signal?.throwIfAborted();
  const json = serializeReceipt(receipt);
  const filename = receiptFilename(receipt);
  const bytes = new TextEncoder().encode(json).byteLength;

  if (bytes > FALLBACK_MAX_BYTES) {
    throw new Error(
      "Receipt bundle exceeds the in-memory limit. Use a File System Access browser."
    );
  }

  const picker = (window as unknown as SaveFilePicker).showSaveFilePicker;
  if (picker) {
    const handle = await picker.call(window, {
      suggestedName: filename,
      types: [{ description: "JSON receipt", accept: { "application/json": [".json"] } }],
    });
    const writable = await handle.createWritable();
    try {
      signal?.throwIfAborted();
      await writable.write(json);
      await writable.close();
    } catch (error) {
      await writable.close().catch(() => undefined);
      throw error;
    }
    return { bytes, streamed: true, filename };
  }

  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return { bytes, streamed: false, filename };
}
