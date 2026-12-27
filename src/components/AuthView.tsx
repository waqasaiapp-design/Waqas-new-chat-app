import React, { useEffect, useRef, useState } from 'react';
import {
  ActionCodeSettings,
  ConfirmationResult,
  createUserWithEmailAndPassword,
  getRedirectResult,
  GoogleAuthProvider,
  RecaptchaVerifier,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPhoneNumber,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  Lock,
  Mail,
  Moon,
  Phone,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { t } from '../i18n/translations';
import {
  formatAuthErrorMessage,
  getAuthErrorCode,
  isAbortError,
} from '../lib/authResilience';
import {
  activeFirebaseProjectId,
  auth,
  runAuthOperation,
  withTimeout,
} from '../lib/firebase';
import { setLastSignedInUidHint } from '../lib/offlineStore';
import { Language, ThemeMode } from '../types/chat';
import { LinkExistingAccountModal } from './LinkExistingAccountModal';
import { OfflineIndicator, PWAInstallButton } from './PWAControls';

export interface AuthNotice {
  type: 'error' | 'info';
  message: string;
}

interface AuthViewProps {
  language: Language;
  theme: ThemeMode;
  onToggleLanguage: () => void;
  onToggleTheme: () => void;
  pendingVerificationUser: boolean;
  onRefreshVerification: () => Promise<void>;
  initialNotice?: AuthNotice | null;
  onClearNotice?: () => void;
}

type AuthTab = 'login' | 'register-email' | 'register-phone' | 'forgot-password';
type EmailRegStep = 'enter-email' | 'create-password' | 'verify-email';

const COUNTRY_CODES = [
  { code: '+92', label: 'Pakistan (+92)' },
  { code: '+971', label: 'UAE (+971)' },
  { code: '+966', label: 'Saudi Arabia (+966)' },
  { code: '+44', label: 'United Kingdom (+44)' },
  { code: '+1', label: 'United States / Canada (+1)' },
  { code: '+91', label: 'India (+91)' },
  { code: '+61', label: 'Australia (+61)' },
  { code: '+49', label: 'Germany (+49)' },
];

function evaluatePasswordStrength(pw: string): {
  score: number;
  label: string;
  color: string;
} {
  let score = 0;
  if (pw.length >= 8) score += 1;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) score += 1;
  if (/[0-9]/.test(pw)) score += 1;
  if (/[^A-Za-z0-9]/.test(pw)) score += 1;
  if (score <= 1) return { score, label: 'Weak (use 8+ chars, upper/lower, number, symbol)', color: 'bg-rose-500' };
  if (score === 2) return { score, label: 'Fair', color: 'bg-amber-500' };
  if (score === 3) return { score, label: 'Strong', color: 'bg-emerald-500' };
  return { score, label: 'Very Strong', color: 'bg-emerald-600' };
}

