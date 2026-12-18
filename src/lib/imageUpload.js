import { supabase, supabaseAnonKey, supabaseUrl } from './supabase';

export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_RAW_FILE_BYTES = 15 * 1024 * 1024; // 15 MB raw guard
export const TARGET_UPLOAD_BYTES = 300 * 1024; // ~300 KB target
export const MAX_UPLOAD_BYTES = 512 * 1024; // 512 KB hard cap
export const MAX_IMAGE_EDGE = 1280;

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
        close: () => bitmap.close?.(),
      };
    } catch {
      // Fall through to HTMLImageElement
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
        close: () => URL.revokeObjectURL(url),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode image. Please choose a valid JPEG, PNG, or WebP photo.'));
    };
    img.src = url;
  });
}

/**
 * Validates, strips EXIF metadata (via canvas re-encoding), resizes, and compresses
 * a user-selected image to ~300 KB (hard max 512 KB).
 */
export async function prepareImageForUpload(file) {
  if (!file) {
    throw new Error('No file selected.');
  }
  if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
    throw new Error('Unsupported file type. Please select a JPEG, PNG, or WebP image.');
  }
  if (file.size === 0) {
    throw new Error('Selected file is empty.');
  }
  if (file.size > MAX_RAW_FILE_BYTES) {
    throw new Error('Image is too large (max 15 MB before compression).');
  }

  const decoded = await decodeImage(file);
  try {
    if (!decoded.width || !decoded.height) {
      throw new Error('Invalid image dimensions.');
    }

    const attemptConfigs = [
      { maxEdge: MAX_IMAGE_EDGE, qualities: [0.82, 0.7, 0.58, 0.46] },
      { maxEdge: 960, qualities: [0.68, 0.52, 0.4] },
    ];

    let bestBlob = null;
    let bestWidth = decoded.width;
    let bestHeight = decoded.height;

    for (const cfg of attemptConfigs) {
      const scale = Math.min(1, cfg.maxEdge / Math.max(decoded.width, decoded.height));
      const targetW = Math.max(1, Math.round(decoded.width * scale));
      const targetH = Math.max(1, Math.round(decoded.height * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Browser canvas is unavailable for image processing.');
      }
      ctx.drawImage ? decoded.draw(ctx, targetW, targetH) : null;

      for (const q of cfg.qualities) {
        let blob = await canvasToBlob(canvas, 'image/webp', q);
        if (!blob || blob.type !== 'image/webp') {
          blob = await canvasToBlob(canvas, 'image/jpeg', q);
        }
        if (!blob) continue;

        bestBlob = blob;
        bestWidth = targetW;
        bestHeight = targetH;

        if (blob.size <= TARGET_UPLOAD_BYTES) {
          const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
          return {
            blob,
            fileName: `proof.${ext}`,
            mimeType: blob.type,
            sizeBytes: blob.size,
            width: bestWidth,
            height: bestHeight,
          };
        }
      }
    }

    if (!bestBlob || bestBlob.size > MAX_UPLOAD_BYTES) {
      throw new Error('Could not compress image below the 512 KB limit. Please choose a smaller photo.');
    }

    const ext = bestBlob.type === 'image/webp' ? 'webp' : 'jpg';
    return {
      blob: bestBlob,
      fileName: `proof.${ext}`,
      mimeType: bestBlob.type,
      sizeBytes: bestBlob.size,
      width: bestWidth,
      height: bestHeight,
    };
  } finally {
    decoded.close?.();
  }
}

/**
 * Uploads a prepared image to the trusted Supabase Edge Function boundary
 * with upload progress and cancellation support.
 */
export async function uploadDareProof({ dareId, blob, fileName, onProgress, signal }) {
  const { data: sessionData, error: sessErr } = await supabase.auth.getSession();
  const accessToken = sessionData?.session?.access_token;
  if (sessErr || !accessToken) {
    throw new Error('Your session has expired. Please log in again.');
  }

  const formData = new FormData();
  formData.append('dareId', dareId);
  formData.append('file', blob, fileName || 'proof.webp');

  const endpoint = `${supabaseUrl}/functions/v1/upload-dare-proof`;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', endpoint, true);
    xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);
    xhr.setRequestHeader('apikey', supabaseAnonKey);

    const onAbort = () => {
      xhr.abort();
      reject(new DOMException('Upload cancelled.', 'AbortError'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && typeof onProgress === 'function') {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      let parsed = null;
      try {
        parsed = JSON.parse(xhr.responseText || '{}');
      } catch {
        parsed = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && parsed) {
        resolve(parsed);
        return;
      }
      const msg = parsed?.error || `Upload failed (HTTP ${xhr.status}).`;
      reject(new Error(msg));
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Network error while uploading photo. Please check your connection and try again.'));
    };

    xhr.send(formData);
  });
}

/**
 * Generates a short-lived signed URL for a private dare-proofs object.
 */
export async function getDareProofSignedUrl(storagePath, expiresInSeconds = 120) {
  if (!storagePath) return null;
  const { data, error } = await supabase.storage
    .from('dare-proofs')
    .createSignedUrl(storagePath, expiresInSeconds);
  if (error) {
    throw new Error(error.message || 'Unable to load photo proof.');
  }
  return data?.signedUrl || null;
}
