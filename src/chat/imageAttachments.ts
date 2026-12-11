/** Checks for images attached in the composer (#59); the webview checks too, but it is untrusted input. */
import { base64Bytes } from '../model/images';
import {
  formatBytes,
  IMAGE_TYPES_NOTICE,
  isBase64,
  isImageMime,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  NO_IMAGES_NOTICE,
  TOO_MANY_IMAGES_NOTICE,
} from './webview/images';

/** Why an image cannot be attached, or undefined when it can. */
export function imageAttachmentProblem(image: {
  acceptsImages: boolean;
  /** Images already attached to the prompt. */
  imageCount: number;
  mimeType: string;
  data: string;
}): string | undefined {
  if (!image.acceptsImages) return NO_IMAGES_NOTICE;
  if (image.imageCount >= MAX_IMAGES) return TOO_MANY_IMAGES_NOTICE;
  if (!isImageMime(image.mimeType)) return IMAGE_TYPES_NOTICE;
  if (image.data === '' || !isBase64(image.data)) return 'The image could not be read.';
  const bytes = base64Bytes(image.data);
  return bytes > MAX_IMAGE_BYTES
    ? `The image is too large (${formatBytes(bytes)}; the limit is ${formatBytes(MAX_IMAGE_BYTES)}).`
    : undefined;
}
