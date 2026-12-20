/**
 * The shape of a generated picture.
 *
 * An image model that is not told the shape copies it from the photos it was given. Those are phone selfies:
 * tall. The first frame of a 16:9 shot then came back 768×1344 and the middle of it was cut out to fit, which
 * kept a third of the picture and cut the artist's head off; the video engine, starting from a chest, made the
 * face up. (Measured: 40 of the last 40 first frames.) So the shape is always asked for, in the words each
 * family of models understands, and a picture that still comes back in another shape keeps its heads.
 */

/** The shape asked for, as request fields. Unknown models get none (their picture is fitted afterwards). */
export function shapeFields(endpoint: string, aspect: string): Record<string, string> {
  const [w, h] = aspect.split(':').map(Number);
  const ratio = w && h ? w / h : 1;
  if (/nano-banana|gemini|imagen|kontext|grok|reve/i.test(endpoint)) return { aspect_ratio: aspect };
  if (/gpt-image/i.test(endpoint)) return { image_size: ratio > 1.1 ? '1536x1024' : ratio < 0.9 ? '1024x1536' : '1024x1024' };
  if (/seedream|flux|qwen/i.test(endpoint)) return { image_size: ratio > 1.5 ? 'landscape_16_9' : ratio > 1.1 ? 'landscape_4_3' : ratio < 0.67 ? 'portrait_16_9' : ratio < 0.9 ? 'portrait_4_3' : 'square_hd' };
  return {};
}

/** Where the crop sits when a picture is too tall for the frame: 0 = its top edge, 0.5 = its middle. Heads are near the top. */
export const HEADS = 0.12;

/** A saved image result (fal.ai) whose shape is not the film's: filmed from, it would lose most of the picture. Unknown size = fine. */
export function wrongShape(result: unknown, aspect: string): boolean {
  const output = result as { images?: { width?: number | null; height?: number | null }[]; image?: { width?: number | null; height?: number | null } } | null | undefined;
  const image = output?.images?.[0] ?? output?.image;
  const [w, h] = aspect.split(':').map(Number);
  if (!image?.width || !image.height || !w || !h) return false;
  return Math.abs(image.width / image.height / (w / h) - 1) > 0.2;
}
