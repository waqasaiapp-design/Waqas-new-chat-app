import React, { useState } from 'react';
import { Fingerprint, KeyRound, Lock, LogOut, X } from 'lucide-react';
import { updatePrivatePreferences } from '../lib/chatService';
import { hashAppPin } from '../lib/crypto';

interface PinLockOverlayProps {
  uid: string;
  pinHash: string;
  biometricEnabled?: boolean;
  onUnlock: () => void;
  onSignOut: () => void;
}

export const PinLockOverlay: React.FC<PinLockOverlayProps> = ({
  uid,
  pinHash,
  biometricEnabled,
  onUnlock,
  onSignOut,
}) => {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const hashed = await hashAppPin(uid, pin);
    if (hashed === pinHash) {
      onUnlock();
    } else {
      setError('Incorrect App PIN.');
      setPin('');
    }
  };

  const handleBiometricUnlock = async () => {
    setError('');
    if (!window.PublicKeyCredential) {
      setError('Device biometric unlock is not supported in this browser.');
      return;
    }
    try {
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      await navigator.credentials.get({
        publicKey: {
          challenge,
          timeout: 30000,
          userVerification: 'preferred',
        },
      });
      onUnlock();
    } catch {
      setError('Biometric verification canceled or unavailable. Enter your PIN.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-white dark:bg-[#0B141A] flex items-center justify-center p-6">
      <div className="max-w-sm w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-6 space-y-5 text-center">
        <div className="w-12 h-12 rounded-2xl bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400 flex items-center justify-center mx-auto">
          <Lock className="w-6 h-6" />
        </div>
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            WAQAS CHAT Locked
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Enter your App PIN to unlock your conversations.
          </p>
        </div>

        {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}

        <form onSubmit={handleSubmit} className="space-y-4">
          <input
            type="password"
            inputMode="numeric"
            maxLength={6}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, ''))}
            placeholder="••••"
            className="w-full px-4 py-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-center text-xl tracking-[0.5em] tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
          <button
            type="submit"
            className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold"
          >
            Unlock
          </button>
        </form>

        {biometricEnabled && (
          <button
            type="button"
            onClick={handleBiometricUnlock}
            className="w-full py-2.5 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 text-xs font-medium flex items-center justify-center gap-2"
          >
            <Fingerprint className="w-4 h-4" />
            <span>Unlock with Device Biometrics</span>
          </button>
        )}

        <button
          type="button"
          onClick={onSignOut}
          className="inline-flex items-center gap-1.5 text-xs text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign out</span>
        </button>
      </div>
    </div>
  );
};

interface VerifyPinModalProps {
  uid: string;
  pinHash?: string;
  biometricEnabled?: boolean;
  title?: string;
  description?: string;
  onSuccess: () => void;
  onCancel: () => void;
}

export const VerifyPinModal: React.FC<VerifyPinModalProps> = ({
  uid,
  pinHash,
  biometricEnabled,
  title = 'Unlock Locked Chats',
  description = 'Verify with your App PIN or device biometrics to continue.',
  onSuccess,
  onCancel,
}) => {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinHash) return;
    setError('');
    setChecking(true);
    try {
      const hashed = await hashAppPin(uid, pin);
      if (hashed === pinHash) {
        onSuccess();
      } else {
        setError('Incorrect App PIN.');
        setPin('');
      }
    } finally {
      setChecking(false);
    }
  };

  const handleBiometric = async () => {
    setError('');
    if (!window.PublicKeyCredential) {
      setError('Device biometrics are not supported in this browser.');
      return;
    }
    try {
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      await navigator.credentials.get({
        publicKey: {
          challenge,
          timeout: 30000,
          userVerification: 'preferred',
        },
      });
      onSuccess();
    } catch {
      setError('Biometric verification canceled or unavailable. Enter your App PIN.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="max-w-sm w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-xl bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400 flex items-center justify-center">
              <Lock className="w-4 h-4" />
            </div>
            <h3 className="font-display font-bold text-base text-slate-900 dark:text-white">
              {title}
            </h3>
          </div>
          <button type="button" onClick={onCancel} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800">
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-slate-500 dark:text-slate-400">{description}</p>
        {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}

        {pinHash && (
          <form onSubmit={handleSubmit} className="space-y-3">
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              autoFocus
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, ''))}
              placeholder="••••"
              className="w-full px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-center text-lg tracking-[0.5em] tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
            <button
              type="submit"
              disabled={checking || pin.length < 4}
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold"
            >
              {checking ? 'Verifying...' : 'Unlock'}
            </button>
          </form>
        )}

        {(biometricEnabled || !pinHash) && (
          <button
            type="button"
            onClick={handleBiometric}
            className="w-full py-2.5 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 text-xs font-medium flex items-center justify-center gap-2 hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
          >
            <Fingerprint className="w-4 h-4" />
            <span>Unlock with Fingerprint / Biometrics</span>
          </button>
        )}
      </div>
    </div>
  );
};

interface CreatePinModalProps {
  uid: string;
  title?: string;
  description?: string;
  onCreated: () => Promise<void> | void;
  onCancel: () => void;
}

export const CreatePinModal: React.FC<CreatePinModalProps> = ({
  uid,
  title = 'Create Chat Lock PIN',
  description = 'Set a 4–6 digit App PIN to protect your locked chats. You can also enable device biometrics in Security settings.',
  onCreated,
  onCancel,
}) => {
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [enableBiometric, setEnableBiometric] = useState(
    typeof window !== 'undefined' && Boolean(window.PublicKeyCredential)
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!/^[0-9]{4,6}$/.test(pin)) {
      setError('PIN must be 4 to 6 digits.');
      return;
    }
    if (pin !== confirmPin) {
      setError('PIN confirmation does not match.');
      return;
    }
    setSaving(true);
    try {
      const pinHash = await hashAppPin(uid, pin);
      await updatePrivatePreferences(uid, {
        pinHash,
        ...(enableBiometric && typeof window !== 'undefined' && window.PublicKeyCredential
          ? { biometricEnabled: true }
          : {}),
      });
      await onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save App PIN.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="max-w-sm w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-xl bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400 flex items-center justify-center">
              <KeyRound className="w-4 h-4" />
            </div>
            <h3 className="font-display font-bold text-base text-slate-900 dark:text-white">
              {title}
            </h3>
          </div>
          <button type="button" onClick={onCancel} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800">
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-slate-500 dark:text-slate-400">{description}</p>
        {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}

        <div className="space-y-3">
          <input
            type="password"
            inputMode="numeric"
            maxLength={6}
            autoFocus
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, ''))}
            placeholder="Enter 4–6 digit PIN"
            className="w-full px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-center text-base tracking-[0.35em] tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
          <input
            type="password"
            inputMode="numeric"
            maxLength={6}
            value={confirmPin}
            onChange={(e) => setConfirmPin(e.target.value.replace(/[^0-9]/g, ''))}
            placeholder="Confirm PIN"
            className="w-full px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-center text-base tracking-[0.35em] tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
        </div>

        {typeof window !== 'undefined' && Boolean(window.PublicKeyCredential) && (
          <label className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
            <span className="flex items-center gap-1.5">
              <Fingerprint className="w-4 h-4 text-emerald-600" />
              Also allow device biometrics
            </span>
            <input
              type="checkbox"
              checked={enableBiometric}
              onChange={(e) => setEnableBiometric(e.target.checked)}
            />
          </label>
        )}

        <div className="flex gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-semibold"
          >
            {saving ? 'Saving...' : 'Set PIN & Lock Chat'}
          </button>
        </div>
      </form>
    </div>
  );
};
