import { useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { rpc, supabase } from '../lib/supabase';
import { useAuth } from '../lib/auth.jsx';
import { fromISTInputValue, toISTInputValue } from '../lib/date';
import { useQuery } from '../hooks/useQuery';
import { ConfirmModal, Err } from '../components/UI.jsx';
import { ProofPhotoViewer } from '../components/ProofPhoto.jsx';

async function fetchCount(query) {
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

function Overview() {
  const [cleanupMsg, setCleanupMsg] = useState('');
  const [cleanupErr, setCleanupErr] = useState('');
  const [cleaning, setCleaning] = useState(false);

  const { data: counts, error, loading, refetch } = useQuery(async () => {
    const [total, pending, dares, pendingDares, done, storageRows] = await Promise.all([
      fetchCount(
        supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('role', 'participant')
      ),
      fetchCount(
        supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('role', 'participant').eq('status', 'pending')
      ),
      fetchCount(supabase.from('dares').select('id', { count: 'exact', head: true })),
      fetchCount(
        supabase.from('dares').select('id', { count: 'exact', head: true }).eq('status', 'pending_approval')
      ),
      fetchCount(
        supabase.from('dares').select('id', { count: 'exact', head: true }).eq('status', 'completed')
      ),
      rpc('storage_usage_summary').catch(() => null),
    ]);
    return { total, pending, dares, pendingDares, done, storage: storageRows?.[0] || null };
  }, []);

  const handleCleanupReplaced = async () => {
    if (cleaning) return;
    setCleanupErr('');
    setCleanupMsg('');
    setCleaning(true);
    try {
      const stale = await rpc('list_cleanup_proofs', { p_older_than_hours: 24 });
      if (!stale?.length) {
        setCleanupMsg('No replaced photos older than 24 hours to clean up.');
        return;
      }
      const paths = stale.map((r) => r.storage_path);
      const { error: rmErr } = await supabase.storage.from('dare-proofs').remove(paths);
      if (rmErr) throw rmErr;
      const marked = await rpc('mark_proofs_deleted', { p_ids: stale.map((r) => r.id) });
      setCleanupMsg(`Cleaned up ${marked} replaced photo(s) from storage.`);
      refetch();
    } catch (err) {
      setCleanupErr(err.message || 'Cleanup failed.');
    } finally {
      setCleaning(false);
    }
  };

  const usedMb = counts?.storage ? (counts.storage.total_bytes / (1024 * 1024)).toFixed(2) : null;

  return (
    <div className="space-y-3">
      <h1 className="font-display text-3xl text-gold">Admin Overview</h1>
      <Err e={error || cleanupErr} />
      {cleanupMsg && <p className="text-sm text-gold">{cleanupMsg}</p>}
      {loading && !counts && <p className="text-sm opacity-75">Loading metrics…</p>}
      {counts && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {[
              ['Participants', counts.total],
              ['Pending registrations', counts.pending],
              ['Total dares', counts.dares],
              ['Pending dare approvals', counts.pendingDares],
              ['Completed dares', counts.done],
              ...(counts.storage
                ? [
                    ['Active proof photos', counts.storage.active_photos],
                    ['Storage used (1 GB cap)', `${usedMb} MB`],
                    ['Replaced (pending cleanup)', counts.storage.replaced_photos],
                  ]
                : []),
            ].map(([label, val]) => (
              <div key={label} className="card">
                <div className="text-xs opacity-80">{label}</div>
                <div className="text-3xl text-gold">{val}</div>
              </div>
            ))}
          </div>
          {counts.storage && Number(counts.storage.replaced_photos) > 0 && (
            <div>
              <button
                type="button"
                className="btn2 text-sm"
                disabled={cleaning}
                onClick={handleCleanupReplaced}
              >
                {cleaning ? 'Cleaning up…' : 'Clean up replaced photos (>24h)'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

const PAGE_SIZE = 25;

function escapeCsvCell(value) {
  const str = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

function Participants() {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [exporting, setExporting] = useState(false);

  const { data, error, loading, refetch } = useQuery(async () => {
    let req = supabase
      .from('profiles')
      .select('id,pid,full_name,email,institution,status,created_at', { count: 'exact' })
      .eq('role', 'participant')
      .order('created_at', { ascending: false })
      .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);

    const trimmed = query.trim();
    if (trimmed) {
      req = req.ilike('full_name', `%${trimmed}%`);
    }
    const { data: rows, count, error: reqErr } = await req;
    if (reqErr) throw reqErr;
    return { rows: rows || [], total: count ?? 0 };
  }, [query, page]);

  const rows = data?.rows || [];
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const updateStatus = async (id, status) => {
    if (busyId) return;
    setActionError('');
    setBusyId(id);
    try {
      await rpc('set_status', { p_id: id, p_status: status });
      refetch();
    } catch (err) {
      setActionError(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const exportCsv = async () => {
    if (exporting) return;
    setActionError('');
    setExporting(true);
    try {
      let req = supabase
        .from('profiles')
        .select('pid,full_name,email,institution,status')
        .eq('role', 'participant')
        .order('created_at', { ascending: false });

      const trimmed = query.trim();
      if (trimmed) {
        req = req.ilike('full_name', `%${trimmed}%`);
      }

      const { data: exportRows, error: expErr } = await req;
      if (expErr) throw expErr;

      const csvRows = [
        ['ID', 'Name', 'Email', 'Institution', 'Status'],
        ...(exportRows || []).map((p) => [
          p.pid,
          p.full_name,
          p.email,
          p.institution,
          p.status,
        ]),
      ];

      const blob = new Blob([csvRows.map((r) => r.map(escapeCsvCell).join(',')).join('\n')], {
        type: 'text/csv;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'participants.csv';
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <input
          aria-label="Search participants by name"
          className="inp"
          placeholder="Search name…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
        />
        <button
          type="button"
          className="btn2 whitespace-nowrap"
          disabled={exporting}
          onClick={exportCsv}
        >
          {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
      </div>

      <Err e={error || actionError} />
      {loading && !data && <p className="text-sm opacity-75">Loading participants…</p>}

      {rows.map((p) => (
        <div key={p.id} className="card flex flex-wrap justify-between items-center gap-2 text-sm">
          <span>
            <b>{p.full_name}</b> · {p.institution || '—'} · <i>{p.status}</i>
          </span>
          <span className="flex gap-2">
            {p.status !== 'approved' && (
              <button
                type="button"
                className="btn"
                disabled={busyId === p.id}
                onClick={() => updateStatus(p.id, 'approved')}
              >
                Approve
              </button>
            )}
            {p.status === 'pending' && (
              <button
                type="button"
                className="btn2"
                disabled={busyId === p.id}
                onClick={() => updateStatus(p.id, 'rejected')}
              >
                Reject
              </button>
            )}
            {p.status === 'approved' && (
              <button
                type="button"
                className="btn2"
                disabled={busyId === p.id}
                onClick={() => updateStatus(p.id, 'suspended')}
              >
                Suspend
              </button>
            )}
          </span>
        </div>
      ))}

      <div className="flex items-center justify-between text-sm">
        <div className="flex gap-2">
          <button
            type="button"
            className="btn2"
            disabled={page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            Prev
          </button>
          <button
            type="button"
            className="btn2"
            disabled={page + 1 >= totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </button>
        </div>
        <span className="opacity-75">
          Page {page + 1} of {totalPages} ({total} total)
        </span>
      </div>
    </div>
  );
}

function Assign() {
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleGenerate = async () => {
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const count = await rpc('generate_assignments');
      setMessage(`${count} participants assigned successfully.`);
      setConfirmOpen(false);
    } catch (err) {
      setError(err.message);
      setConfirmOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card space-y-3">
      <h2 className="text-gold font-bold text-xl">Secret Buddy Assignment</h2>
      <p className="text-sm">
        Creates a random single cycle among approved participants (nobody gets themselves). Can only run once.
      </p>
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => setConfirmOpen(true)}
      >
        Generate Assignments
      </button>
      <Err e={error} />
      {message && <p className="text-gold text-sm">{message}</p>}

      <ConfirmModal
        open={confirmOpen}
        title="Generate Secret Buddy Assignments?"
        message="This will randomly pair all currently approved participants. This action can only be run once."
        confirmLabel="Generate"
        busy={busy}
        onConfirm={handleGenerate}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}

const DARE_QUEUE_TABS = ['pending_approval', 'delivered', 'submitted', 'completed', 'rejected'];
const DARE_PAGE_SIZE = 25;

function Dares() {
  const [tab, setTab] = useState('pending_approval');
  const [page, setPage] = useState(0);
  const [actionError, setActionError] = useState('');
  const [modalTarget, setModalTarget] = useState(null);
  const [busy, setBusy] = useState(false);

  const { data: dares, error, loading, refetch } = useQuery(
    () =>
      rpc('moderation_dares', {
        p_status: tab,
        p_limit: DARE_PAGE_SIZE,
        p_offset: page * DARE_PAGE_SIZE,
      }),
    [tab, page]
  );

  const handleModerate = async (note) => {
    if (!modalTarget || busy) return;
    setActionError('');
    setBusy(true);
    try {
      await rpc('moderate_dare', {
        p_id: modalTarget.id,
        p_status: modalTarget.status,
        p_note: note,
      });
      setModalTarget(null);
      refetch();
    } catch (err) {
      setActionError(err.message);
      setModalTarget(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex gap-2 flex-wrap" role="tablist" aria-label="Moderation queue">
        {DARE_QUEUE_TABS.map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            onClick={() => {
              setTab(k);
              setPage(0);
            }}
            className={tab === k ? 'btn' : 'btn2'}
          >
            {k.replace('_', ' ')}
          </button>
        ))}
      </div>

      <Err e={error || actionError} />
      {loading && !dares && <p className="text-sm opacity-75">Loading dares…</p>}
      {!loading && dares?.length === 0 && (
        <p className="card text-sm opacity-75">No dares in {tab.replace('_', ' ')}.</p>
      )}

      {dares?.map((x) => (
        <div key={x.id} className="card text-sm space-y-2">
          <div>
            <b className="text-gold">{x.title}</b> ({x.category} · {x.difficulty})
          </div>
          <p>{x.description}</p>
          <p className="opacity-70">
            {x.giver_name} → {x.receiver_name}
          </p>
          {x.response && <p className="bg-white/5 rounded p-2">Proof: {x.response}</p>}
          {x.proof_path && <ProofPhotoViewer storagePath={x.proof_path} label="View Photo Proof" />}

          <div className="flex gap-2 flex-wrap">
            {x.status === 'pending_approval' && (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    setModalTarget({ id: x.id, status: 'delivered', label: 'Approve & Deliver Dare' })
                  }
                >
                  Approve &amp; Deliver
                </button>
                <button
                  type="button"
                  className="btn2"
                  onClick={() =>
                    setModalTarget({ id: x.id, status: 'rejected', label: 'Reject Dare' })
                  }
                >
                  Reject
                </button>
              </>
            )}
            {x.status === 'submitted' && (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    setModalTarget({ id: x.id, status: 'completed', label: 'Approve Completion' })
                  }
                >
                  Approve completion
                </button>
                <button
                  type="button"
                  className="btn2"
                  onClick={() =>
                    setModalTarget({
                      id: x.id,
                      status: 'changes_requested',
                      label: 'Request Changes',
                    })
                  }
                >
                  Request changes
                </button>
              </>
            )}
          </div>
        </div>
      ))}

      <div className="flex items-center justify-between text-sm">
        <div className="flex gap-2">
          <button
            type="button"
            className="btn2"
            disabled={page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            Prev
          </button>
          <button
            type="button"
            className="btn2"
            disabled={!dares || dares.length < DARE_PAGE_SIZE}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </button>
        </div>
        <span className="opacity-75">Page {page + 1}</span>
      </div>

      <ConfirmModal
        open={Boolean(modalTarget)}
        title={modalTarget?.label || 'Moderate Dare'}
        withNote
        noteLabel="Moderation note (optional)"
        confirmLabel="Submit"
        busy={busy}
        onConfirm={handleModerate}
        onCancel={() => setModalTarget(null)}
      />
    </div>
  );
}

function Announce() {
  const [form, setForm] = useState({ title: '', body: '' });
  const [actionError, setActionError] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [deletingId, setDeletingId] = useState(null);

  const { data: list, error, loading, refetch } = useQuery(async () => {
    const { data, error: reqErr } = await supabase
      .from('announcements')
      .select('id,title,body,created_at')
      .order('created_at', { ascending: false });
    if (reqErr) throw reqErr;
    return data || [];
  }, []);

  const handlePublish = async (ev) => {
    ev.preventDefault();
    if (publishing) return;
    setActionError('');
    const title = form.title.trim();
    const body = form.body.trim();
    if (!title || !body) {
      setActionError('Title and message are required.');
      return;
    }

    setPublishing(true);
    const { error: insErr } = await supabase.from('announcements').insert({ title, body });
    setPublishing(false);
    if (insErr) {
      setActionError(insErr.message);
      return;
    }
    setForm({ title: '', body: '' });
    refetch();
  };

  const handleDelete = async (id) => {
    if (deletingId) return;
    setActionError('');
    setDeletingId(id);
    const { error: delErr } = await supabase.from('announcements').delete().eq('id', id);
    setDeletingId(null);
    if (delErr) {
      setActionError(delErr.message);
      return;
    }
    refetch();
  };

  return (
    <div className="space-y-3">
      <form className="card space-y-2" onSubmit={handlePublish}>
        <h2 className="text-gold font-bold">Publish Announcement</h2>
        <input
          className="inp"
          placeholder="Title"
          required
          maxLength={120}
          value={form.title}
          onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
        />
        <textarea
          className="inp"
          placeholder="Message"
          required
          maxLength={1000}
          value={form.body}
          onChange={(e) => setForm((prev) => ({ ...prev, body: e.target.value }))}
        />
        <Err e={error || actionError} />
        <button type="submit" className="btn" disabled={publishing}>
          {publishing ? 'Publishing…' : 'Publish'}
        </button>
      </form>

      {loading && !list && <p className="text-sm opacity-75">Loading announcements…</p>}
      {list?.map((a) => (
        <div key={a.id} className="card flex justify-between items-center gap-2 text-sm">
          <span>
            <b>{a.title}</b> — {a.body}
          </span>
          <button
            type="button"
            className="text-red hover:underline disabled:opacity-50"
            disabled={deletingId === a.id}
            onClick={() => handleDelete(a.id)}
          >
            {deletingId === a.id ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      ))}
    </div>
  );
}

function SettingsForm({ settings, error, refetch }) {
  const [values, setValues] = useState(settings);
  const [istDateInput, setIstDateInput] = useState(() => toISTInputValue(settings.event_date));
  const [message, setMessage] = useState('');
  const [actionError, setActionError] = useState('');
  const [saving, setSaving] = useState(false);
  const [revealModal, setRevealModal] = useState(false);
  const [togglingReveal, setTogglingReveal] = useState(false);

  const handleSave = async (ev) => {
    ev.preventDefault();
    if (saving) return;
    setActionError('');
    setMessage('');

    const eventIso = fromISTInputValue(istDateInput);
    if (!eventIso) {
      setActionError('Please enter a valid event date and time.');
      return;
    }

    const nums = ['max_dares_total', 'max_dares_per_day', 'max_pending', 'dare_days'];
    for (const k of nums) {
      if (!Number.isInteger(values[k]) || values[k] < 1) {
        setActionError(`${k.replace(/_/g, ' ')} must be a positive whole number.`);
        return;
      }
    }

    setSaving(true);
    const { error: updErr } = await supabase
      .from('settings')
      .update({
        event_title: values.event_title?.trim() || 'Criesma Cristal',
        event_date: eventIso,
        max_dares_total: values.max_dares_total,
        max_dares_per_day: values.max_dares_per_day,
        max_pending: values.max_pending,
        dare_days: values.dare_days,
      })
      .eq('id', 1);
    setSaving(false);

    if (updErr) {
      setActionError(updErr.message);
      return;
    }
    setMessage('Saved ✔');
    refetch();
  };

  const handleToggleReveal = async () => {
    if (togglingReveal) return;
    setActionError('');
    setTogglingReveal(true);
    try {
      await rpc('set_reveal', { p_on: !values.reveal_enabled });
      setRevealModal(false);
      refetch();
    } catch (err) {
      setActionError(err.message);
      setRevealModal(false);
    } finally {
      setTogglingReveal(false);
    }
  };

  return (
    <div className="card space-y-4 max-w-md">
      <form onSubmit={handleSave} className="space-y-3">
        <h2 className="text-gold font-bold text-xl">Event Settings</h2>
        <Err e={error || actionError} />

        <label className="block text-sm space-y-1">
          <span>Event title</span>
          <input
            className="inp"
            type="text"
            required
            value={values.event_title ?? ''}
            onChange={(e) => setValues((v) => ({ ...v, event_title: e.target.value }))}
          />
        </label>

        <label className="block text-sm space-y-1">
          <span>Event date &amp; time (IST)</span>
          <input
            className="inp"
            type="datetime-local"
            required
            value={istDateInput}
            onChange={(e) => setIstDateInput(e.target.value)}
          />
        </label>

        {[
          ['max_dares_total', 'Max dares total'],
          ['max_dares_per_day', 'Max per day'],
          ['max_pending', 'Max pending'],
          ['dare_days', 'Default deadline (days)'],
        ].map(([k, label]) => (
          <label key={k} className="block text-sm space-y-1">
            <span>{label}</span>
            <input
              className="inp"
              type="number"
              min={1}
              required
              value={values[k] ?? 1}
              onChange={(e) =>
                setValues((v) => ({ ...v, [k]: Number.parseInt(e.target.value, 10) || 0 }))
              }
            />
          </label>
        ))}

        {message && <p className="text-gold text-sm">{message}</p>}
        <button type="submit" className="btn" disabled={saving}>
          {saving ? 'Saving…' : 'Save settings'}
        </button>
      </form>

      <hr className="border-white/10" />
      <h3 className="text-gold font-bold">Final Reveal</h3>
      <p className="text-sm">Currently: {values.reveal_enabled ? 'OPEN 🎅' : 'Locked 🔒'}</p>
      <button
        type="button"
        className="btn"
        disabled={togglingReveal}
        onClick={() => setRevealModal(true)}
      >
        {values.reveal_enabled ? 'Lock reveal' : 'Publish reveal'}
      </button>

      <ConfirmModal
        open={revealModal}
        title={values.reveal_enabled ? 'Lock Final Reveal?' : 'Publish Final Reveal?'}
        message={
          values.reveal_enabled
            ? 'Participants will no longer be able to see who their Secret Santa was.'
            : 'All approved participants will be able to see who their Secret Santa was!'
        }
        confirmLabel={values.reveal_enabled ? 'Lock Reveal' : 'Publish Reveal'}
        busy={togglingReveal}
        onConfirm={handleToggleReveal}
        onCancel={() => setRevealModal(false)}
      />
    </div>
  );
}

function Settings() {
  const { data: settings, error, refetch } = useQuery(async () => {
    const { data, error: reqErr } = await supabase.from('settings').select('*').single();
    if (reqErr) throw reqErr;
    return data;
  }, []);

  if (!settings) return <Err e={error} />;

  return (
    <SettingsForm
      key={JSON.stringify(settings)}
      settings={settings}
      error={error}
      refetch={refetch}
    />
  );
}

const ADMIN_NAV = [
  ['', 'Overview'],
  ['participants', 'Participants'],
  ['assign', 'Secret Buddies'],
  ['dares', 'Dare Centre'],
  ['announcements', 'Announcements'],
  ['settings', 'Settings & Reveal'],
];

export default function Admin() {
  const { profile } = useAuth();
  const isSuperOrEventAdmin =
    profile?.role === 'super_admin' || profile?.role === 'event_admin';

  return (
    <div className="md:flex min-h-screen">
      <aside className="md:w-56 p-3 md:border-r border-white/10 flex md:block gap-2 overflow-x-auto md:space-y-1">
        {ADMIN_NAV.filter(([path]) => isSuperOrEventAdmin || path === 'dares').map(
          ([path, label]) => (
            <NavLink
              key={path}
              end={!path}
              to={`/admin/${path}`}
              className={({ isActive }) =>
                `block whitespace-nowrap rounded-lg px-3 py-2 ${
                  isActive ? 'bg-red' : 'hover:bg-white/10'
                }`
              }
            >
              {label}
            </NavLink>
          )
        )}
        <Link to="/dashboard" className="block whitespace-nowrap px-3 py-2 text-gold hover:underline">
          ← Participant view
        </Link>
      </aside>

      <main className="flex-1 p-4 max-w-4xl">
        <Routes>
          <Route index element={isSuperOrEventAdmin ? <Overview /> : <Dares />} />
          {isSuperOrEventAdmin && (
            <>
              <Route path="participants" element={<Participants />} />
              <Route path="assign" element={<Assign />} />
              <Route path="announcements" element={<Announce />} />
              <Route path="settings" element={<Settings />} />
            </>
          )}
          <Route path="dares" element={<Dares />} />
          <Route path="*" element={<Navigate to="/admin" replace />} />
        </Routes>
      </main>
    </div>
  );
}
