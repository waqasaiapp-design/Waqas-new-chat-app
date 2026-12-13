import React, { useState } from 'react';
import { Fingerprint, Lock, LogOut } from 'lucide-react';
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
