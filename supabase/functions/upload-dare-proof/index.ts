import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { DEFAULT_MAX_PHOTO_BYTES, validateImageBytes } from './validate.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function corsHeaders(origin) {
  const allowedOrigin = origin || '*';
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
}

function jsonResponse(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(origin),
      'Content-Type': 'application/json',
    },
  });
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders(origin) });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const authHeader = req.headers.get('authorization');

  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ error: 'Server storage configuration incomplete' }, 500, origin);
  }
  if (!authHeader) {
    return jsonResponse({ error: 'Missing authorization header' }, 401, origin);
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } },
  });
  const adminClient = createClient(supabaseUrl, serviceRoleKey);

  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) {
    return jsonResponse({ error: 'Unauthorized' }, 401, origin);
  }
  const userId = userData.user.id;

  let formData;
  try {
    formData = await req.formData();
  } catch {
    return jsonResponse({ error: 'Invalid multipart form data' }, 400, origin);
  }

  const dareId = String(formData.get('dareId') || '').trim();
  const file = formData.get('file');

  if (!UUID_RE.test(dareId)) {
    return jsonResponse({ error: 'Invalid dareId' }, 400, origin);
  }
  if (!(file instanceof File)) {
    return jsonResponse({ error: 'Missing image file' }, 400, origin);
  }

  // Load configured max_photo_bytes from settings
  const { data: settingsRow } = await adminClient
    .from('settings')
    .select('max_photo_bytes')
    .eq('id', 1)
    .single();
  const maxBytes = settingsRow?.max_photo_bytes || DEFAULT_MAX_PHOTO_BYTES;

  // Reject huge payloads before reading entire body into memory when size is already known
  if (file.size > maxBytes) {
    return jsonResponse(
      { error: `Image exceeds maximum size of ${Math.floor(maxBytes / 1024)} KB.` },
      413,
      origin
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const validation = validateImageBytes(bytes, maxBytes);
  if (!validation.ok) {
    return jsonResponse({ error: validation.error }, 400, origin);
  }

  const objectName = `${crypto.randomUUID()}.${validation.ext}`;
  const storagePath = `${userId}/${dareId}/${objectName}`;

  // Upload to private bucket using service_role after magic-byte & dimension validation
  const { error: uploadErr } = await adminClient.storage
    .from('dare-proofs')
    .upload(storagePath, bytes, {
      contentType: validation.mimeType,
      upsert: false,
    });

  if (uploadErr) {
    return jsonResponse({ error: uploadErr.message || 'Storage upload failed' }, 500, origin);
  }

  const hash = await sha256Hex(bytes);

  // Register proof metadata as the authenticated user (enforces ownership, status, deadline, quota)
  const { data: proofId, error: rpcErr } = await userClient.rpc('register_dare_proof', {
    p_dare_id: dareId,
    p_storage_path: storagePath,
    p_mime_type: validation.mimeType,
    p_size_bytes: validation.sizeBytes,
    p_width: validation.width,
    p_height: validation.height,
    p_sha256: hash,
  });

  if (rpcErr) {
    // Roll back uploaded object to prevent orphaned storage files on failed DB registration
    await adminClient.storage.from('dare-proofs').remove([storagePath]).catch(() => {});
    return jsonResponse({ error: rpcErr.message || 'Failed to register photo proof' }, 403, origin);
  }

  return jsonResponse(
    {
      proofId,
      storagePath,
      mimeType: validation.mimeType,
      sizeBytes: validation.sizeBytes,
      width: validation.width,
      height: validation.height,
    },
    200,
    origin
  );
});
