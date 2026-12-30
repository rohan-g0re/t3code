import type { BinaryFileData } from "@excalidraw/excalidraw/types";

const LARGE_DATA_URL = 150_000;
const MAX_SIDE = 1_440;

/** A pasted screenshot can fill a drawing file by itself. WebP holds the same picture in far less. */
export async function shrinkPicture(file: BinaryFileData): Promise<BinaryFileData> {
  if (
    file.dataURL.length <= LARGE_DATA_URL ||
    !["image/png", "image/jpeg", "image/webp"].includes(file.mimeType)
  ) {
    return file;
  }
  try {
    const image = new Image();
    image.src = file.dataURL;
    await image.decode();
    const scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (context === null) return file;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const dataURL = canvas.toDataURL("image/webp", 0.85);
    if (!dataURL.startsWith("data:image/webp") || dataURL.length >= file.dataURL.length) {
      return file;
    }
    return { ...file, mimeType: "image/webp", dataURL: dataURL as BinaryFileData["dataURL"] };
  } catch {
    return file;
  }
}