export const AuthView: React.FC<AuthViewProps> = ({
  language,
  theme,
  onToggleLanguage,
  onToggleTheme,
  pendingVerificationUser,
  onRefreshVerification,
  initialNotice = null,
  onClearNotice,
}) => {
  const [tab, setTab] = useState<AuthTab>('login');
  const [emailRegStep, setEmailRegStep] = useState<EmailRegStep>(
    pendingVerificationUser ? 'verify-email' : 'enter-email'
  );

  // Shared fields
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Phone fields
  const [countryCode, setCountryCode] = useState('+92');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [confirmationResult, setConfirmationResult] = useState<ConfirmationResult | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);

  // Password reset state
  const [resetCooldown, setResetCooldown] = useState(0);
  const [resetAccepted, setResetAccepted] = useState(false);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [infoMsg, setInfoMsg] = useState('');
  const [providerHelpNeeded, setProviderHelpNeeded] = useState<'email' | 'phone' | null>(null);
  const [showLinkModal, setShowLinkModal] = useState(false);

  const recaptchaHostRef = useRef<HTMLDivElement | null>(null);
  const recaptchaVerifierRef = useRef<RecaptchaVerifier | null>(null);
  const recaptchaInitPromiseRef = useRef<Promise<RecaptchaVerifier> | null>(null);
  const sendingOtpRef = useRef(false);
  const sendingResetRef = useRef(false);
  const isPhoneEntryActiveRef = useRef(false);
  const authAbortControllerRef = useRef<AbortController | null>(null);

  const cancelActiveAuthRequest = () => {
    if (authAbortControllerRef.current) {
      authAbortControllerRef.current.abort();
      authAbortControllerRef.current = null;
    }
  };

  const startAuthSignal = (): AbortSignal => {
    cancelActiveAuthRequest();
    const controller = new AbortController();
    authAbortControllerRef.current = controller;
    return controller.signal;
  };

  useEffect(() => {
    return () => {
      cancelActiveAuthRequest();
    };
  }, []);

  const destroyRecaptcha = () => {
    recaptchaInitPromiseRef.current = null;
    if (recaptchaVerifierRef.current) {
      try {
        recaptchaVerifierRef.current.clear();
      } catch {
        // Ignore clear errors if widget was already torn down by DOM removal
      }
      recaptchaVerifierRef.current = null;
    }
    if (recaptchaHostRef.current) {
      recaptchaHostRef.current.replaceChildren();
    }
  };

  const ensureRecaptchaVerifier = async (): Promise<RecaptchaVerifier> => {
    if (recaptchaVerifierRef.current) {
      return recaptchaVerifierRef.current;
    }
    if (recaptchaInitPromiseRef.current) {
      return recaptchaInitPromiseRef.current;
    }

    const initPromise = (async () => {
      const host = recaptchaHostRef.current;
      if (!host || !document.body.contains(host)) {
        throw new Error('Verification container is not mounted. Please try again.');
      }

      // Mount into a fresh detached child node so Google reCAPTCHA never sees an already-rendered element
      const widgetNode = document.createElement('div');
      host.replaceChildren(widgetNode);

      const verifier = new RecaptchaVerifier(auth, widgetNode, {
        size: 'invisible',
        callback: () => {
          // Verified by Firebase reCAPTCHA
        },
        'expired-callback': () => {
          destroyRecaptcha();
          setErrorMsg('Security verification expired. Please request the SMS code again.');
        },
        'error-callback': () => {
          destroyRecaptcha();
          setErrorMsg('Security verification could not be completed. Please try again.');
        },
      });

      await verifier.render();
      recaptchaVerifierRef.current = verifier;
      return verifier;
    })();

    recaptchaInitPromiseRef.current = initPromise;
    try {
      return await initPromise;
    } catch (err) {
      destroyRecaptcha();
      throw err;
    } finally {
      if (recaptchaInitPromiseRef.current === initPromise) {
        recaptchaInitPromiseRef.current = null;
      }
    }
  };

  useEffect(() => {
    if (pendingVerificationUser) {
      setTab('register-email');
      setEmailRegStep('verify-email');
    }
  }, [pendingVerificationUser]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  useEffect(() => {
    if (resetCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResetCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resetCooldown]);

  useEffect(() => {
    if (!initialNotice) return;
    if (initialNotice.type === 'error') {
      setErrorMsg(initialNotice.message);
      setInfoMsg('');
    } else {
      setInfoMsg(initialNotice.message);
      setErrorMsg('');
    }
  }, [initialNotice]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('passwordReset') === 'done') {
      setTab('login');
      setInfoMsg('Password reset completed. Sign in with your email and new WAQAS CHAT password.');
      params.delete('passwordReset');
      const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    }

    // Complete any pending Google OAuth redirect sign-in on Windows Chrome / mobile WebViews
    let active = true;
    const redirectAbort = new AbortController();
    (async () => {
      try {
        const redirectCred = await runAuthOperation(
          () => getRedirectResult(auth),
          {
            signal: redirectAbort.signal,
            timeoutMs: 15_000,
            retryOnNetworkFailure: false,
            timeoutMessage:
              language === 'ur'
                ? 'Google سائن ان کی تصدیق میں وقت زیادہ لگ گیا۔ دوبارہ کوشش کریں۔'
                : 'Checking Google sign-in result timed out. Please try again.',
          }
        );
        if (!active || !redirectCred?.user) return;
        await redirectCred.user.getIdToken(true).catch(() => {});
        setLastSignedInUidHint(redirectCred.user.uid, true);
      } catch (err: unknown) {
        if (!active || isAbortError(err)) return;
        const code = getAuthErrorCode(err);
        if (code && code !== 'auth/no-current-user') {
          setErrorMsg(
            formatAuthErrorMessage(err, {
              language: language === 'ur' ? 'ur' : 'en',
              projectId: activeFirebaseProjectId,
              host: window.location.hostname || 'this domain',
              context: 'google',
            })
          );
        }
      }
    })();
    return () => {
      active = false;
      redirectAbort.abort();
    };
  }, [language]);

  // Manage RecaptchaVerifier strictly for the active phone OTP entry screen
  useEffect(() => {
    const active = tab === 'register-phone' && confirmationResult === null;
    isPhoneEntryActiveRef.current = active;

    if (!active) {
      destroyRecaptcha();
      return;
    }

    let cancelled = false;
    ensureRecaptchaVerifier()
      .then((verifier) => {
        if (cancelled) {
          try {
            verifier.clear();
          } catch {
            // ignore
          }
          if (recaptchaVerifierRef.current === verifier) {
            recaptchaVerifierRef.current = null;
          }
          recaptchaHostRef.current?.replaceChildren();
        }
      })
      .catch(() => {
        // Error will be surfaced cleanly if user attempts to send OTP
      });

    return () => {
      cancelled = true;
      isPhoneEntryActiveRef.current = false;
      destroyRecaptcha();
    };
  }, [tab, confirmationResult]);

  const clearAlerts = () => {
    setErrorMsg('');
    setInfoMsg('');
    setProviderHelpNeeded(null);
    onClearNotice?.();
  };

  const requireOnlineForAuth = (): boolean => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setErrorMsg(
        'You are offline. Connect to the internet to sign in, verify your account, or register.'
      );
      return false;
    }
    return true;
  };

  const isCrossOriginIframe = (): boolean => {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  };

  const handleGoogleSignIn = async () => {
    clearAlerts();
    if (!requireOnlineForAuth()) return;
    const signal = startAuthSignal();
    const uiLang = language === 'ur' ? 'ur' : 'en';
    setLoading(true);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await runAuthOperation(
        () => signInWithPopup(auth, provider),
        {
          signal,
          timeoutMs: 45_000,
          retryOnNetworkFailure: false,
          timeoutMessage:
            uiLang === 'ur'
              ? 'Google سائن ان میں وقت زیادہ لگ گیا۔ انٹرنیٹ اور پاپ اپ سیٹنگ چیک کر کے دوبارہ کوشش کریں۔'
              : 'Google sign-in timed out. Check your internet connection and popup settings, then retry.',
        }
      );
      if (cred?.user) {
        await cred.user.getIdToken(true).catch(() => {});
        setLastSignedInUidHint(cred.user.uid, true);
      }
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      const code = getAuthErrorCode(err);
      const host = window.location.hostname || 'this domain';
      if (code === 'auth/popup-blocked') {
        if (!isCrossOriginIframe()) {
          try {
            const provider = new GoogleAuthProvider();
            provider.setCustomParameters({ prompt: 'select_account' });
            await runAuthOperation(() => signInWithRedirect(auth, provider), {
              signal,
              timeoutMs: 15_000,
              retryOnNetworkFailure: false,
            });
            return;
          } catch (redirectErr) {
            if (isAbortError(redirectErr)) return;
            setErrorMsg(
              formatAuthErrorMessage(redirectErr, {
                language: uiLang,
                projectId: activeFirebaseProjectId,
                host,
                context: 'google',
              })
            );
            return;
          }
        }
      }
      setErrorMsg(
        formatAuthErrorMessage(err, {
          language: uiLang,
          projectId: activeFirebaseProjectId,
          host,
          context: 'google',
        })
      );
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    clearAlerts();
    if (!requireOnlineForAuth()) return;
    const cleanEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }
    if (!password) {
      setErrorMsg('Please enter your WAQAS CHAT password.');
      return;
    }

    const signal = startAuthSignal();
    const uiLang = language === 'ur' ? 'ur' : 'en';
    setLoading(true);
    try {
      const guardRes = await withTimeout(
        fetch('/api/auth/login-guard', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: cleanEmail }),
        }),
        6000,
        'Server guard timed out.'
      ).catch(() => null);
      if (guardRes && guardRes.status === 429) {
        const guardData = await guardRes.json().catch(() => ({}));
        setErrorMsg(guardData.error || 'Too many login attempts. Please wait.');
        return;
      }

      const cred = await runAuthOperation(
        () => signInWithEmailAndPassword(auth, cleanEmail, password),
        {
          signal,
          timeoutMs: 18_000,
          maxRetries: 2,
          retryOnNetworkFailure: true,
          timeoutMessage:
            uiLang === 'ur'
              ? 'سائن ان میں وقت زیادہ لگ گیا۔ انٹرنیٹ چیک کر کے دوبارہ کوشش کریں۔'
              : 'Sign-in timed out. Check your internet connection and try again.',
        }
      );
      fetch('/api/auth/login-guard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: cleanEmail, success: true }),
      }).catch(() => {});

      if (!cred.user.emailVerified) {
        try {
          await runAuthOperation(
            () => sendEmailVerification(cred.user),
            {
              signal,
              timeoutMs: 12_000,
              retryOnNetworkFailure: false,
              timeoutMessage: 'Verification email request timed out.',
            }
          );
          setInfoMsg('Your email is not verified yet. A fresh verification link has been sent.');
        } catch {
          setInfoMsg(
            'Your email is not verified yet. Open the verification link sent earlier to your inbox/spam folder, or tap Resend Link.'
          );
        }
        setTab('register-email');
        setEmailRegStep('verify-email');
        return;
      }
      await cred.user.getIdToken(true).catch(() => {});
      setLastSignedInUidHint(cred.user.uid, true);
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      fetch('/api/auth/login-guard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: cleanEmail, failed: true }),
      }).catch(() => {});

      const code = getAuthErrorCode(err);
      if (code === 'auth/operation-not-allowed') {
        setProviderHelpNeeded('email');
      }
      setErrorMsg(
        formatAuthErrorMessage(err, {
          language: uiLang,
          projectId: activeFirebaseProjectId,
          host: window.location.hostname || 'this domain',
          context: 'login',
        })
      );
    } finally {
      setLoading(false);
    }
  };

  const handleEmailStepContinue = (e: React.FormEvent) => {
    e.preventDefault();
    clearAlerts();
    const cleanEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setErrorMsg('Please enter a valid Gmail or email address.');
      return;
    }
    setEmail(cleanEmail);
    setEmailRegStep('create-password');
  };

  const handleEmailRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    clearAlerts();
    if (!requireOnlineForAuth()) return;
    const cleanEmail = email.trim().toLowerCase();
    const strength = evaluatePasswordStrength(password);
    if (password.length < 8 || strength.score < 2) {
      setErrorMsg('WAQAS CHAT password must be at least 8 characters and include letters and numbers.');
      return;
    }
    if (password !== confirmPassword) {
      setErrorMsg('Passwords do not match.');
      return;
    }

    const signal = startAuthSignal();
    const uiLang = language === 'ur' ? 'ur' : 'en';
    setLoading(true);
    try {
      const cred = await runAuthOperation(
        () => createUserWithEmailAndPassword(auth, cleanEmail, password),
        {
          signal,
          timeoutMs: 18_000,
          // Never auto-retry account creation on network failure so duplicate requests cannot occur
          retryOnNetworkFailure: false,
          timeoutMessage:
            uiLang === 'ur'
              ? 'اکاؤنٹ بنانے میں وقت زیادہ لگ گیا۔ اپنا انٹرنیٹ چیک کریں اور دوبارہ کوشش کریں۔'
              : 'Account creation timed out. Check your internet connection and retry.',
        }
      );
      await runAuthOperation(
        () => sendEmailVerification(cred.user),
        {
          signal,
          timeoutMs: 12_000,
          retryOnNetworkFailure: false,
          timeoutMessage: 'Verification email request timed out.',
        }
      );
      setEmailRegStep('verify-email');
      setResendCooldown(60);
      setInfoMsg(`Verification link sent to ${cleanEmail}. Verify your email to activate your WAQAS CHAT account.`);
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      const code = getAuthErrorCode(err);
      if (code === 'auth/operation-not-allowed') {
        setProviderHelpNeeded('email');
      }
      setErrorMsg(
        formatAuthErrorMessage(err, {
          language: uiLang,
          projectId: activeFirebaseProjectId,
          host: window.location.hostname || 'this domain',
          context: 'register',
        })
      );
    } finally {
      setLoading(false);
    }
  };

  const handleResendVerification = async () => {
    if (!auth.currentUser || resendCooldown > 0) return;
    clearAlerts();
    if (!requireOnlineForAuth()) return;
    const signal = startAuthSignal();
    const uiLang = language === 'ur' ? 'ur' : 'en';
    setLoading(true);
    try {
      const currentUser = auth.currentUser;
      await runAuthOperation(
        () => sendEmailVerification(currentUser),
        {
          signal,
          timeoutMs: 12_000,
          retryOnNetworkFailure: false,
          timeoutMessage:
            uiLang === 'ur'
              ? 'تصدیقی ای میل دوبارہ بھیجنے میں وقت زیادہ لگ گیا۔'
              : 'Resend verification timed out.',
        }
      );
      setResendCooldown(60);
      setInfoMsg('Verification email resent. Check your inbox and spam folder.');
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      setErrorMsg(
        formatAuthErrorMessage(err, {
          language: uiLang,
          projectId: activeFirebaseProjectId,
          host: window.location.hostname || 'this domain',
          context: 'register',
        })
      );
    } finally {
      setLoading(false);
    }
  };

  const submitPasswordResetRequest = async (rawEmail: string) => {
    if (sendingResetRef.current || loading) return;
    clearAlerts();
    if (!requireOnlineForAuth()) return;

    const cleanEmail = rawEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setErrorMsg('Please enter a valid Gmail or email address.');
      return;
    }

    if (resetCooldown > 0) {
      setErrorMsg(`Please wait ${resetCooldown}s before requesting another password reset link.`);
      return;
    }

    const emailDomain = cleanEmail.split('@')[1] || 'unknown';
    const acceptedNotice = `Firebase Authentication accepted the password reset request for ${cleanEmail}. If an Email/Password account is registered with this address, delivery may take a few minutes—check your Inbox, Spam/Junk, and Promotions folders. (Google Sign-In and Mobile OTP accounts do not have a WAQAS CHAT password.)`;

    const signal = startAuthSignal();
    const uiLang = language === 'ur' ? 'ur' : 'en';
    sendingResetRef.current = true;
    setLoading(true);
    try {
      // Server-side cooldown & abuse protection (never reveals account existence)
      const guardRes = await withTimeout(
        fetch('/api/auth/password-reset-guard', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: cleanEmail, commit: false }),
        }),
        6000,
        'Reset guard timed out.'
      ).catch(() => null);
      if (guardRes && guardRes.status === 429) {
        const guardData = await guardRes.json().catch(() => ({}));
        if (typeof guardData.waitSec === 'number' && guardData.waitSec > 0) {
          setResetCooldown(guardData.waitSec);
        }
        setErrorMsg(
          guardData.error || 'Too many password reset requests. Please wait before trying again.'
        );
        return;
      }

      auth.languageCode = uiLang;
      const actionCodeSettings: ActionCodeSettings = {
        url: `${window.location.origin}/?passwordReset=done`,
        handleCodeInApp: false,
      };

      try {
        await runAuthOperation(
          () => sendPasswordResetEmail(auth, cleanEmail, actionCodeSettings),
          {
            signal,
            timeoutMs: 15_000,
            // Never auto-retry password reset emails on network failure so duplicate emails aren't sent
            retryOnNetworkFailure: false,
            timeoutMessage:
              uiLang === 'ur'
                ? 'پاس ورڈ ری سیٹ درخواست میں وقت زیادہ لگ گیا۔ اپنا انٹرنیٹ چیک کریں۔'
                : 'Password reset request timed out. Check your internet connection and retry.',
          }
        );
      } catch (innerErr: unknown) {
        if (isAbortError(innerErr)) throw innerErr;
        const innerCode = getAuthErrorCode(innerErr);
        if (
          innerCode === 'auth/unauthorized-continue-uri' ||
          innerCode === 'auth/invalid-continue-uri'
        ) {
          console.warn('[WAQAS AUTH] Password reset continueUrl unauthorized; retrying with default Firebase action URL', {
            code: innerCode,
            projectId: activeFirebaseProjectId,
            authDomain: auth.app.options.authDomain,
            origin: window.location.origin,
          });
          await runAuthOperation(
            () => sendPasswordResetEmail(auth, cleanEmail),
            {
              signal,
              timeoutMs: 15_000,
              retryOnNetworkFailure: false,
            }
          );
        } else {
          throw innerErr;
        }
      }

      // Record cooldown only after Firebase accepted the request
      await fetch('/api/auth/password-reset-guard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, commit: true }),
      }).catch(() => {});

      console.info('[WAQAS AUTH] Password reset request accepted by Firebase Authentication', {
        projectId: activeFirebaseProjectId,
        authDomain: auth.app.options.authDomain,
        emailDomain,
      });

      setResetAccepted(true);
      setResetCooldown(60);
      setInfoMsg(acceptedNotice);
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      const code = getAuthErrorCode(err);
      console.error('[WAQAS AUTH] Password reset request error', {
        code: code || 'unknown',
        projectId: activeFirebaseProjectId,
        authDomain: auth.app.options.authDomain,
        emailDomain,
      });

      if (code === 'auth/user-not-found') {
        // Never leak whether an email address belongs to a registered account
        await fetch('/api/auth/password-reset-guard', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: cleanEmail, commit: true }),
        }).catch(() => {});
        setResetAccepted(true);
        setResetCooldown(60);
        setInfoMsg(acceptedNotice);
      } else {
        if (code === 'auth/operation-not-allowed') {
          setProviderHelpNeeded('email');
        } else if (code === 'auth/too-many-requests') {
          setResetCooldown(60);
        }
        setErrorMsg(
          formatAuthErrorMessage(err, {
            language: uiLang,
            projectId: activeFirebaseProjectId,
            host: window.location.hostname || 'this domain',
            context: 'reset',
          })
        );
      }
    } finally {
      sendingResetRef.current = false;
      setLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitPasswordResetRequest(email);
  };

  const handleSendSmsOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sendingOtpRef.current || loading) return;
    clearAlerts();
    if (!requireOnlineForAuth()) return;
    const digits = phoneNumber.replace(/[^0-9]/g, '');
    if (digits.length < 7 || digits.length > 14) {
      setErrorMsg('Enter a valid mobile number without spaces.');
      return;
    }
    const e164 = `${countryCode}${digits.replace(/^0+/, '')}`;

    const signal = startAuthSignal();
    const uiLang = language === 'ur' ? 'ur' : 'en';
    sendingOtpRef.current = true;
    setLoading(true);
    try {
      const verifier = await withTimeout(
        ensureRecaptchaVerifier(),
        10_000,
        uiLang === 'ur'
          ? 'سکیورٹی تصدیق میں وقت زیادہ لگ گیا۔ دوبارہ کوشش کریں۔'
          : 'Security verification timed out. Check your connection and retry.'
      );
      const result = await runAuthOperation(
        () => signInWithPhoneNumber(auth, e164, verifier),
        {
          signal,
          timeoutMs: 18_000,
          // Never auto-retry SMS OTP dispatch on network failure so duplicate SMS messages aren't sent
          retryOnNetworkFailure: false,
          timeoutMessage:
            uiLang === 'ur'
              ? 'SMS OTP درخواست میں وقت زیادہ لگ گیا۔ اپنا انٹرنیٹ چیک کریں۔'
              : 'SMS OTP request timed out. Check your internet connection.',
        }
      );
      setConfirmationResult(result);
      setResendCooldown(60);
      setInfoMsg(`SMS verification code sent to ${e164}.`);
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      const code = getAuthErrorCode(err);
      const rawMsg = err instanceof Error ? err.message : '';
      if (code === 'auth/operation-not-allowed') {
        setProviderHelpNeeded('phone');
      }
      if (
        code === 'auth/captcha-check-failed' ||
        code === 'auth/missing-client-identifier' ||
        rawMsg.toLowerCase().includes('recaptcha')
      ) {
        setErrorMsg(
          uiLang === 'ur'
            ? 'سکیورٹی تصدیق (reCAPTCHA) ناکام ہوئی۔ براہِ کرم دوبارہ SMS کوڈ منگوائیں۔'
            : 'Security verification failed. Please retry sending the verification code.'
        );
      } else {
        setErrorMsg(
          formatAuthErrorMessage(err, {
            language: uiLang,
            projectId: activeFirebaseProjectId,
            host: window.location.hostname || 'this domain',
            context: 'phone',
          })
        );
      }
      destroyRecaptcha();
      // Re-arm a fresh verifier for immediate retry only if still on the phone entry screen
      if (isPhoneEntryActiveRef.current) {
        ensureRecaptchaVerifier().catch(() => {});
      }
    } finally {
      sendingOtpRef.current = false;
      setLoading(false);
    }
  };

  const handleVerifySmsOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmationResult) return;
    clearAlerts();
    if (!requireOnlineForAuth()) return;
    if (!/^[0-9]{6}$/.test(otpCode.trim())) {
      setErrorMsg('Enter the 6-digit SMS verification code.');
      return;
    }
    const signal = startAuthSignal();
    const uiLang = language === 'ur' ? 'ur' : 'en';
    setLoading(true);
    try {
      await runAuthOperation(
        () => confirmationResult.confirm(otpCode.trim()),
        {
          signal,
          timeoutMs: 15_000,
          maxRetries: 1,
          retryOnNetworkFailure: false,
          timeoutMessage:
            uiLang === 'ur'
              ? 'OTP تصدیق میں وقت زیادہ لگ گیا۔ اپنا انٹرنیٹ چیک کریں۔'
              : 'OTP verification timed out. Check your connection.',
        }
      );
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      setErrorMsg(
        formatAuthErrorMessage(err, {
          language: uiLang,
          projectId: activeFirebaseProjectId,
          host: window.location.hostname || 'this domain',
          context: 'phone',
        })
      );
    } finally {
      setLoading(false);
    }
  };

  const strength = evaluatePasswordStrength(password);

  return (
    <div className="min-h-screen bg-white dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 flex flex-col">
      {/* Clean top bar */}
      <header className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-emerald-600 flex items-center justify-center text-white font-display font-bold text-lg">
            W
          </div>
          <span className="font-display font-bold text-lg tracking-tight whitespace-nowrap">
            {t(language, 'appName')}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <PWAInstallButton compact />
          <button
            type="button"
            onClick={onToggleLanguage}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-800 hover:bg-emerald-50 dark:hover:bg-slate-800 transition-colors"
          >
            <Globe className="w-4 h-4 text-emerald-600" />
            <span>{language === 'en' ? 'اردو' : 'English'}</span>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label="Toggle theme"
            className="p-2 rounded-lg border border-slate-200 dark:border-slate-800 hover:bg-emerald-50 dark:hover:bg-slate-800 transition-colors"
          >
            {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4 text-emerald-400" />}
          </button>
        </div>
      </header>

      {/* Main split container */}
      <main className="flex-1 grid lg:grid-cols-2 max-w-6xl w-full mx-auto px-6 py-8 lg:py-12 gap-10 items-center">
        {/* Brand showcase */}
        <section className="space-y-6">
          <div className="space-y-3">
            <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
              {t(language, 'developer')} · {t(language, 'tagline')}
            </p>
            <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight [text-wrap:balance]">
              {t(language, 'appName')}
            </h1>
            <p className="text-base text-slate-600 dark:text-slate-300 max-w-lg leading-relaxed">
              {t(language, 'welcomeSubtitle')}
            </p>
          </div>

          <div className="overflow-hidden rounded-2xl border border-emerald-100 dark:border-emerald-900/40 bg-emerald-50/40 dark:bg-[#111B21]">
            <img
              src="/src/assets/images/waqas_chat_welcome_1797189977566.jpg"
              alt="WAQAS CHAT secure prism connection"
              referrerPolicy="no-referrer"
              className="w-full h-56 sm:h-64 object-cover"
            />
          </div>

          <div className="grid sm:grid-cols-3 gap-4 pt-2 text-xs text-slate-600 dark:text-slate-400">
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800">
              <p className="font-semibold text-slate-900 dark:text-slate-100 mb-1">ECDH + AES-GCM</p>
              <p>Browser-native end-to-end encryption for 1-to-1 text chats.</p>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800">
              <p className="font-semibold text-slate-900 dark:text-slate-100 mb-1">WebRTC Calling</p>
              <p>Live voice and video calls with mute, camera flip, and history.</p>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800">
              <p className="font-semibold text-slate-900 dark:text-slate-100 mb-1">Separate Identities</p>
              <p>Independent Email and Mobile accounts with zero unintended merges.</p>
            </div>
          </div>
        </section>

        {/* Auth Panel */}
        <section className="w-full max-w-md mx-auto rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-6 sm:p-8 space-y-5">
          {/* Segmented Mode Tabs */}
          <div className="grid grid-cols-3 gap-1 p-1 bg-emerald-50/70 dark:bg-[#0B141A] rounded-xl">
            <button
              type="button"
              onClick={() => {
                clearAlerts();
                setTab('login');
              }}
              className={`py-2 px-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                tab === 'login' || tab === 'forgot-password'
                  ? 'bg-white dark:bg-emerald-700 text-emerald-700 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {t(language, 'login')}
            </button>
            <button
              type="button"
              onClick={() => {
                clearAlerts();
                setTab('register-email');
              }}
              className={`py-2 px-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                tab === 'register-email'
                  ? 'bg-white dark:bg-emerald-700 text-emerald-700 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {t(language, 'emailMethod')}
            </button>
            <button
              type="button"
              onClick={() => {
                clearAlerts();
                setTab('register-phone');
              }}
              className={`py-2 px-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                tab === 'register-phone'
                  ? 'bg-white dark:bg-emerald-700 text-emerald-700 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {t(language, 'phoneMethod')}
            </button>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="space-y-1.5">
                <p>{errorMsg}</p>
                {errorMsg.includes('already exists') && (
                  <button
                    type="button"
                    onClick={() => {
                      clearAlerts();
                      setTab('login');
                    }}
                    className="underline font-semibold"
                  >
                    Switch to Sign In
                  </button>
                )}
              </div>
            </div>
          )}

          {infoMsg && (
            <div className="p-3 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 text-xs flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <p>{infoMsg}</p>
            </div>
          )}

          {providerHelpNeeded && (
            <div className="p-3 rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 text-xs space-y-1">
              <p className="font-semibold">Firebase Console Setup Required</p>
              <p>
                Enable <strong>{providerHelpNeeded === 'email' ? 'Email/Password' : 'Phone'}</strong> in{' '}
                Firebase Console ({activeFirebaseProjectId}) → Authentication → Sign-in method, or use Google Sign-In below immediately.
              </p>
            </div>
          )}

          {/* LOGIN FORM */}
          {tab === 'login' && (
            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                  Gmail / Email Address
                </label>
                <div className="relative">
                  <Mail className="w-4 h-4 text-slate-400 absolute top-3 left-3" />
                  <input
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@gmail.com"
                    className="w-full pl-10 pr-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                    WAQAS CHAT Password
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      clearAlerts();
                      setTab('forgot-password');
                    }}
                    className="text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:underline"
                  >
                    {t(language, 'forgotPassword')}
                  </button>
                </div>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute top-3 left-3" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter WAQAS CHAT password"
                    className="w-full pl-10 pr-10 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label="Toggle password visibility"
                    className="absolute top-2.5 right-2.5 p-1 text-slate-400 hover:text-slate-600"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2"
              >
                <span>{loading ? 'Signing in...' : t(language, 'login')}</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          )}

          {/* FORGOT PASSWORD */}
          {tab === 'forgot-password' && (
            <form onSubmit={handleForgotPassword} className="space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Enter your registered Gmail or email address. Firebase Authentication will send a secure password-reset link without ever sending your old password.
              </p>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                  Registered Email
                </label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (resetAccepted) setResetAccepted(false);
                  }}
                  placeholder="name@gmail.com"
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    clearAlerts();
                    setTab('login');
                  }}
                  className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-medium"
                >
                  Back
                </button>
                <button
                  type="submit"
                  disabled={loading || resetCooldown > 0}
                  className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold"
                >
                  {loading
                    ? 'Sending...'
                    : resetAccepted
                      ? resetCooldown > 0
                        ? `Resend in ${resetCooldown}s`
                        : 'Resend Reset Link'
                      : 'Send Reset Link'}
                </button>
              </div>
            </form>
          )}

          {/* GMAIL / EMAIL REGISTRATION */}
          {tab === 'register-email' && emailRegStep === 'enter-email' && (
            <form onSubmit={handleEmailStepContinue} className="space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Register with your email and create an independent WAQAS CHAT password. We never ask for or store your Gmail password.
              </p>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                  Gmail or Email Address
                </label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@gmail.com"
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
              <button
                type="submit"
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold flex items-center justify-center gap-2"
              >
                <span>Continue</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          )}

          {tab === 'register-email' && emailRegStep === 'create-password' && (
            <form onSubmit={handleEmailRegister} className="space-y-4">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>Email: {email}</span>
                <button
                  type="button"
                  onClick={() => setEmailRegStep('enter-email')}
                  className="text-emerald-600 hover:underline"
                >
                  Change
                </button>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                  Create WAQAS CHAT Password
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Minimum 8 characters"
                    className="w-full px-3 pr-10 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute top-2.5 right-2.5 p-1 text-slate-400"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {password && (
                  <div className="mt-2 space-y-1">
                    <div className="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all ${strength.color}`}
                        style={{ width: `${(strength.score / 4) * 100}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">{strength.label}</p>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                  Confirm WAQAS CHAT Password
                </label>
                <input
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold"
              >
                {loading ? 'Sending Verification...' : 'Verify Email & Create Account'}
              </button>
            </form>
          )}

          {tab === 'register-email' && emailRegStep === 'verify-email' && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 space-y-2">
                <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400 font-semibold text-sm">
                  <ShieldCheck className="w-5 h-5" />
                  <span>Verify Your Email Address</span>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  Click the verification link sent to <strong>{auth.currentUser?.email || email}</strong>. Your WAQAS CHAT profile will unlock immediately once verified.
                </p>
              </div>
              <button
                type="button"
                disabled={loading}
                onClick={async () => {
                  clearAlerts();
                  setLoading(true);
                  try {
                    await onRefreshVerification();
                  } catch (err) {
                    setErrorMsg(
                      err instanceof Error
                        ? err.message
                        : 'Your email is not verified yet. Please click the verification link in your email first.'
                    );
                  } finally {
                    setLoading(false);
                  }
                }}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-2"
              >
                <RefreshCw className="w-4 h-4" />
                <span>{loading ? 'Checking Verification...' : 'I Have Verified My Email'}</span>
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={resendCooldown > 0 || loading}
                  onClick={handleResendVerification}
                  className="flex-1 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium disabled:opacity-50"
                >
                  {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend Link'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    signOut(auth);
                    setEmailRegStep('enter-email');
                  }}
                  className="flex-1 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
                >
                  Use Different Email
                </button>
              </div>
            </div>
          )}

          {/* MOBILE NUMBER REGISTRATION */}
          {tab === 'register-phone' && !confirmationResult && (
            <form onSubmit={handleSendSmsOtp} className="space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Register an independent WAQAS CHAT account with your mobile number via Firebase SMS OTP.
              </p>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                  Country
                </label>
                <select
                  value={countryCode}
                  onChange={(e) => setCountryCode(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                >
                  {COUNTRY_CODES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                  Mobile Number
                </label>
                <div className="flex gap-2">
                  <span className="px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm tabular-nums">
                    {countryCode}
                  </span>
                  <div className="relative flex-1">
                    <Phone className="w-4 h-4 text-slate-400 absolute top-3 left-3" />
                    <input
                      type="tel"
                      required
                      value={phoneNumber}
                      onChange={(e) => setPhoneNumber(e.target.value)}
                      placeholder="3001234567"
                      className="w-full pl-10 pr-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                </div>
              </div>
              <div ref={recaptchaHostRef} className="min-h-[1px]" />
              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold"
              >
                {loading ? 'Sending SMS...' : 'Send SMS Verification Code'}
              </button>
            </form>
          )}

          {tab === 'register-phone' && confirmationResult && (
            <form onSubmit={handleVerifySmsOtp} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                  Enter 6-Digit SMS Code
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  placeholder="123456"
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-center text-lg tracking-widest tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold"
              >
                {loading ? 'Verifying...' : 'Verify OTP & Continue'}
              </button>
              <button
                type="button"
                disabled={resendCooldown > 0}
                onClick={() => {
                  clearAlerts();
                  setOtpCode('');
                  setConfirmationResult(null);
                }}
                className="w-full py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium disabled:opacity-50"
              >
                {resendCooldown > 0 ? `Resend available in ${resendCooldown}s` : 'Change Number / Resend'}
              </button>
            </form>
          )}

          {/* Divider + Google Sign-In */}
          <div className="relative py-1">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-slate-200 dark:border-slate-800" />
            </div>
            <div className="relative flex justify-center text-xs">
              <span className="px-2 bg-white dark:bg-[#111B21] text-slate-400">or</span>
            </div>
          </div>

          <button
            type="button"
            disabled={loading}
            onClick={handleGoogleSignIn}
            className="w-full py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50/50 dark:hover:bg-slate-800 text-sm font-medium transition-colors flex items-center justify-center gap-2.5"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
              />
              <path
                fill="#34A853"
                d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
              />
              <path
                fill="#FBBC05"
                d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
              />
              <path
                fill="#EA4335"
                d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
              />
            </svg>
            <span>{t(language, 'googleMethod')}</span>
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => {
              clearAlerts();
              setShowLinkModal(true);
            }}
            className="w-full py-2.5 px-4 rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/50 dark:bg-emerald-950/20 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 text-xs font-semibold transition-colors flex items-center justify-center gap-2"
          >
            <QrCode className="w-4 h-4" />
            <span>{t(language, 'linkExistingAccount')}</span>
          </button>
        </section>
      </main>

      {showLinkModal && (
        <LinkExistingAccountModal
          language={language}
          onClose={() => setShowLinkModal(false)}
          onApprovedReauthHint={(emailHint) => {
            setShowLinkModal(false);
            setTab('login');
            const isMaskedHint = emailHint.includes('*');
            if (!email && emailHint.includes('@') && !isMaskedHint) {
              setEmail(emailHint);
            }
            const accountLabel = emailHint
              ? emailHint
              : language === 'ur'
                ? 'اپنے اکاؤنٹ'
                : 'your account';
            setInfoMsg(
              language === 'ur'
                ? `مرکزی فون سے منظوری مل گئی! اس ڈیوائس پر مکمل لاگ ان کے لیے ${accountLabel} کا مکمل ای میل/پاس ورڈ، Google یا Phone سائن ان استعمال کریں۔`
                : `Main device approved linking! Enter the full email and password for ${accountLabel} (or sign in with Google/Phone) to complete verified session activation on this device.`
            );
          }}
        />
      )}

      <OfflineIndicator />
    </div>
  );
};
