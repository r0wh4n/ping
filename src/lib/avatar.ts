// Profile photos: a path in the public avatars bucket (profiles.avatar) and the
// square JPEG a picked photo becomes before upload.

const BASE = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/avatars/`;

export const avatarUrl = (path?: string | null) => (path ? BASE + path : undefined);

/** The middle square of a photo at 512 px. Redrawing on a canvas also drops EXIF (GPS included). */
export async function squarePhoto(file: File, size = 512): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.min(size, side);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("No canvas.");
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.85));
    if (!blob) throw new Error("Couldn't read that photo.");
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}
