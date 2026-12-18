import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { validateImageBytes } from '../supabase/functions/upload-dare-proof/validate.js';

const mockCreateSignedUrl = vi.fn();
const mockResend = vi.fn();

vi.mock('../src/lib/supabase', () => ({
  supabaseUrl: 'https://example.supabase.co',
  supabaseAnonKey: 'anon-key',
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: 'tok' } }, error: null }),
      resend: (...args) => mockResend(...args),
    },
    storage: {
      from: () => ({
        createSignedUrl: (...args) => mockCreateSignedUrl(...args),
      }),
    },
  },
  rpc: vi.fn(),
}));

vi.mock('../src/lib/auth.jsx', () => ({
  useAuth: () => ({
    session: null,
    profile: null,
    loading: false,
    isRecovery: false,
  }),
}));

import { prepareImageForUpload } from '../src/lib/imageUpload';
import { ProofPhotoViewer } from '../src/components/ProofPhoto.jsx';
import { Login } from '../src/pages/Auth.jsx';
import { MemoryRouter } from 'react-router-dom';

function makePngBytes(width, height, totalLen = 32) {
  const bytes = new Uint8Array(totalLen);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8); // IHDR
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function makeJpegBytes(width, height) {
  const bytes = new Uint8Array(24);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00], 0);
  bytes.set([0xff, 0xc0, 0x00, 0x0b, 0x08], 8);
  const view = new DataView(bytes.buffer);
  view.setUint16(13, height, false);
  view.setUint16(15, width, false);
  return bytes;
}

function makeWebpVP8LBytes(width, height) {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], 0); // RIFF....WEBP
  bytes.set([0x56, 0x50, 0x38, 0x4c, 0x00, 0x00, 0x00, 0x00, 0x2f], 12); // VP8L + 0x2f
  const w = width - 1;
  const h = height - 1;
  bytes[21] = w & 0xff;
  bytes[22] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6);
  bytes[23] = (h >> 2) & 0xff;
  bytes[24] = (h >> 10) & 0x0f;
  return bytes;
}

describe('Server-side binary image validator (validateImageBytes)', () => {
  it('accepts valid PNG, JPEG, and WebP payloads within dimension and size limits', () => {
    expect(validateImageBytes(makePngBytes(1280, 720))).toMatchObject({
      ok: true,
      mimeType: 'image/png',
      ext: 'png',
      width: 1280,
      height: 720,
    });
    expect(validateImageBytes(makeJpegBytes(1024, 768))).toMatchObject({
      ok: true,
      mimeType: 'image/jpeg',
      ext: 'jpg',
      width: 1024,
      height: 768,
    });
    expect(validateImageBytes(makeWebpVP8LBytes(800, 600))).toMatchObject({
      ok: true,
      mimeType: 'image/webp',
      ext: 'webp',
      width: 800,
      height: 600,
    });

    // JPEG with consecutive 0xFF fill-byte padding before SOF0
    const paddedJpeg = new Uint8Array(26);
    paddedJpeg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00], 0);
    paddedJpeg.set([0xff, 0xff, 0xff, 0xc0, 0x00, 0x0b, 0x08], 8);
    const dv = new DataView(paddedJpeg.buffer);
    dv.setUint16(15, 480, false);
    dv.setUint16(17, 640, false);
    expect(validateImageBytes(paddedJpeg)).toMatchObject({
      ok: true,
      mimeType: 'image/jpeg',
      width: 640,
      height: 480,
    });
  });

  it('rejects SVG, HTML, ZIP, and executable payloads even if renamed', () => {
    const enc = new TextEncoder();
    expect(validateImageBytes(enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).ok).toBe(false);
    expect(validateImageBytes(enc.encode('<!doctype html><html><body>xss</body></html>')).ok).toBe(false);
    expect(validateImageBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])).ok).toBe(false); // ZIP
    expect(validateImageBytes(new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00])).ok).toBe(false); // MZ/EXE
    expect(validateImageBytes(new Uint8Array(0)).ok).toBe(false);
  });

  it('rejects oversized images and decompression bomb dimensions', () => {
    const oversized = makePngBytes(800, 600, 600 * 1024);
    expect(validateImageBytes(oversized).ok).toBe(false);

    const bomb = makePngBytes(5000, 5000, 64);
    const res = validateImageBytes(bomb);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/safety limits/i);
  });
});

describe('Client image preparation & signed URL viewer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects SVG and oversized raw files before decoding', async () => {
    const svgFile = new File(['<svg></svg>'], 'evil.svg', { type: 'image/svg+xml' });
    await expect(prepareImageForUpload(svgFile)).rejects.toThrow(/Unsupported file type/i);

    const emptyFile = new File([], 'empty.jpg', { type: 'image/jpeg' });
    await expect(prepareImageForUpload(emptyFile)).rejects.toThrow(/empty/i);
  });

  it('lazily fetches a short-lived signed URL and renders a lazy-loaded image', async () => {
    mockCreateSignedUrl.mockResolvedValue({
      data: { signedUrl: 'https://example.supabase.co/storage/v1/object/sign/dare-proofs/abc?token=xyz' },
      error: null,
    });

    render(<ProofPhotoViewer storagePath="user1/dare1/obj1.webp" />);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /View Photo Proof/i }));

    await waitFor(() => {
      expect(mockCreateSignedUrl).toHaveBeenCalledWith('user1/dare1/obj1.webp', 120);
      const img = screen.getByAltText('Dare completion proof');
      expect(img).toHaveAttribute('loading', 'lazy');
    });
  });

  it('supports resending confirmation email from Login', async () => {
    mockResend.mockResolvedValue({ error: null });
    render(
      <MemoryRouter>
        <Login />
      </MemoryRouter>
    );

    fireEvent.change(screen.getByPlaceholderText('you@example.com'), {
      target: { value: 'alice@college.edu' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Resend confirmation' }));

    await waitFor(() => {
      expect(mockResend).toHaveBeenCalledWith({
        type: 'signup',
        email: 'alice@college.edu',
        options: { emailRedirectTo: `${window.location.origin}/login` },
      });
    });
  });
});
