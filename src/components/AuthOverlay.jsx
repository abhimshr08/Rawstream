import React, { useState, useEffect, useRef } from 'react';
import { User, Lock, Key, CheckCircle, AlertTriangle, Copy, Check } from 'lucide-react';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';
import { mockLogin, mockRegister } from '../utils/mockBackend';
import BrandMark from './BrandMark';

gsap.registerPlugin(useGSAP);

export default function AuthOverlay({
  show,
  onSuccess,
  apiBaseUrl = '',
  isOfflineMode = false,
  backendReachable = null,
  onToggleOfflineMode
}) {
  const [authMode, setAuthMode] = useState('login'); // 'login' | 'register' | 'reset'
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [recoveryNotice, setRecoveryNotice] = useState(null); // { recoveryKey, username, token, isAdmin, isReset }
  const [copiedKey, setCopiedKey] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const isRegister = authMode === 'register';
  const isReset = authMode === 'reset';
  const overlayRef = useRef(null);

  useGSAP(() => {
    if (!show) return;
    gsap.fromTo(
      '.auth-card',
      { y: 18, scale: 0.96, opacity: 0 },
      { y: 0, scale: 1, opacity: 1, duration: 0.45, ease: 'power3.out', clearProps: 'transform,opacity' }
    );
  }, { scope: overlayRef, dependencies: [show] });

  useGSAP(() => {
    if (!show) return;
    gsap.fromTo(
      '.auth-form',
      { y: 8, opacity: 0 },
      { y: 0, opacity: 1, duration: 0.28, ease: 'power2.out', clearProps: 'transform,opacity' }
    );
  }, { scope: overlayRef, dependencies: [authMode, show] });

  if (!show) return null;

  const handleLoginSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (!username.trim() || !password) {
      setError('Please fill in all fields');
      return;
    }

    setLoading(true);

    if (isOfflineMode) {
      try {
        const data = await mockLogin(username, password);
        if (data.success) {
          onSuccess(data.username, data.token, !!data.isAdmin);
        } else {
          setError(data.error || 'Login failed');
        }
      } catch (err) {
        setError('Login processing failed');
      } finally {
        setLoading(false);
      }
      return;
    }

    try {
      const headers = { 'Content-Type': 'application/json' };
      const res = await fetch(`${apiBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ username: username.trim(), password })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        onSuccess(data.username, data.token, !!data.isAdmin, data.hasRecoveryKey);
      } else {
        setError(data.error || 'Login failed');
      }
    } catch (err) {
      console.error('Login fetch failed:', err);
      setError(`Failed to connect to the backend server at ${apiBaseUrl || 'relative host'}. Please verify your server is running, or enable Offline Demo Mode.`);
    } finally {
      setLoading(false);
    }
  };

  const handleRegisterSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (!username.trim() || !password || !confirmPassword) {
      setError('Please fill in all fields');
      return;
    }

    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setLoading(true);

    if (isOfflineMode) {
      try {
        const data = await mockRegister(username, password);
        if (data.success) {
          onSuccess(data.username, data.token, !!data.isAdmin);
        } else {
          setError(data.error || 'Registration failed');
        }
      } catch (err) {
        setError('Registration processing failed');
      } finally {
        setLoading(false);
      }
      return;
    }

    try {
      const headers = { 'Content-Type': 'application/json' };
      const res = await fetch(`${apiBaseUrl}/api/auth/register`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ username: username.trim(), password })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.recoveryKey) {
          setRecoveryNotice({
            recoveryKey: data.recoveryKey,
            username: data.username,
            token: data.token,
            isAdmin: !!data.isAdmin,
            isReset: false
          });
        } else {
          onSuccess(data.username, data.token, !!data.isAdmin);
        }
      } else {
        setError(data.error || 'Registration failed');
      }
    } catch (err) {
      console.error('Register fetch failed:', err);
      setError(`Failed to connect to the backend server at ${apiBaseUrl || 'relative host'}. Please verify your server is running, or enable Offline Demo Mode.`);
    } finally {
      setLoading(false);
    }
  };

  const handleResetSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (!username.trim() || !recoveryKeyInput.trim() || !password || !confirmPassword) {
      setError('Please fill in all fields');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }
    if (isOfflineMode) {
      setError('Password reset is not available in Offline Demo Mode.');
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`${apiBaseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: username.trim(),
          recoveryKey: recoveryKeyInput.trim(),
          newPassword: password
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setRecoveryNotice({
          recoveryKey: data.recoveryKey,
          username: username.trim(),
          isReset: true
        });
        setPassword('');
        setConfirmPassword('');
        setRecoveryKeyInput('');
      } else {
        setError(data.error || 'Password reset failed');
      }
    } catch (err) {
      console.error('Reset fetch failed:', err);
      setError(`Failed to connect to the backend server at ${apiBaseUrl || 'relative host'}.`);
    } finally {
      setLoading(false);
    }
  };

  const switchAuthMode = (nextMode) => {
    setAuthMode(nextMode);
    setPassword('');
    setConfirmPassword('');
    setRecoveryKeyInput('');
    setError('');
  };

  const handleSwitchMode = () => {
    switchAuthMode(isRegister ? 'login' : 'register');
  };

  return (
    <div ref={overlayRef} className={`auth-overlay ${show ? '' : 'hidden'}`}>
      <div className="auth-card glass-panel">
        <div className="auth-header">
          <BrandMark className="rs-brand-mark auth-brand-mark" />
          <h2>Raw<span>Stream</span></h2>
          <p id="auth-subtitle">
            {isRegister
              ? 'Create a secure streaming profile'
              : isReset
                ? 'Reset password using your recovery key'
                : 'Sign in to access your media library'}
          </p>
        </div>

                {backendReachable === false && !isOfflineMode && (
          <div className="auth-notice">
            <p className="auth-notice-title">
              <AlertTriangle size={13} />
              Server offline
            </p>
            <p className="auth-notice-text">
              We couldn't reach the RawStream server. You can keep exploring with local demo data.
            </p>
            {onToggleOfflineMode && (
              <button type="button" className="auth-notice-action" onClick={() => onToggleOfflineMode(true)}>
                Use offline demo
              </button>
            )}
          </div>
        )}

                {isOfflineMode && (
          <div className="auth-notice">
            <p className="auth-notice-title">
              <span className="auth-notice-dot" />
              Offline demo
            </p>
            <p className="auth-notice-text">
              You're browsing with local mock data. Reconnect to use your real media library.
            </p>
            {onToggleOfflineMode && (
              <button type="button" className="auth-notice-action" onClick={() => onToggleOfflineMode(false)}>
                Try reconnecting
              </button>
            )}
          </div>
        )}

        {error && (
          <div className="auth-error-message" style={{ marginBottom: '1.25rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        )}

        {recoveryNotice ? (
          <div className="auth-form" style={{ textAlign: 'center', gap: '0.85rem' }}>
            <div style={{ display: 'flex', justifyContent: 'center', color: 'var(--accent-secondary)' }}>
              <CheckCircle size={28} />
            </div>
            <h3 style={{ margin: 0, fontSize: '1.1rem' }}>
              {recoveryNotice.isReset ? 'Password Updated' : 'Save Your Recovery Key'}
            </h3>
            <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--muted)', lineHeight: '1.45' }}>
              {recoveryNotice.isReset
                ? 'Your old recovery key has been replaced. Save this new one-time key in case you forget your password later:'
                : 'Save this one-time recovery key now before continuing. It is the only way to reset your password if you forget it:'}
            </p>
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.5rem',
              padding: '0.7rem 0.9rem',
              borderRadius: '10px',
              background: 'rgba(99, 102, 241, 0.08)',
              border: '1px solid rgba(99, 102, 241, 0.28)',
              fontFamily: 'monospace',
              fontSize: '0.95rem',
              fontWeight: 600,
              letterSpacing: '0.04em'
            }}>
              <span>{recoveryNotice.recoveryKey}</span>
              <button
                type="button"
                className="auth-switch-btn"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(recoveryNotice.recoveryKey);
                    setCopiedKey(true);
                    setTimeout(() => setCopiedKey(false), 2000);
                  } catch { /* ignore */ }
                }}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                {copiedKey ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedKey ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <button
              type="button"
              className="auth-submit-btn"
              onClick={() => {
                const notice = recoveryNotice;
                setRecoveryNotice(null);
                setCopiedKey(false);
                if (notice.isReset) {
                  switchAuthMode('login');
                } else {
                  onSuccess(notice.username, notice.token, notice.isAdmin, true);
                }
              }}
            >
              {recoveryNotice.isReset ? 'I saved it — Back to Sign In' : 'I saved it — Continue'}
            </button>
          </div>
        ) : !isRegister && !isReset ? (
          <form id="login-form" className="auth-form" onSubmit={handleLoginSubmit}>
            <div className="auth-input-group">
              <label htmlFor="login-username">Username</label>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <User size={16} />
                </span>
                <input 
                  type="text" 
                  id="login-username" 
                  placeholder="Enter username" 
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required 
                  autoComplete="username"
                />
              </div>
            </div>

            <div className="auth-input-group">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label htmlFor="login-password">Password</label>
                <button
                  type="button"
                  className="auth-switch-btn"
                  onClick={() => switchAuthMode('reset')}
                  style={{ fontSize: '0.78rem', fontWeight: 500, textDecoration: 'none', opacity: 0.78 }}
                >
                  Forgot password?
                </button>
              </div>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <Lock size={16} />
                </span>
                <input 
                  type="password" 
                  id="login-password" 
                  placeholder="Enter password" 
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required 
                  autoComplete="current-password"
                />
              </div>
            </div>

            <button type="submit" className="auth-submit-btn" disabled={loading}>
              {loading && <span className="auth-spinner" style={{ marginRight: '6px' }} />}
              <span>{loading ? 'Signing in...' : 'Sign In'}</span>
            </button>
          </form>
        ) : isReset ? (
          <form id="reset-form" className="auth-form" onSubmit={handleResetSubmit}>
            <div className="auth-input-group">
              <label htmlFor="reset-username">Username</label>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <User size={16} />
                </span>
                <input
                  type="text"
                  id="reset-username"
                  placeholder="Enter your username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                  autoComplete="username"
                />
              </div>
            </div>

            <div className="auth-input-group">
              <label htmlFor="reset-recovery-key">Recovery Key</label>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <Key size={16} />
                </span>
                <input
                  type="text"
                  id="reset-recovery-key"
                  placeholder="RAW-XXXX-XXXX-XXXX"
                  value={recoveryKeyInput}
                  onChange={(e) => setRecoveryKeyInput(e.target.value.toUpperCase())}
                  required
                  autoComplete="off"
                />
              </div>
            </div>

            <div className="auth-input-group">
              <label htmlFor="reset-new-password">New Password</label>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <Lock size={16} />
                </span>
                <input
                  type="password"
                  id="reset-new-password"
                  placeholder="Enter new password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete="new-password"
                />
              </div>
            </div>

            <div className="auth-input-group">
              <label htmlFor="reset-confirm-password">Confirm New Password</label>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <Key size={16} />
                </span>
                <input
                  type="password"
                  id="reset-confirm-password"
                  placeholder="Confirm new password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                  autoComplete="new-password"
                />
              </div>
            </div>

            <button type="submit" className="auth-submit-btn" disabled={loading}>
              {loading && <span className="auth-spinner" style={{ marginRight: '6px' }} />}
              <span>{loading ? 'Resetting Password...' : 'Reset Password'}</span>
            </button>
          </form>
        ) : (
          <form id="register-form" className="auth-form" onSubmit={handleRegisterSubmit}>
            <div className="auth-input-group">
              <label htmlFor="register-username">Username</label>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <User size={16} />
                </span>
                <input 
                  type="text" 
                  id="register-username" 
                  placeholder="Create username" 
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required 
                  autoComplete="username"
                />
              </div>
            </div>

            <div className="auth-input-group">
              <label htmlFor="register-password">Password</label>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <Lock size={16} />
                </span>
                <input 
                  type="password" 
                  id="register-password" 
                  placeholder="Create password" 
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required 
                  autoComplete="new-password"
                />
              </div>
            </div>

            <div className="auth-input-group">
              <label htmlFor="register-confirm-password">Confirm Password</label>
              <div className="auth-input-wrapper">
                <span className="auth-input-icon">
                  <Key size={16} />
                </span>
                <input 
                  type="password" 
                  id="register-confirm-password" 
                  placeholder="Confirm password" 
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required 
                  autoComplete="new-password"
                />
              </div>
            </div>

            <button type="submit" className="auth-submit-btn" disabled={loading}>
              {loading && <span className="auth-spinner" style={{ marginRight: '6px' }} />}
              <span>{loading ? 'Creating Account...' : 'Register & Start'}</span>
            </button>
          </form>
        )}

        {!recoveryNotice && (
          <div className="auth-switch-prompt">
            <span>{isRegister ? 'Already have an account?' : isReset ? 'Remembered your password?' : "Don't have an account yet?"}</span>
            <button 
              type="button" 
              className="auth-switch-btn" 
              onClick={() => switchAuthMode(isRegister || isReset ? 'login' : 'register')}
            >
              {isRegister || isReset ? 'Sign In' : 'Register'}
            </button>
          </div>
        )}

      </div>
    </div>
  );
}
