import { useEffect, useMemo, useRef, useState } from 'react';
import { getDareProofSignedUrl, prepareImageForUpload } from '../lib/imageUpload';
import { Err } from './UI.jsx';

export function ProofPhotoViewer({ storagePath, label = 'View Photo Proof' }) {
  const [signedState, setSignedState] = useState({ path: '', url: '' });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const signedUrl = signedState.path === storagePath ? signedState.url : '';

  if (!storagePath) return null;

  const handleLoad = async () => {
    if (loading) return;
    setError('');
    setLoading(true);
    try {
      const url = await getDareProofSignedUrl(storagePath, 120);
      setSignedState({ path: storagePath, url: url || '' });
    } catch (err) {
      setError(err.message || 'Unable to load photo proof.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-2">
      {!signedUrl ? (
        <button
          type="button"
          className="btn2 text-xs"
          disabled={loading}
          onClick={handleLoad}
        >
          {loading ? 'Loading photo…' : `📷 ${label}`}
        </button>
      ) : (
        <div className="space-y-1">
          <img
            src={signedUrl}
            alt="Dare completion proof"
            loading="lazy"
            className="max-h-72 rounded-lg border border-white/15 object-contain bg-black/30"
            onError={() => {
              setSignedState({ path: '', url: '' });
              setError('Photo link expired or unavailable. Click to reload.');
            }}
          />
          <button
            type="button"
            className="text-xs text-gold hover:underline"
            onClick={() => setSignedState({ path: '', url: '' })}
          >
            Hide photo
          </button>
        </div>
      )}
      <Err e={error} />
    </div>
  );
}

export function PhotoProofInput({
  prepared,
  onSelectPrepared,
  disabled = false,
  progress = null,
  onCancelUpload,
}) {
  const inputRef = useRef(null);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState('');

  const previewUrl = useMemo(
    () => (prepared?.blob ? URL.createObjectURL(prepared.blob) : ''),
    [prepared]
  );

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleFileChange = async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;

    setError('');
    setProcessing(true);
    try {
      const result = await prepareImageForUpload(file);
      onSelectPrepared(result);
    } catch (err) {
      onSelectPrepared(null);
      setError(err.message || 'Could not process image.');
    } finally {
      setProcessing(false);
    }
  };

  const handleClear = () => {
    setError('');
    onSelectPrepared(null);
  };

  return (
    <div className="space-y-2 rounded-lg border border-white/10 bg-white/5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs opacity-80">
          Photo proof (optional · JPEG, PNG, WebP · auto-compressed to ~300 KB, EXIF stripped)
        </span>
        <div className="flex gap-2">
          <input
            ref={inputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            disabled={disabled || processing}
            onChange={handleFileChange}
            aria-label="Choose photo proof"
          />
          <button
            type="button"
            className="btn2 text-xs"
            disabled={disabled || processing}
            onClick={() => inputRef.current?.click()}
          >
            {processing ? 'Optimizing…' : prepared ? 'Change Photo' : '📷 Attach Photo'}
          </button>
          {prepared && !disabled && (
            <button type="button" className="btn2 text-xs text-red" onClick={handleClear}>
              Remove
            </button>
          )}
        </div>
      </div>

      <Err e={error} />

      {previewUrl && prepared && (
        <div className="space-y-1">
          <img
            src={previewUrl}
            alt="Selected dare proof preview"
            className="max-h-48 rounded-lg border border-white/15 object-contain bg-black/30"
          />
          <p className="text-xs opacity-75">
            Ready: {Math.round(prepared.sizeBytes / 1024)} KB · {prepared.width}×{prepared.height}
          </p>
        </div>
      )}

      {typeof progress === 'number' && (
        <div className="space-y-1">
          <div className="w-full bg-white/10 rounded-full h-2 overflow-hidden">
            <div
              className="bg-gold h-2 transition-all"
              style={{ width: `${progress}%` }}
              role="progressbar"
              aria-valuenow={progress}
              aria-valuemin={0}
              aria-valuemax={100}
            />
          </div>
          <div className="flex justify-between items-center text-xs">
            <span>Uploading photo… {progress}%</span>
            {onCancelUpload && (
              <button type="button" className="text-red hover:underline" onClick={onCancelUpload}>
                Cancel upload
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
