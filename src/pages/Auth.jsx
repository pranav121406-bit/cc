import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { useAuth } from '../lib/auth.jsx';
import { Err } from '../components/UI.jsx';

function Shell({ title, children }) {
  return (
    <main className="max-w-md mx-auto px-4 py-10">
      <Link to="/" className="text-gold hover:underline">
        ← Home
      </Link>
      <div className="card mt-4">
        <h1 className="font-display text-3xl text-gold mb-4">{title}</h1>
        {children}
      </div>
    </main>
  );
}

function getUrlAuthError() {
  if (typeof window === 'undefined') return '';
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const searchParams = new URLSearchParams(window.location.search);
  return (
    hashParams.get('error_description') ||
    searchParams.get('error_description') ||
    ''
  );
}

export function ResetPassword() {
  const navigate = useNavigate();
  const { session, isRecovery, clearRecovery, loading } = useAuth();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState(() => getUrlAuthError());
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const handleSubmit = async (ev) => {
    ev.preventDefault();
    setError('');

    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }

    setBusy(true);
    const { error: updateErr } = await supabase.auth.updateUser({ password });
    setBusy(false);

    if (updateErr) {
      setError(updateErr.message);
      return;
    }

    clearRecovery();
    setDone(true);
  };

  if (loading) {
    return (
      <Shell title="Set New Password">
        <p className="text-sm">Verifying recovery link…</p>
      </Shell>
    );
  }

  if (done) {
    return (
      <Shell title="Password Updated">
        <p className="text-sm mb-4">Your password has been updated successfully.</p>
        <button type="button" className="btn w-full" onClick={() => navigate('/dashboard')}>
          Continue to Dashboard
        </button>
      </Shell>
    );
  }

  if (!session && !isRecovery) {
    return (
      <Shell title="Recovery Link Invalid">
        <Err e={error || 'Your password reset link is invalid or has expired.'} />
        <Link to="/login" className="btn w-full block text-center mt-3">
          Back to Login
        </Link>
      </Shell>
    );
  }

  return (
    <Shell title="Set New Password">
      <form onSubmit={handleSubmit} className="space-y-3">
        <label className="block text-sm space-y-1">
          <span>New Password</span>
          <input
            className="inp"
            type="password"
            autoComplete="new-password"
            placeholder="Minimum 8 characters"
            required
            minLength={8}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <label className="block text-sm space-y-1">
          <span>Confirm New Password</span>
          <input
            className="inp"
            type="password"
            autoComplete="new-password"
            placeholder="Re-enter password"
            required
            minLength={8}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </label>
        <Err e={error} />
        <button type="submit" className="btn w-full" disabled={busy}>
          {busy ? 'Updating…' : 'Update Password'}
        </button>
      </form>
    </Shell>
  );
}

export function Login() {
  const navigate = useNavigate();
  const { session, isRecovery } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(() => getUrlAuthError());
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);
  const [resetCooldown, setResetCooldown] = useState(0);

  useEffect(() => {
    if (resetCooldown <= 0) return;
    const timer = setTimeout(() => setResetCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [resetCooldown]);

  if (isRecovery) {
    return <Navigate to="/reset-password" replace />;
  }

  if (session) {
    return <Navigate to="/dashboard" replace />;
  }

  const handleLogin = async (ev) => {
    ev.preventDefault();
    setError('');
    setInfo('');

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError('Please enter your email and password.');
      return;
    }

    setBusy(true);
    const { error: signInErr } = await supabase.auth.signInWithPassword({
      email: trimmedEmail,
      password,
    });
    setBusy(false);

    if (signInErr) {
      setError(signInErr.message);
      return;
    }
    navigate('/dashboard');
  };

  const handleResetRequest = async () => {
    setError('');
    setInfo('');
    if (resetCooldown > 0) return;

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Enter your email address first to receive a reset link.');
      return;
    }

    setBusy(true);
    const { error: resetErr } = await supabase.auth.resetPasswordForEmail(trimmedEmail, {
      redirectTo: `${window.location.origin}/reset-password`,
    });
    setBusy(false);

    if (resetErr) {
      setError(resetErr.message);
      return;
    }

    setResetCooldown(60);
    setInfo('If an account exists for that email, a password reset link has been sent.');
  };

  const handleResendConfirmation = async () => {
    setError('');
    setInfo('');
    if (resetCooldown > 0) return;

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Enter your email address first to resend confirmation.');
      return;
    }

    setBusy(true);
    const { error: resendErr } = await supabase.auth.resend({
      type: 'signup',
      email: trimmedEmail,
      options: {
        emailRedirectTo: `${window.location.origin}/login`,
      },
    });
    setBusy(false);

    if (resendErr) {
      setError(resendErr.message);
      return;
    }

    setResetCooldown(60);
    setInfo('If your account is unverified, a confirmation email has been sent.');
  };

  return (
    <Shell title="Login">
      <form onSubmit={handleLogin} className="space-y-3">
        <label className="block text-sm space-y-1">
          <span>Email</span>
          <input
            className="inp"
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label className="block text-sm space-y-1">
          <span>Password</span>
          <input
            className="inp"
            type="password"
            autoComplete="current-password"
            placeholder="Your password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <Err e={error} />
        {info && <p className="text-sm text-gold">{info}</p>}
        <button type="submit" className="btn w-full" disabled={busy}>
          {busy ? 'Signing in…' : 'Login'}
        </button>
      </form>
      <div className="flex flex-wrap justify-between gap-2 text-sm mt-4">
        <button
          type="button"
          onClick={handleResetRequest}
          disabled={busy || resetCooldown > 0}
          className="text-gold hover:underline disabled:opacity-50"
        >
          {resetCooldown > 0 ? `Wait ${resetCooldown}s` : 'Forgot password?'}
        </button>
        <button
          type="button"
          onClick={handleResendConfirmation}
          disabled={busy || resetCooldown > 0}
          className="text-gold hover:underline disabled:opacity-50"
        >
          Resend confirmation
        </button>
        <Link to="/register" className="text-gold hover:underline">
          Register
        </Link>
      </div>
    </Shell>
  );
}

