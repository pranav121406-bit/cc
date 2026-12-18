import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';

const { Pool } = pg;
const DB_URL = process.env.TEST_DB_URL || 'postgres://postgres:testpass@127.0.0.1:54329/postgres';

function assertSafeTestDatabaseUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const forbiddenPatterns = ['supabase.co', 'supabase.in', 'pooler', 'amazonaws.com', 'neon.tech', 'rds.'];
  if (forbiddenPatterns.some((p) => host.includes(p))) {
    throw new Error(`Refusing to run destructive DB tests against cloud/production host: ${host}`);
  }
  const allowedHosts = new Set(['localhost', '127.0.0.1', '::1']);
  if (process.env.CI === 'true') {
    allowedHosts.add('postgres');
  }
  if (!allowedHosts.has(host)) {
    throw new Error(`Refusing to run DB tests against non-local host: ${host}`);
  }
}

assertSafeTestDatabaseUrl(DB_URL);

const pool = new Pool({ connectionString: DB_URL, max: 30 });

async function asRole(role, userId, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    if (userId) {
      await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    } else {
      await client.query(`SELECT set_config('request.jwt.claim.sub', '', true)`);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function expectFail(promise, pattern) {
  let failed = false;
  try {
    await promise;
  } catch (err) {
    failed = true;
    if (pattern) {
      assert.match(err.message, pattern);
    }
  }
  assert.equal(failed, true, `Expected query to fail matching ${pattern}`);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  // Refuse to run if the database already has a public.profiles table (prevents running on non-ephemeral/prod DBs)
  const { rows: [precheck] } = await pool.query(`SELECT to_regclass('public.profiles') IS NOT NULL AS has_profiles`);
  if (precheck.has_profiles) {
    throw new Error('Refusing to run: target database already contains public.profiles (ephemeral empty DB required).');
  }

  console.log('1. Bootstrapping Supabase-compatible auth schema and roles...');
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text UNIQUE NOT NULL,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now()
    );

    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
    LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
  `);

  console.log('2. Applying baseline migrations 001 & 002, seeding legacy data, and verifying upgrade to 003...');
  const root = process.cwd();
  for (const file of ['supabase/migrations/001_schema.sql', 'supabase/migrations/002_grants.sql']) {
    await pool.query(fs.readFileSync(path.join(root, file), 'utf8'));
  }

  // Seed legacy pre-003 data to verify non-destructive upgrade path
  const { rows: legacyUsers } = await pool.query(`
    INSERT INTO auth.users (email, raw_user_meta_data) VALUES
      ('legacy_admin@cc.test', '{"full_name":"Legacy Admin"}'),
      ('legacy_a@cc.test', '{"full_name":"Legacy A","institution":"Club 1"}'),
      ('legacy_b@cc.test', '{"full_name":"Legacy B","institution":"Club 2"}')
    RETURNING id, email;
  `);
  const legacyByEmail = Object.fromEntries(legacyUsers.map((u) => [u.email, u.id]));
  await pool.query(`UPDATE profiles SET role='super_admin', status='approved' WHERE id=$1`, [legacyByEmail['legacy_admin@cc.test']]);
  await pool.query(`UPDATE profiles SET status='approved' WHERE id IN ($1, $2)`, [legacyByEmail['legacy_a@cc.test'], legacyByEmail['legacy_b@cc.test']]);
  await pool.query(`INSERT INTO assignments (giver_id, receiver_id) VALUES ($1, $2), ($2, $1)`, [legacyByEmail['legacy_a@cc.test'], legacyByEmail['legacy_b@cc.test']]);
  await pool.query(`INSERT INTO announcements (title, body) VALUES ('Legacy Announcement', 'Welcome!')`);

  // Apply 003 and 004 migrations on top of populated database
  await pool.query(fs.readFileSync(path.join(root, 'supabase/migrations/003_security_and_hardening.sql'), 'utf8'));
  await pool.query(fs.readFileSync(path.join(root, 'supabase/migrations/004_photo_storage.sql'), 'utf8'));

  // Verify legacy data survived 003 upgrade intact
  const { rows: [legacyCounts] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM profiles) AS profiles_cnt,
      (SELECT count(*)::int FROM assignments) AS assign_cnt,
      (SELECT count(*)::int FROM announcements) AS ann_cnt
  `);
  assert.equal(legacyCounts.profiles_cnt, 3);
  assert.equal(legacyCounts.assign_cnt, 2);
  assert.equal(legacyCounts.ann_cnt, 1);

  // Clean legacy seed before isolated security/scale suite
  await pool.query(`TRUNCATE dares, assignments, notifications, announcements, profiles, auth.users RESTART IDENTITY CASCADE`);

  console.log('3. Creating test users (super_admin, dare_moderator, participants)...');
  const { rows: users } = await pool.query(`
    INSERT INTO auth.users (email, raw_user_meta_data) VALUES
      ('admin@cc.test', '{"full_name":"Super Admin","role":"super_admin","status":"approved"}'),
      ('mod@cc.test', '{"full_name":"Dare Mod"}'),
      ('p1@cc.test', '{"full_name":"Alice One","phone":"9999999991","institution":"Club A","role":"super_admin","status":"approved"}'),
      ('p2@cc.test', '{"full_name":"Bob Two","phone":"9999999992","institution":"Club B"}'),
      ('p3@cc.test', '{"full_name":"Carol Three","phone":"9999999993","institution":"Club C"}'),
      ('p4@cc.test', '{"full_name":"Dave Suspended","phone":"9999999994","institution":"Club D"}'),
      ('p5@cc.test', '{"full_name":"Eve Pending","phone":"9999999995","institution":"Club E"}')
    RETURNING id, email;
  `);
  const byEmail = Object.fromEntries(users.map((u) => [u.email, u.id]));

  const p1Prof = await pool.query(`SELECT role, status FROM profiles WHERE id = $1`, [byEmail['p1@cc.test']]);
  assert.equal(p1Prof.rows[0].role, 'participant');
  assert.equal(p1Prof.rows[0].status, 'pending');

  await pool.query(`UPDATE profiles SET role='super_admin', status='approved' WHERE id=$1`, [byEmail['admin@cc.test']]);
  await pool.query(`UPDATE profiles SET role='dare_moderator', status='approved' WHERE id=$1`, [byEmail['mod@cc.test']]);

  console.log('4. Testing RLS, privileges, and vertical/horizontal escalation blocks...');
  await expectFail(asRole('anon', null, (c) => c.query(`SELECT public.generate_assignments()`)), /permission denied/);
  await expectFail(asRole('anon', null, (c) => c.query(`SELECT public.set_status($1, 'approved')`, [byEmail['p1@cc.test']])), /permission denied/);
  await expectFail(asRole('anon', null, (c) => c.query(`SELECT * FROM public.profiles`)), /permission denied/);
  await expectFail(asRole('anon', null, (c) => c.query(`SELECT * FROM public.assignments`)), /permission denied/);

  await expectFail(asRole('authenticated', byEmail['p1@cc.test'], (c) => c.query(`SELECT * FROM public.assignments`)), /permission denied/);

  await expectFail(asRole('authenticated', byEmail['p1@cc.test'], (c) => c.query(`SELECT public.set_status($1, 'approved')`, [byEmail['p1@cc.test']])), /forbidden/);
  await expectFail(asRole('authenticated', byEmail['p1@cc.test'], (c) => c.query(`SELECT public.set_reveal(true)`)), /forbidden/);

  await asRole('authenticated', byEmail['admin@cc.test'], async (c) => {
    await c.query(`SELECT public.set_status($1, 'approved')`, [byEmail['p1@cc.test']]);
    await c.query(`SELECT public.set_status($1, 'approved')`, [byEmail['p2@cc.test']]);
    await c.query(`SELECT public.set_status($1, 'approved')`, [byEmail['p3@cc.test']]);
    await c.query(`SELECT public.set_status($1, 'approved')`, [byEmail['p4@cc.test']]);
  });

  const p1ReadOthers = await asRole('authenticated', byEmail['p1@cc.test'], (c) =>
    c.query(`SELECT id FROM public.profiles WHERE id <> $1`, [byEmail['p1@cc.test']])
  );
  assert.equal(p1ReadOthers.rows.length, 0);

  const modReadProfiles = await asRole('authenticated', byEmail['mod@cc.test'], (c) =>
    c.query(`SELECT id, email, phone FROM public.profiles WHERE id <> $1`, [byEmail['mod@cc.test']])
  );
  assert.equal(modReadProfiles.rows.length, 0);

  await expectFail(
    asRole('authenticated', byEmail['p1@cc.test'], (c) =>
      c.query(`UPDATE public.profiles SET role='super_admin' WHERE id=$1`, [byEmail['p1@cc.test']])
    ),
    /permission denied/
  );
  await expectFail(
    asRole('authenticated', byEmail['p1@cc.test'], (c) =>
      c.query(`UPDATE public.profiles SET status='rejected' WHERE id=$1`, [byEmail['p1@cc.test']])
    ),
    /permission denied/
  );

  await expectFail(
    asRole('authenticated', byEmail['p1@cc.test'], (c) =>
      c.query(`UPDATE public.notifications SET body='tampered' WHERE user_id=$1`, [byEmail['p1@cc.test']])
    ),
    /permission denied/
  );

  console.log('5. Testing concurrent generate_assignments() & cycle integrity...');
  const assignAttempts = await Promise.allSettled([
    asRole('authenticated', byEmail['admin@cc.test'], (c) => c.query(`SELECT public.generate_assignments() AS n`)),
    asRole('authenticated', byEmail['admin@cc.test'], (c) => c.query(`SELECT public.generate_assignments() AS n`)),
    asRole('authenticated', byEmail['admin@cc.test'], (c) => c.query(`SELECT public.generate_assignments() AS n`)),
  ]);
  const assignSuccess = assignAttempts.filter((r) => r.status === 'fulfilled');
  const assignRejected = assignAttempts.filter((r) => r.status === 'rejected');
  assert.equal(assignSuccess.length, 1, 'Exactly one concurrent generate_assignments must succeed');
  assert.equal(assignRejected.length, 2, 'Concurrent duplicate generate_assignments must fail');
  assert.equal(assignSuccess[0].value.rows[0].n, 4);

  const selfAssigns = await pool.query(`SELECT count(*)::int AS c FROM assignments WHERE giver_id = receiver_id`);
  assert.equal(selfAssigns.rows[0].c, 0);

  await asRole('authenticated', byEmail['admin@cc.test'], (c) =>
    c.query(`SELECT public.set_status($1, 'suspended')`, [byEmail['p4@cc.test']])
  );
  const p4Buddy = await asRole('authenticated', byEmail['p4@cc.test'], (c) => c.query(`SELECT * FROM public.my_buddy()`));
  assert.equal(p4Buddy.rows.length, 0);
  await expectFail(asRole('authenticated', byEmail['p4@cc.test'], (c) => c.query(`SELECT public.send_dare('Test', 'Description here', 'General', 'Easy')`)), /Not approved/);
  const p4Upd = await asRole('authenticated', byEmail['p4@cc.test'], (c) =>
    c.query(`UPDATE public.profiles SET full_name='Hacker' WHERE id=$1 RETURNING id`, [byEmail['p4@cc.test']])
  );
  assert.equal(p4Upd.rows.length, 0);

  await expectFail(asRole('authenticated', byEmail['p5@cc.test'], (c) => c.query(`SELECT public.my_giver()`)), /Not approved/);

  console.log('6. Testing concurrent send_dare() rate limit enforcement...');
  const { rows: activePairs } = await pool.query(`
    SELECT a.giver_id FROM assignments a
    JOIN profiles rp ON rp.id = a.receiver_id
    WHERE a.giver_id = ANY($1::uuid[]) AND rp.status = 'approved'
    LIMIT 1
  `, [[byEmail['p1@cc.test'], byEmail['p2@cc.test'], byEmail['p3@cc.test']]]);
  const testGiver = activePairs[0].giver_id;

  const dareBurst = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) =>
      asRole('authenticated', testGiver, (c) =>
        c.query(`SELECT public.send_dare($1, $2, 'Funny', 'Easy')`, [`Dare #${i}`, `Friendly dare description ${i}`])
      )
    )
  );
  const dareOk = dareBurst.filter((r) => r.status === 'fulfilled');
  const dareFail = dareBurst.filter((r) => r.status === 'rejected');
  assert.equal(dareOk.length, 3, 'Strictly 3 concurrent dares allowed (max_dares_per_day = 3)');
  assert.equal(dareFail.length, 7, 'Remaining 7 concurrent dares must be rejected');

  console.log('7. Testing dare moderation, invalid transitions, deadlines, and reveal...');
  const dareId = dareOk[0].value.rows[0].send_dare;

  await expectFail(
    asRole('authenticated', byEmail['mod@cc.test'], (c) =>
      c.query(`SELECT public.moderate_dare($1, 'completed', 'skip')`, [dareId])
    ),
    /Invalid dare or status transition/
  );

  await asRole('authenticated', byEmail['mod@cc.test'], (c) =>
    c.query(`SELECT public.moderate_dare($1, 'delivered', 'looks good')`, [dareId])
  );

  const modQueue = await asRole('authenticated', byEmail['mod@cc.test'], (c) =>
    c.query(`SELECT * FROM public.moderation_dares('delivered', 10, 0)`)
  );
  assert.equal(modQueue.rows.length, 1);
  assert.equal('email' in modQueue.rows[0], false);

  const { rows: [dareRow] } = await pool.query(`SELECT receiver_id FROM dares WHERE id=$1`, [dareId]);
  await asRole('authenticated', dareRow.receiver_id, (c) =>
    c.query(`SELECT public.respond_dare($1, 'accept', '')`, [dareId])
  );
  await pool.query(`UPDATE dares SET deadline = now() - interval '1 hour' WHERE id=$1`, [dareId]);
  const expRes = await asRole('authenticated', dareRow.receiver_id, (c) =>
    c.query(`SELECT public.respond_dare($1, 'submit', 'Completed late!') AS res`, [dareId])
  );
  assert.equal(expRes.rows[0].res, 'expired');
  const { rows: [expiredRow] } = await pool.query(`SELECT status FROM dares WHERE id=$1`, [dareId]);
  assert.equal(expiredRow.status, 'expired', 'Expired dare status must persist in database');

  await expectFail(asRole('authenticated', byEmail['p1@cc.test'], (c) => c.query(`SELECT public.my_giver()`)), /Reveal not open/);
  await asRole('authenticated', byEmail['admin@cc.test'], (c) => c.query(`SELECT public.set_reveal(true)`));
  const giverName = await asRole('authenticated', byEmail['p1@cc.test'], (c) => c.query(`SELECT public.my_giver() AS g`));
  assert.ok(giverName.rows[0].g.length > 0);

  console.log('7b. Testing photo proof authorization, quotas, isolation, and cleanup...');
  const photoDareId = dareOk[1].value.rows[0].send_dare;
  await asRole('authenticated', byEmail['mod@cc.test'], (c) =>
    c.query(`SELECT public.moderate_dare($1, 'delivered', 'ok')`, [photoDareId])
  );
  const { rows: [photoDareRow] } = await pool.query(`SELECT receiver_id FROM dares WHERE id=$1`, [photoDareId]);
  const photoReceiver = photoDareRow.receiver_id;
  await asRole('authenticated', photoReceiver, (c) =>
    c.query(`SELECT public.respond_dare($1, 'accept', '')`, [photoDareId])
  );

  const validObjUuid = '11111111-1111-4111-8111-111111111111';
  const validPath = `${photoReceiver}/${photoDareId}/${validObjUuid}.webp`;

  // Suspended user cannot register photo proof
  await expectFail(
    asRole('authenticated', byEmail['p4@cc.test'], (c) =>
      c.query(`SELECT public.register_dare_proof($1, $2, 'image/webp', 120000, 800, 600, 'abc')`, [
        photoDareId,
        `${byEmail['p4@cc.test']}/${photoDareId}/${validObjUuid}.webp`,
      ])
    ),
    /Not approved/
  );

  // Giver cannot upload proof for receiver's dare (cross-user isolation)
  await expectFail(
    asRole('authenticated', testGiver, (c) =>
      c.query(`SELECT public.register_dare_proof($1, $2, 'image/webp', 120000, 800, 600, 'abc')`, [
        photoDareId,
        `${testGiver}/${photoDareId}/${validObjUuid}.webp`,
      ])
    ),
    /Dare not found/
  );

  // Invalid MIME type, oversized image, and path traversal are rejected
  await expectFail(
    asRole('authenticated', photoReceiver, (c) =>
      c.query(`SELECT public.register_dare_proof($1, $2, 'image/svg+xml', 1000, 100, 100, 'abc')`, [
        photoDareId,
        validPath,
      ])
    ),
    /Unsupported image type/
  );
  await expectFail(
    asRole('authenticated', photoReceiver, (c) =>
      c.query(`SELECT public.register_dare_proof($1, $2, 'image/jpeg', 900000, 800, 600, 'abc')`, [
        photoDareId,
        validPath,
      ])
    ),
    /exceeds maximum allowed size/
  );
  await expectFail(
    asRole('authenticated', photoReceiver, (c) =>
      c.query(`SELECT public.register_dare_proof($1, $2, 'image/webp', 120000, 800, 600, 'abc')`, [
        photoDareId,
        `../other/${photoDareId}/${validObjUuid}.webp`,
      ])
    ),
    /Invalid storage path/
  );

  // Approved receiver can register valid photo proof and submit without text
  await asRole('authenticated', photoReceiver, (c) =>
    c.query(`SELECT public.register_dare_proof($1, $2, 'image/webp', 180000, 1024, 768, 'deadbeef')`, [
      photoDareId,
      validPath,
    ])
  );
  const submitPhotoRes = await asRole('authenticated', photoReceiver, (c) =>
    c.query(`SELECT public.respond_dare($1, 'submit', '') AS res`, [photoDareId])
  );
  assert.equal(submitPhotoRes.rows[0].res, 'submitted');

  const modWithPhoto = await asRole('authenticated', byEmail['mod@cc.test'], (c) =>
    c.query(`SELECT proof_path, proof_mime, proof_size_bytes FROM public.moderation_dares('submitted', 10, 0) WHERE id=$1`, [photoDareId])
  );
  assert.equal(modWithPhoto.rows[0].proof_path, validPath);
  assert.equal(modWithPhoto.rows[0].proof_mime, 'image/webp');
  assert.equal(modWithPhoto.rows[0].proof_size_bytes, 180000);

  // Cross-user direct select on dare_proofs is blocked
  const otherProofRows = await asRole('authenticated', testGiver, (c) =>
    c.query(`SELECT id FROM public.dare_proofs WHERE dare_id=$1`, [photoDareId])
  );
  assert.equal(otherProofRows.rows.length, 0);

  // Moderator requests changes, receiver uploads replacement photo (old one marked replaced)
  await asRole('authenticated', byEmail['mod@cc.test'], (c) =>
    c.query(`SELECT public.moderate_dare($1, 'changes_requested', 'retake')`, [photoDareId])
  );
  const replacementPath = `${photoReceiver}/${photoDareId}/22222222-2222-4222-8222-222222222222.webp`;
  await asRole('authenticated', photoReceiver, (c) =>
    c.query(`SELECT public.register_dare_proof($1, $2, 'image/webp', 150000, 800, 600, 'cafebabe')`, [
      photoDareId,
      replacementPath,
    ])
  );

  // Storage summary & cleanup RPCs restricted to admin
  await expectFail(
    asRole('authenticated', photoReceiver, (c) => c.query(`SELECT * FROM public.storage_usage_summary()`)),
    /forbidden/
  );
  const summary = await asRole('authenticated', byEmail['admin@cc.test'], (c) =>
    c.query(`SELECT * FROM public.storage_usage_summary()`)
  );
  assert.equal(Number(summary.rows[0].active_photos), 1);
  assert.equal(Number(summary.rows[0].replaced_photos), 1);

  const cleanupList = await asRole('authenticated', byEmail['admin@cc.test'], (c) =>
    c.query(`SELECT id FROM public.list_cleanup_proofs(0)`)
  );
  assert.equal(cleanupList.rows.length, 1);
  const deletedCnt = await asRole('authenticated', byEmail['admin@cc.test'], (c) =>
    c.query(`SELECT public.mark_proofs_deleted($1::uuid[]) AS cnt`, [[cleanupList.rows[0].id]])
  );
  assert.equal(deletedCnt.rows[0].cnt, 1);

  // Per-participant quota enforcement (set max_photos_per_participant = 1 temporarily, verify 2nd dare rejects)
  await pool.query(`UPDATE public.settings SET max_photos_per_participant = 1 WHERE id = 1`);
  const quotaDareId = dareOk[2].value.rows[0].send_dare;
  await asRole('authenticated', byEmail['mod@cc.test'], (c) =>
    c.query(`SELECT public.moderate_dare($1, 'delivered', 'ok')`, [quotaDareId])
  );
  await asRole('authenticated', photoReceiver, (c) =>
    c.query(`SELECT public.respond_dare($1, 'accept', '')`, [quotaDareId])
  );
  await expectFail(
    asRole('authenticated', photoReceiver, (c) =>
      c.query(`SELECT public.register_dare_proof($1, $2, 'image/webp', 120000, 800, 600, 'quota')`, [
        quotaDareId,
        `${photoReceiver}/${quotaDareId}/33333333-3333-4333-8333-333333333333.webp`,
      ])
    ),
    /Photo upload quota reached/
  );
  await pool.query(`UPDATE public.settings SET max_photos_per_participant = 5 WHERE id = 1`);

  // Expired dare rejects register_dare_proof
  await pool.query(`UPDATE public.dares SET deadline = now() - interval '1 hour' WHERE id = $1`, [quotaDareId]);
  await expectFail(
    asRole('authenticated', photoReceiver, (c) =>
      c.query(`SELECT public.register_dare_proof($1, $2, 'image/webp', 120000, 800, 600, 'exp')`, [
        quotaDareId,
        `${photoReceiver}/${quotaDareId}/44444444-4444-4444-8444-444444444444.webp`,
      ])
    ),
    /deadline has elapsed/
  );

  console.log('8. Running 700-participant scale & concurrency benchmark...');
  await pool.query(`TRUNCATE dares, assignments, notifications RESTART IDENTITY CASCADE`);
  const bulkStart = performance.now();
  const { rows: bulkUsers } = await pool.query(`
    INSERT INTO auth.users (email, raw_user_meta_data)
    SELECT
      'scale_' || g || '@cc.test',
      jsonb_build_object('full_name', 'Participant ' || g, 'institution', 'Club ' || (g % 20), 'phone', '980000' || lpad(g::text, 4, '0'))
    FROM generate_series(1, 700) AS g
    RETURNING id;
  `);
  await pool.query(`UPDATE profiles SET status='approved' WHERE email LIKE 'scale_%'`);
  const bulkMs = performance.now() - bulkStart;

  const genStart = performance.now();
  const genRes = await asRole('authenticated', byEmail['admin@cc.test'], (c) =>
    c.query(`SELECT public.generate_assignments() AS n`)
  );
  const genMs = performance.now() - genStart;
  assert.equal(genRes.rows[0].n, 703);

  const pageTimes = [];
  for (let p = 0; p < 10; p++) {
    const t0 = performance.now();
    await asRole('authenticated', byEmail['admin@cc.test'], (c) =>
      c.query(
        `SELECT id, pid, full_name, email, institution, status FROM profiles WHERE role='participant' ORDER BY created_at DESC LIMIT 25 OFFSET $1`,
        [p * 25]
      )
    );
    pageTimes.push(performance.now() - t0);
  }
  pageTimes.sort((a, b) => a - b);

  const sampleIds = bulkUsers.slice(0, 100).map((u) => u.id);
  const readTimes = [];
  let readFailures = 0;
  await Promise.all(
    sampleIds.map(async (uid) => {
      const t0 = performance.now();
      try {
        await asRole('authenticated', uid, async (c) => {
          const b = await c.query(`SELECT * FROM public.my_buddy()`);
          const g = await c.query(`SELECT public.my_giver()`);
          assert.equal(b.rows.length, 1);
          assert.ok(g.rows[0].my_giver.length > 0);
        });
      } catch {
        readFailures++;
      } finally {
        readTimes.push(performance.now() - t0);
      }
    })
  );
  readTimes.sort((a, b) => a - b);

  const dareIds = bulkUsers.slice(0, 50).map((u) => u.id);
  const dareTimes = [];
  let dareFailures = 0;
  await Promise.all(
    dareIds.map(async (uid, idx) => {
      const t0 = performance.now();
      try {
        await asRole('authenticated', uid, (c) =>
          c.query(`SELECT public.send_dare($1, $2, 'Christmas', 'Easy')`, [`Scale Dare ${idx}`, `Scale test description ${idx}`])
        );
      } catch {
        dareFailures++;
      } finally {
        dareTimes.push(performance.now() - t0);
      }
    })
  );
  dareTimes.sort((a, b) => a - b);

  assert.equal(readFailures, 0, `Expected 0 read failures in 100-user buddy+reveal burst, got ${readFailures}`);
  assert.equal(dareFailures, 0, `Expected 0 dare failures in 50-user send_dare burst, got ${dareFailures}`);

  const { rows: [dareCount] } = await pool.query(`SELECT count(*)::int AS c FROM dares`);
  assert.equal(dareCount.c, 50, 'Expected all 50 concurrent scale dares to persist');

  console.log('\n=== BENCHMARK RESULTS (700+ Participants, Local Postgres 16) ===');
  console.log(`700-user signup+approval setup: ${bulkMs.toFixed(1)} ms`);
  console.log(`generate_assignments(703):       ${genMs.toFixed(1)} ms`);
  console.log(`Admin pagination (25/page):     p50=${percentile(pageTimes, 50).toFixed(2)} ms, max=${percentile(pageTimes, 100).toFixed(2)} ms`);
  console.log(`100 concurrent buddy+reveal:    p50=${percentile(readTimes, 50).toFixed(2)} ms, p95=${percentile(readTimes, 95).toFixed(2)} ms, max=${percentile(readTimes, 100).toFixed(2)} ms, failures=${readFailures}`);
  console.log(`50 concurrent send_dare():      p50=${percentile(dareTimes, 50).toFixed(2)} ms, p95=${percentile(dareTimes, 95).toFixed(2)} ms, max=${percentile(dareTimes, 100).toFixed(2)} ms, failures=${dareFailures}`);
  console.log('\nALL DATABASE SECURITY, UPGRADE, RLS, CONCURRENCY & SCALE CHECKS PASSED!');
}

main()
  .catch((err) => {
    console.error('FAILED:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
