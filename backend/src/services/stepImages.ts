import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { IMAGE_TYPES } from "./security.js";
import { uploadDir } from "./storage.js";

/**
 * Delete stored screenshots once their steps are gone, so they are no longer served under /uploads.
 * A file that cannot be deleted is logged; the steps are deleted either way.
 */
export async function deleteStepImages(names: (string | null)[]): Promise<void> {
  for (const name of names) {
    if (!name) continue;
    try {
      await unlink(path.join(uploadDir(), path.basename(name)));
    } catch (err: any) {
      if (err?.code !== "ENOENT") console.error(`Could not delete the screenshot ${name}:`, err);
    }
  }
}

/** The screenshot as a data: URI, so an exported file does not depend on the server. Null when the file is gone. */
export async function stepImageDataUri(name: string): Promise<string | null> {
  const ext = path.extname(name).toLowerCase();
  const type = Object.keys(IMAGE_TYPES).find((t) => IMAGE_TYPES[t] === ext) ?? "image/png";
  try {
    const data = await readFile(path.join(uploadDir(), path.basename(name)));
    return `data:${type};base64,${data.toString("base64")}`;
  } catch (err) {
    console.error(`Export: could not read the screenshot ${name}:`, err);
    return null;
  }
}

/** The screenshot in a format PDFKit reads: PNG and JPEG as stored, anything else (WebP, GIF) as PNG. Null when unreadable. */
export async function stepImageForPdf(name: string): Promise<Buffer | null> {
  try {
    const data = await readFile(path.join(uploadDir(), path.basename(name)));
    const { format } = await sharp(data).metadata();
    return format === "png" || format === "jpeg" ? data : await sharp(data).png().toBuffer();
  } catch (err) {
    console.error(`PDF export: could not read the screenshot ${name}:`, err);
    return null;
  }
}
