// Makes a small preview of a picture in the browser before uploading it, so message lists load quickly.
// The server checks the preview again and falls back to the original picture if it is missing.

const MAX_SIDE = 640;
const MAX_BYTES = 250 * 1024;
/** Pictures smaller than this are their own preview. */
const SMALL_ENOUGH = 80 * 1024;

function toBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

export async function makeThumb(file: File): Promise<Blob | null> {
  if (file.size <= SMALL_ENOUGH || typeof createImageBitmap !== 'function') return null;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    // JPEG has no transparency, so see-through areas become white rather than black.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    for (const quality of [0.82, 0.6, 0.4]) {
      const blob = await toBlob(canvas, quality);
      if (blob && blob.size > 0 && blob.size <= MAX_BYTES) return blob;
    }
    return null;
  } catch {
    return null; // not a picture the browser can read; the server decides whether to accept the file
  }
}

/** Saves a downloaded file to the person's computer. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
