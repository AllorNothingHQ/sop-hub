import { unlink } from "node:fs/promises";
import path from "node:path";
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
