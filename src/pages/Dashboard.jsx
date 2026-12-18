import { useRef, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { rpc, supabase } from '../lib/supabase';
import { useAuth } from '../lib/auth.jsx';
import { formatIST } from '../lib/date';
import { uploadDareProof } from '../lib/imageUpload';
import { useQuery } from '../hooks/useQuery';
import { PhotoProofInput, ProofPhotoViewer } from '../components/ProofPhoto.jsx';
import { Err } from '../components/UI.jsx';

const STATUS_MESSAGES = {
  pending: 'Your registration is awaiting approval from the event organisers.',
  rejected: 'Your registration was not approved. Please contact the event organisers for details.',
  suspended: 'Your account has been suspended. Restricted features are disabled.',
};

function AccountStatusNotice({ status }) {
  return (
    <div className="card border-gold/40" role="status">
      <h2 className="text-gold font-bold mb-1 capitalize">Account Status: {status}</h2>
      <p className="text-sm">{STATUS_MESSAGES[status] || 'Account is not active.'}</p>
    </div>
  );
}

function Overview() {
  const { profile } = useAuth();
  const isApproved = profile.status === 'approved';
  const [markingRead, setMarkingRead] = useState(false);
  const [actionError, setActionError] = useState('');

  const {
    data: notifications,
    error: notifError,
    loading: notifLoading,
    refetch: refetchNotifs,
  } = useQuery(async () => {
    const { data, error } = await supabase
      .from('notifications')
      .select('id,body,read,created_at')
      .eq('user_id', profile.id)
      .order('created_at', { ascending: false })
      .limit(20);
    if (error) throw error;
    return data || [];
  }, [profile.id]);

  const { data: receivedDares, error: daresError } = useQuery(
    async () => (isApproved ? rpc('my_received_dares') : []),
    [isApproved]
  );

  const handleMarkAllRead = async () => {
    if (markingRead) return;
    setActionError('');
    setMarkingRead(true);
    const { error } = await supabase
      .from('notifications')
      .update({ read: true })
      .eq('user_id', profile.id)
      .eq('read', false);
    setMarkingRead(false);
    if (error) {
      setActionError(error.message);
      return;
    }
    refetchNotifs();
  };

  const unreadCount = notifications?.filter((n) => !n.read).length || 0;

  return (
    <div className="space-y-4">
      <h1 className="font-display text-3xl text-gold">Welcome, {profile.full_name} 🎅</h1>

      <div className="grid grid-cols-3 gap-3 text-center">
        {[
          ['Status', profile.status],
          ['ID', profile.pid],
          ['Dares received', isApproved ? (receivedDares?.length ?? '…') : '—'],
        ].map(([label, val]) => (
          <div key={label} className="card">
            <div className="text-xs opacity-80">{label}</div>
            <div className="text-gold font-bold capitalize">{val}</div>
          </div>
        ))}
      </div>

      {!isApproved && <AccountStatusNotice status={profile.status} />}
      <Err e={daresError} />

      <div className="card">
        <div className="flex justify-between items-center mb-2">
          <h2 className="font-bold text-gold">Notifications</h2>
          {unreadCount > 0 && (
            <button
              type="button"
              className="text-sm text-gold hover:underline disabled:opacity-50"
              disabled={markingRead}
              onClick={handleMarkAllRead}
            >
              {markingRead ? 'Updating…' : 'Mark all read'}
            </button>
          )}
        </div>
        <Err e={notifError || actionError} />
        {notifLoading && !notifications ? (
          <p className="text-sm opacity-70">Loading notifications…</p>
        ) : notifications?.length ? (
          notifications.map((n) => (
            <p key={n.id} className={`text-sm py-1 ${n.read ? 'opacity-50' : ''}`}>
              🔔 {n.body}
            </p>
          ))
        ) : (
          <p className="text-sm opacity-75">Nothing yet.</p>
        )}
      </div>
    </div>
  );
}

function Buddy() {
  const { data: buddies, error, loading } = useQuery(() => rpc('my_buddy'), []);
  const [revealed, setRevealed] = useState(false);
  const buddy = buddies?.[0];

  return (
    <div className="card text-center">
      <h1 className="font-display text-3xl text-gold mb-4">My Secret Buddy</h1>
      <Err e={error} />
      {loading && <p className="text-sm opacity-75">Loading…</p>}
      {!loading && !error && !buddy && (
        <p className="text-sm">Assignments haven&apos;t been generated yet.</p>
      )}
      {buddy &&
        (!revealed ? (
          <button
            type="button"
            className="btn text-xl"
            onClick={() => setRevealed(true)}
          >
            🎁 REVEAL YOUR SECRET BUDDY
          </button>
        ) : (
          <div className="text-left space-y-2 mt-2">
            <p className="text-2xl text-gold font-bold">{buddy.full_name}</p>
            {buddy.institution && <p>🏫 {buddy.institution}</p>}
            {Object.entries(buddy.wishlist || {}).map(
              ([k, v]) =>
                v && (
                  <p key={k} className="text-sm">
                    <b className="capitalize">{k}:</b> {v}
                  </p>
                )
            )}
          </div>
        ))}
    </div>
  );
}

const CATEGORIES = [
  'Funny',
  'Creative',
  'Social',
  'Talent',
  'Mystery',
  'Christmas',
  'Photography',
  'Friendship',
  'General',
];

function SendDare() {
  const { profile } = useAuth();
  const [form, setForm] = useState({
    title: '',
    desc: '',
    cat: 'General',
    diff: 'Easy',
  });
  const [message, setMessage] = useState('');
  const [actionError, setActionError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [withdrawingId, setWithdrawingId] = useState(null);

  const {
    data: sentDares,
    error: loadError,
    loading,
    refetch,
  } = useQuery(async () => {
    const { data, error } = await supabase
      .from('dares')
      .select('id,title,status,created_at,deadline')
      .eq('giver_id', profile.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data || [];
  }, [profile.id]);

  const handleSubmit = async (ev) => {
    ev.preventDefault();
    if (submitting) return;
    setActionError('');
    setMessage('');

    const title = form.title.trim();
    const desc = form.desc.trim();
    if (title.length < 3 || title.length > 120) {
      setActionError('Title must be between 3 and 120 characters.');
      return;
    }
    if (desc.length < 5 || desc.length > 1000) {
      setActionError('Description must be between 5 and 1000 characters.');
      return;
    }

    setSubmitting(true);
    try {
      await rpc('send_dare', {
        p_title: title,
        p_desc: desc,
        p_cat: form.cat,
        p_diff: form.diff,
      });
      setMessage('Dare sent for admin approval!');
      setForm((prev) => ({ ...prev, title: '', desc: '' }));
      refetch();
    } catch (err) {
      setActionError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleWithdraw = async (id) => {
    if (withdrawingId) return;
    setActionError('');
    setWithdrawingId(id);
    try {
      await rpc('withdraw_dare', { p_id: id });
      refetch();
    } catch (err) {
      setActionError(err.message);
    } finally {
      setWithdrawingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <form onSubmit={handleSubmit} className="card space-y-3">
        <h1 className="font-display text-3xl text-gold">Send a Dare</h1>
        <label className="block text-sm space-y-1">
          <span>Title</span>
          <input
            className="inp"
            placeholder="Title (3–120 characters)"
            required
            minLength={3}
            maxLength={120}
            value={form.title}
            onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
          />
        </label>
        <label className="block text-sm space-y-1">
          <span>Description</span>
          <textarea
            className="inp"
            rows={4}
            placeholder="Describe the dare (be kind & safe!)"
            required
            minLength={5}
            maxLength={1000}
            value={form.desc}
            onChange={(e) => setForm((prev) => ({ ...prev, desc: e.target.value }))}
          />
        </label>
        <div className="flex gap-2">
          <select
            aria-label="Dare category"
            className="inp"
            value={form.cat}
            onChange={(e) => setForm((prev) => ({ ...prev, cat: e.target.value }))}
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select
            aria-label="Dare difficulty"
            className="inp"
            value={form.diff}
            onChange={(e) => setForm((prev) => ({ ...prev, diff: e.target.value }))}
          >
            {['Easy', 'Medium', 'Hard'].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>
        <Err e={actionError || loadError} />
        {message && <p className="text-gold text-sm">{message}</p>}
        <button type="submit" className="btn" disabled={submitting}>
          {submitting ? 'Submitting…' : 'Submit Dare'}
        </button>
      </form>

      <div className="card">
        <h2 className="text-gold font-bold mb-2">My submitted dares</h2>
        {loading && !sentDares ? (
          <p className="text-sm opacity-75">Loading…</p>
        ) : sentDares?.length ? (
          sentDares.map((d) => (
            <div
              key={d.id}
              className="flex justify-between items-center text-sm py-2 border-b border-white/10 last:border-0"
            >
              <span>
                {d.title} <i className="opacity-60">· {d.status.replace('_', ' ')}</i>
              </span>
              {['pending_approval', 'changes_requested'].includes(d.status) && (
                <button
                  type="button"
                  className="text-red hover:underline disabled:opacity-50"
                  disabled={withdrawingId === d.id}
                  onClick={() => handleWithdraw(d.id)}
                >
                  {withdrawingId === d.id ? 'Withdrawing…' : 'Withdraw'}
                </button>
              )}
            </div>
          ))
        ) : (
          <p className="text-sm opacity-75">No dares submitted yet.</p>
        )}
      </div>
    </div>
  );
}

const DARE_TABS = {
  New: ['delivered'],
  Accepted: ['accepted', 'changes_requested'],
  Submitted: ['submitted'],
  Completed: ['completed'],
  Declined: ['declined'],
  Expired: ['expired'],
};

function Received() {
  const { data: dares, error: loadError, loading, refetch } = useQuery(
    () => rpc('my_received_dares'),
    []
  );
  const [tab, setTab] = useState('New');
  const [notes, setNotes] = useState({});
  const [photos, setPhotos] = useState({});
  const [uploadProgress, setUploadProgress] = useState({});
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState(null);
  const abortRef = useRef(null);

  const handleAction = async (id, action) => {
    if (busyId) return;
    setActionError('');
    const text = (notes[id] || '').trim();
    const preparedPhoto = photos[id] || null;
    const dare = dares?.find((d) => d.id === id);
    const hasExistingPhoto = Boolean(dare?.proof_path);

    if (action === 'submit' && !preparedPhoto && !hasExistingPhoto && text.length < 3) {
      setActionError('Please describe how you completed the dare (at least 3 characters) or attach a photo.');
      return;
    }

    setBusyId(id);
    try {
      if (action === 'submit' && preparedPhoto) {
        const controller = new AbortController();
        abortRef.current = controller;
        setUploadProgress((prev) => ({ ...prev, [id]: 0 }));
        await uploadDareProof({
          dareId: id,
          blob: preparedPhoto.blob,
          fileName: preparedPhoto.fileName,
          signal: controller.signal,
          onProgress: (pct) => setUploadProgress((prev) => ({ ...prev, [id]: pct })),
        });
        setPhotos((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }

      const result = await rpc('respond_dare', { p_id: id, p_action: action, p_text: text });
      if (result === 'expired') {
        setActionError('This dare has expired.');
      }
      refetch();
    } catch (err) {
      if (err?.name === 'AbortError') {
        setActionError('Photo upload cancelled.');
      } else {
        setActionError(err.message);
      }
    } finally {
      abortRef.current = null;
      setUploadProgress((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setBusyId(null);
    }
  };

  const filtered = dares?.filter((x) => DARE_TABS[tab].includes(x.status)) || [];

  return (
    <div className="space-y-3">
      <h1 className="font-display text-3xl text-gold">Received Dares</h1>
      <Err e={loadError || actionError} />

      <div className="flex gap-2 flex-wrap" role="tablist" aria-label="Dare status filter">
        {Object.keys(DARE_TABS).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            onClick={() => setTab(k)}
            className={tab === k ? 'btn' : 'btn2'}
          >
            {k}
          </button>
        ))}
      </div>

      {loading && !dares && <p className="text-sm opacity-75">Loading dares…</p>}
      {!loading && filtered.length === 0 && (
        <p className="card text-sm opacity-75">No dares in {tab}.</p>
      )}

      {filtered.map((x) => (
        <div key={x.id} className="card space-y-2">
          <h3 className="font-bold text-gold">
            {x.title}{' '}
            <span className="text-xs font-normal opacity-80">
              ({x.category} · {x.difficulty})
            </span>
          </h3>
          <p className="text-sm">{x.description}</p>
          {x.deadline && <p className="text-xs opacity-75">Due: {formatIST(x.deadline)}</p>}
          {x.response && x.status !== 'delivered' && (
            <p className="text-xs opacity-80">Your response: {x.response}</p>
          )}
          {x.proof_path && <ProofPhotoViewer storagePath={x.proof_path} label="View Submitted Photo" />}

          {['delivered', 'accepted', 'changes_requested'].includes(x.status) && (
            <textarea
              className="inp"
              maxLength={1000}
              placeholder={
                x.status === 'delivered'
                  ? 'Decline reason (optional)'
                  : 'Describe how you completed it (or add a caption for your photo)'
              }
              value={notes[x.id] || ''}
              onChange={(e) => setNotes((prev) => ({ ...prev, [x.id]: e.target.value }))}
            />
          )}

          {['accepted', 'changes_requested'].includes(x.status) && (
            <PhotoProofInput
              prepared={photos[x.id] || null}
              onSelectPrepared={(p) => setPhotos((prev) => ({ ...prev, [x.id]: p }))}
              disabled={busyId === x.id}
              progress={uploadProgress[x.id] ?? null}
              onCancelUpload={() => abortRef.current?.abort()}
            />
          )}

          <div className="flex gap-2">
            {x.status === 'delivered' && (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={busyId === x.id}
                  onClick={() => handleAction(x.id, 'accept')}
                >
                  {busyId === x.id ? 'Working…' : 'Accept'}
                </button>
                <button
                  type="button"
                  className="btn2"
                  disabled={busyId === x.id}
                  onClick={() => handleAction(x.id, 'decline')}
                >
                  Decline
                </button>
              </>
            )}
            {['accepted', 'changes_requested'].includes(x.status) && (
              <button
                type="button"
                className="btn"
                disabled={busyId === x.id}
                onClick={() => handleAction(x.id, 'submit')}
              >
                {busyId === x.id ? 'Submitting…' : 'Submit proof'}
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

const WISHLIST_FIELDS = [
  'favourite colours',
  'hobbies',
  'favourite snacks',
  'gift categories',
  'likes',
  'dislikes',
  'budget',
];

function WishlistForm({ profile, refresh }) {
  const [wishlist, setWishlist] = useState(profile.wishlist || {});
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSave = async (ev) => {
    ev.preventDefault();
    if (saving) return;
    setError('');
    setMessage('');
    setSaving(true);
    const { error: updateErr } = await supabase
      .from('profiles')
      .update({ wishlist })
      .eq('id', profile.id);
    setSaving(false);

    if (updateErr) {
      setError(updateErr.message);
      return;
    }
    setMessage('Saved ✔');
    refresh();
  };

  return (
    <form onSubmit={handleSave} className="card space-y-3">
      <h1 className="font-display text-3xl text-gold">Gift Wishlist</h1>
      {WISHLIST_FIELDS.map((key) => (
        <label key={key} className="block text-sm space-y-1">
          <span className="capitalize">{key}</span>
          <input
            className="inp"
            placeholder={key}
            maxLength={200}
            value={wishlist[key] || ''}
            onChange={(e) =>
              setWishlist((prev) => ({ ...prev, [key]: e.target.value }))
            }
          />
        </label>
      ))}
      <Err e={error} />
      {message && <p className="text-gold text-sm">{message}</p>}
      <button type="submit" className="btn" disabled={saving}>
        {saving ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}

function Wishlist() {
  const { profile, refresh } = useAuth();
  return (
    <WishlistForm
      key={JSON.stringify(profile.wishlist || {})}
      profile={profile}
      refresh={refresh}
    />
  );
}

function Reveal() {
  const { data: giver, error, loading } = useQuery(() => rpc('my_giver'), []);
  return (
    <div className="card text-center">
      <h1 className="font-display text-3xl text-gold">Final Reveal 🎅</h1>
      {loading && <p className="text-sm mt-3 opacity-75">Checking reveal status…</p>}
      {!loading && error && <p className="mt-3">🔒 {error}</p>}
      {!loading && !error && (
        <p className="text-xl mt-3">
          Your Secret Santa was <b className="text-gold">{giver}</b>
        </p>
      )}
    </div>
  );
}

const NAV_ITEMS = [
  ['', 'My Dashboard', false],
  ['buddy', 'My Secret Buddy', true],
  ['send', 'Send a Dare', true],
  ['received', 'Received Dares', true],
  ['wishlist', 'Gift Wishlist', true],
  ['reveal', 'Final Reveal', true],
];

export default function Dashboard() {
  const { profile, logout, loading, profileError } = useAuth();

  if (loading) {
    return (
      <div className="p-6 text-center" role="status">
        Loading dashboard…
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="p-6 text-center max-w-md mx-auto card mt-10 space-y-3">
        <h1 className="text-xl font-bold text-gold">Unable to load your profile</h1>
        <p className="text-sm">{profileError || 'Profile not found. Please try again.'}</p>
        <button type="button" className="btn" onClick={logout}>
          Logout
        </button>
      </div>
    );
  }

  const isApproved = profile.status === 'approved';
  const isStaff = profile.role !== 'participant' && isApproved;

  return (
    <div className="md:flex min-h-screen">
      <aside className="md:w-56 p-3 md:border-r border-white/10 flex md:block gap-2 overflow-x-auto md:space-y-1">
        {NAV_ITEMS.filter(([, , requiresApproved]) => !requiresApproved || isApproved).map(
          ([path, label]) => (
            <NavLink
              key={path}
              end={!path}
              to={`/dashboard/${path}`}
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
        {isStaff && (
          <Link to="/admin" className="block whitespace-nowrap px-3 py-2 text-gold hover:underline">
            Admin Panel
          </Link>
        )}
        <button
          type="button"
          className="px-3 py-2 text-left hover:text-gold"
          onClick={logout}
        >
          Logout
        </button>
      </aside>

      <main className="flex-1 p-4 max-w-3xl">
        <Routes>
          <Route index element={<Overview />} />
          {isApproved ? (
            <>
              <Route path="buddy" element={<Buddy />} />
              <Route path="send" element={<SendDare />} />
              <Route path="received" element={<Received />} />
              <Route path="wishlist" element={<Wishlist />} />
              <Route path="reveal" element={<Reveal />} />
            </>
          ) : (
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          )}
        </Routes>
      </main>
    </div>
  );
}