const REGISTER_FIELDS = [
  ['full_name', 'Full Name', 'text', 'name'],
  ['email', 'Email', 'email', 'email'],
  ['phone', 'Mobile Number', 'tel', 'tel'],
  ['institution', 'Institution / College / Club', 'text', 'organization'],
  ['department', 'Department', 'text', 'off'],
  ['year_of_study', 'Year of Study', 'text', 'off'],
  ['password', 'Password', 'password', 'new-password'],
  ['confirm', 'Confirm Password', 'password', 'new-password'],
];

export function Register() {
  const { session } = useAuth();
  const [form, setForm] = useState({
    full_name: '',
    email: '',
    phone: '',
    institution: '',
    department: '',
    year_of_study: '',
    password: '',
    confirm: '',
  });
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  if (session) {
    return <Navigate to="/dashboard" replace />;
  }

  const updateField = (key) => (ev) =>
    setForm((prev) => ({ ...prev, [key]: ev.target.value }));

  const handleSubmit = async (ev) => {
    ev.preventDefault();
    setError('');

    const fullName = form.full_name.trim();
    const email = form.email.trim();
    const phone = form.phone.trim();
    const institution = form.institution.trim();

    if (fullName.length < 2) {
      setError('Please enter your full name.');
      return;
    }
    if (!/^[+\d\s()-]{7,18}$/.test(phone)) {
      setError('Please enter a valid mobile number.');
      return;
    }
    if (institution.length < 2) {
      setError('Please enter your institution or club name.');
      return;
    }
    if (form.password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (form.password !== form.confirm) {
      setError('Passwords do not match.');
      return;
    }

    setBusy(true);
    const { error: signUpErr } = await supabase.auth.signUp({
      email,
      password: form.password,
      options: {
        data: {
          full_name: fullName,
          phone,
          institution,
          department: form.department.trim(),
          year_of_study: form.year_of_study.trim(),
        },
        emailRedirectTo: `${window.location.origin}/login`,
      },
    });
    setBusy(false);

    if (signUpErr) {
      setError(signUpErr.message);
      return;
    }
    setDone(true);
  };

  if (done) {
    return (
      <Shell title="Almost there 🎁">
        <p className="text-sm mb-4">
          Check your email to verify your account. Once verified, an organiser will review and approve your registration.
        </p>
        <Link to="/login" className="btn w-full block text-center">
          Go to Login
        </Link>
      </Shell>
    );
  }

  return (
    <Shell title="Register">
      <form onSubmit={handleSubmit} className="space-y-3">
        {REGISTER_FIELDS.map(([key, label, type, autoComplete]) => (
          <label key={key} className="block text-sm space-y-1">
            <span>{label}</span>
            <input
              className="inp"
              type={type}
              autoComplete={autoComplete}
              placeholder={label}
              required
              minLength={key === 'password' || key === 'confirm' ? 8 : undefined}
              value={form[key]}
              onChange={updateField(key)}
            />
          </label>
        ))}
        <Err e={error} />
        <button type="submit" className="btn w-full" disabled={busy}>
          {busy ? 'Creating Account…' : 'Create Account'}
        </button>
      </form>
      <p className="text-sm mt-4 text-center">
        Already registered?{' '}
        <Link to="/login" className="text-gold hover:underline">
          Login
        </Link>
      </p>
    </Shell>
  );
}
