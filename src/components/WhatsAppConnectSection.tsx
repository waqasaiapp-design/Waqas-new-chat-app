import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  Link2,
  Loader2,
  MessageCircle,
  RefreshCw,
  ShieldCheck,
  Unlink,
} from 'lucide-react';
import type { Language } from '../types/chat';
import type {
  WhatsAppConfigStatus,
  WhatsAppGatewayRegistration,
} from '../types/whatsapp';
import {
  connectWhatsAppBusiness,
  disconnectWhatsAppBusiness,
  fetchGatewayRegistration,
  fetchWhatsAppStatus,
  saveGatewayRegistration,
} from '../lib/whatsappService';
import {
  loadPersonalQuickSendEnabled,
  savePersonalQuickSendEnabled,
} from '../lib/whatsappUtils';

interface WhatsAppConnectSectionProps {
  myUid: string;
  language: Language;
  onStatusChanged?: (status: WhatsAppConfigStatus) => void;
}

export const WhatsAppConnectSection: React.FC<WhatsAppConnectSectionProps> = ({
  myUid,
  language,
  onStatusChanged,
}) => {
  const isUr = language === 'ur';
  const [status, setStatus] = useState<WhatsAppConfigStatus | null>(null);
  const [registration, setRegistration] = useState<WhatsAppGatewayRegistration | null>(null);
  const [routingCodeInput, setRoutingCodeInput] = useState('');
  const [ownPhoneInput, setOwnPhoneInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [savingReg, setSavingReg] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [personalEnabled, setPersonalEnabled] = useState(() =>
    loadPersonalQuickSendEnabled(myUid)
  );

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [next, reg] = await Promise.all([
        fetchWhatsAppStatus(),
        fetchGatewayRegistration().catch(() => null),
      ]);
      setStatus(next);
      onStatusChanged?.(next);
      if (reg) {
        setRegistration(reg);
        setRoutingCodeInput(reg.routingCode);
        setOwnPhoneInput(reg.ownWhatsAppPhone || '');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to check WhatsApp status.');
    } finally {
      setLoading(false);
    }
  }, [onStatusChanged]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const webhookUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}${status?.webhookCallbackPath || '/api/whatsapp/webhook'}`
      : status?.webhookCallbackPath || '/api/whatsapp/webhook';

  const handleCopyText = async (val: string, kind: 'webhook' | 'invite') => {
    try {
      await navigator.clipboard.writeText(val);
      if (kind === 'webhook') {
        setCopiedWebhook(true);
        window.setTimeout(() => setCopiedWebhook(false), 2000);
      } else {
        setCopiedInvite(true);
        window.setTimeout(() => setCopiedInvite(false), 2000);
      }
    } catch {
      setError(isUr ? 'لنک کاپی نہیں ہو سکا۔' : 'Could not copy link.');
    }
  };

  const handleSaveRegistration = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingReg(true);
    setError('');
    setSuccess('');
    try {
      const res = await saveGatewayRegistration({
        routingCode: routingCodeInput,
        ownWhatsAppPhone: ownPhoneInput,
      });
      if (!res.ok || !res.registration) {
        setError(res.error || 'Could not save gateway routing code.');
        return;
      }
      setRegistration(res.registration);
      setRoutingCodeInput(res.registration.routingCode);
      setOwnPhoneInput(res.registration.ownWhatsAppPhone || '');
      setSuccess(
        isUr
          ? `آپ کا Routing Code (${res.registration.routingCode}) محفوظ ہو گیا۔ WhatsApp-only دوست اس کوڈ سے آپ کو پیغام بھیج سکتے ہیں۔`
          : `Saved routing code ${res.registration.routingCode}. WhatsApp-only friends can use it to message your WAQAS CHAT account.`
      );
    } finally {
      setSavingReg(false);
    }
  };

  const handleConnect = async () => {
    setBusy(true);
    setError('');
    setSuccess('');
    try {
      const res = await connectWhatsAppBusiness();
      if (!res.ok) {
        setError(res.error || 'Meta WhatsApp Business API connection failed.');
        return;
      }
      if (res.status) {
        setStatus(res.status);
        onStatusChanged?.(res.status);
      }
      setSuccess(
        isUr
          ? 'آفیشل WhatsApp Business Cloud API کی تصدیق کامیاب ہو گئی۔'
          : 'Official WhatsApp Business Cloud API verified and connected.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connection failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError('');
    setSuccess('');
    try {
      const res = await disconnectWhatsAppBusiness();
      if (!res.ok) {
        setError(res.error || 'Could not disconnect.');
        return;
      }
      if (res.status) {
        setStatus(res.status);
        onStatusChanged?.(res.status);
      }
      setSuccess(
        isUr
          ? 'WhatsApp Business گیٹ وے سیشن منقطع کر دیا گیا۔'
          : 'Disconnected Business API gateway session.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Disconnect failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePersonal = (enabled: boolean) => {
    setPersonalEnabled(enabled);
    savePersonalQuickSendEnabled(myUid, enabled);
  };

  const envItems = [
    { key: 'WHATSAPP_ACCESS_TOKEN', ok: Boolean(status?.accessTokenConfigured) },
    { key: 'WHATSAPP_PHONE_NUMBER_ID', ok: Boolean(status?.phoneNumberIdConfigured) },
    { key: 'WHATSAPP_BUSINESS_ACCOUNT_ID', ok: Boolean(status?.businessAccountIdConfigured) },
    { key: 'WHATSAPP_VERIFY_TOKEN', ok: Boolean(status?.webhookVerifyConfigured) },
    { key: 'WHATSAPP_APP_SECRET', ok: Boolean(status?.webhookSecretConfigured) },
    { key: 'WHATSAPP_GATEWAY_NUMBER', ok: Boolean(status?.gatewayNumber) },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-[#00A884] text-white flex items-center justify-center">
            <MessageCircle className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-semibold text-sm">
              {isUr
                ? 'Cross-App Messaging Gateway (WhatsApp ↔ WAQAS CHAT)'
                : 'Cross-App Messaging Gateway (WhatsApp ↔ WAQAS CHAT)'}
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {isUr
                ? 'صرف Meta آفیشل Business Cloud API — کوئی غير سرکاری آٹومیشن نہیں'
                : 'Official Meta Business Cloud API only · No personal-number scraping or workarounds'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadStatus()}
            disabled={loading}
            className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
            title="Refresh status"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Honest Platform Rules Notice */}
      <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/60 flex items-start gap-2.5 text-xs text-emerald-900 dark:text-emerald-200">
        <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-[#00A884]" />
        <span>
          {isUr
            ? 'آفیشل اصول: عام ذاتی WhatsApp اکاؤنٹ کو براہِ راست WAQAS CHAT سے جوڑا نہیں جا سکتا۔ دو طرفہ (WhatsApp-only ↔ WAQAS CHAT-only) بات چیت کے لیے Meta سے رجسٹرڈ ایک Business Cloud API گیٹ وے نمبر اور آپ کا منفرد Routing Code استعمال ہوتا ہے۔'
            : 'Official policy: An ordinary personal WhatsApp account cannot be connected directly. True two-way WhatsApp-only ↔ WAQAS CHAT-only messaging works via one Meta-registered Business Cloud API gateway number + your unique routing code.'}
        </span>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-200 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {success && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-200 flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{success}</span>
        </div>
      )}

      {/* My Personal Gateway Routing Code (keeps private phone numbers hidden!) */}
      <form
        onSubmit={handleSaveRegistration}
        className="rounded-xl border border-emerald-200 dark:border-emerald-900/50 bg-white dark:bg-[#0B141A] p-4 space-y-3"
      >
        <div className="flex items-center gap-2">
          <Link2 className="w-4 h-4 text-[#00A884]" />
          <p className="text-xs font-semibold">
            {isUr
              ? 'میرا WAQAS CHAT Routing Code (دو طرفہ پیغام رسانی کے لیے)'
              : 'My Gateway Routing Code (For WhatsApp-Only Contacts)'}
          </p>
        </div>
        <p className="text-[11px] text-slate-500 dark:text-slate-400">
          {isUr
            ? `کوئی بھی شخص جس کے پاس صرف WhatsApp ہو، گیٹ وے نمبر پر "START ${routingCodeInput || 'WC-CODE'}" بھیج کر براہِ راست آپ کو پیغام بھیج سکتا ہے۔ آپ کا ذاتی نمبر ظاہر نہیں ہوتا۔`
            : `Anyone with only WhatsApp can message "START ${routingCodeInput || 'WC-CODE'}" to the gateway number to reach your WAQAS CHAT inbox directly without exposing your private phone number.`}
        </p>

        <div className="grid sm:grid-cols-2 gap-3 text-xs">
          <div>
            <label className="block text-[11px] font-medium mb-1">
              {isUr ? 'Routing Code (منفرد)' : 'Unique Routing Code'}
            </label>
            <input
              type="text"
              dir="ltr"
              value={routingCodeInput}
              onChange={(e) => setRoutingCodeInput(e.target.value.toUpperCase())}
              placeholder="WC-AHMED"
              className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111B21] font-mono"
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium mb-1">
              {isUr
                ? 'اپنا WhatsApp نمبر (اختیاری و پرائیویٹ)'
                : 'Optional Private WhatsApp Number'}
            </label>
            <input
              type="tel"
              dir="ltr"
              value={ownPhoneInput}
              onChange={(e) => setOwnPhoneInput(e.target.value)}
              placeholder="+92 300 1234567"
              className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111B21] font-mono"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={savingReg}
            className="px-4 py-2 rounded-lg bg-[#00A884] hover:bg-[#008f72] text-white text-xs font-semibold flex items-center gap-1.5"
          >
            {savingReg && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{isUr ? 'Routing Code محفوظ کریں' : 'Save Routing Code'}</span>
          </button>

          {registration?.inviteLink && (
            <button
              type="button"
              onClick={() => void handleCopyText(registration.inviteLink!, 'invite')}
              className="px-3 py-2 rounded-lg border border-[#00A884] text-[#00A884] text-xs font-semibold flex items-center gap-1.5"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>
                {copiedInvite
                  ? isUr
                    ? 'لنک کاپی ہوا'
                    : 'Invite Copied'
                  : isUr
                    ? 'WhatsApp Invite لنک کاپی کریں'
                    : 'Copy WhatsApp Invite Link'}
              </span>
            </button>
          )}
        </div>

        {!registration?.gatewayNumber && (
          <p className="text-[11px] text-amber-700 dark:text-amber-300">
            {isUr
              ? 'جب سرور پر WHATSAPP_GATEWAY_NUMBER سیٹ ہوگا تو آپ کو شیئر کرنے کے لیے ڈائریکٹ wa.me Invite لنک یہاں مل جائے گا۔'
              : 'Once WHATSAPP_GATEWAY_NUMBER is set on the server, a direct clickable wa.me invite link will appear here.'}
          </p>
        )}
      </form>

      {/* Personal Quick Send toggle */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 flex items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold">
            {isUr
              ? 'ذاتی WhatsApp (Quick Send & Share)'
              : 'Personal WhatsApp (Quick Send & Media Share)'}
          </p>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {isUr
              ? 'Meta API کے بغیر wa.me لنکس اور ڈیوائس شیئرنگ استعمال کریں۔'
              : 'Ready immediately via wa.me links & OS share sheet without Meta credentials.'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => handleTogglePersonal(!personalEnabled)}
          className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold shrink-0 ${
            personalEnabled
              ? 'bg-emerald-600 text-white'
              : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
          }`}
        >
          {personalEnabled ? (isUr ? 'فعال' : 'Enabled') : isUr ? 'بند' : 'Disabled'}
        </button>
      </div>

      {/* Official Meta Business Cloud API Setup Checklist */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-xs font-semibold">
              {isUr
                ? 'Meta WhatsApp Business Cloud API (دو طرفہ سرور گیٹ وے)'
                : 'Meta WhatsApp Business Cloud API (Server Gateway)'}
            </p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {loading
                ? isUr
                  ? 'حالت چیک کی جا رہی ہے...'
                  : 'Checking server configuration...'
                : status?.connected
                  ? `${isUr ? 'منسلک' : 'Connected'}${
                      status.businessProfile?.displayPhoneNumber
                        ? ` · ${status.businessProfile.displayPhoneNumber}`
                        : ''
                    }${
                      status.businessProfile?.verifiedName
                        ? ` (${status.businessProfile.verifiedName})`
                        : ''
                    }`
                  : status?.configured
                    ? isUr
                      ? 'سرور credentials موجود ہیں، تصدیق باقی ہے۔'
                      : 'Server credentials detected — click Connect & Verify.'
                    : isUr
                      ? 'غیر منسلک — Meta credentials ابھی سرور پر سیٹ نہیں ہیں۔'
                      : 'Not Connected — Meta credentials are not configured on the server yet.'}
            </p>
          </div>
          <span
            className={`px-2.5 py-1 rounded-full text-[10px] font-semibold ${
              status?.connected
                ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300'
                : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
            }`}
          >
            {status?.connected
              ? isUr
                ? 'منسلک'
                : 'Connected'
              : status?.configured
                ? isUr
                  ? 'تیار'
                  : 'Needs Verification'
                : isUr
                  ? 'سیٹ اپ درکار'
                  : 'Setup Required'}
          </span>
        </div>

        <div className="grid sm:grid-cols-2 gap-1.5">
          {envItems.map((item) => (
            <div
              key={item.key}
              className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800 text-[11px]"
            >
              <span className="font-mono truncate">{item.key}</span>
              <span
                className={`font-semibold shrink-0 ms-2 ${
                  item.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'
                }`}
              >
                {item.ok ? 'Set' : 'Missing'}
              </span>
            </div>
          ))}
        </div>

        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
            Meta Webhook Callback URL:
          </p>
          <div className="flex items-center gap-2">
            <input
              type="text"
              readOnly
              dir="ltr"
              value={webhookUrl}
              className="flex-1 px-3 py-2 rounded-lg bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800 text-[11px] font-mono"
            />
            <button
              type="button"
              onClick={() => void handleCopyText(webhookUrl, 'webhook')}
              className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs flex items-center gap-1 shrink-0"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copiedWebhook ? (isUr ? 'کاپی ہوا' : 'Copied') : isUr ? 'کاپی' : 'Copy'}</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {!status?.connected ? (
            <button
              type="button"
              disabled={busy || !status?.configured}
              onClick={handleConnect}
              className="px-4 py-2 rounded-xl bg-[#00A884] hover:bg-[#008f72] disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-2"
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <MessageCircle className="w-4 h-4" />}
              <span>{isUr ? 'تصدیق اور کنیکٹ کریں' : 'Connect & Verify Business API'}</span>
            </button>
          ) : status.isAuthorizedOwner ? (
            <button
              type="button"
              disabled={busy}
              onClick={handleDisconnect}
              className="px-4 py-2 rounded-xl border border-rose-300 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-xs font-semibold flex items-center gap-2"
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Unlink className="w-4 h-4" />}
              <span>{isUr ? 'ڈسکنیکٹ کریں' : 'Disconnect Business API'}</span>
            </button>
          ) : null}
        </div>

        {status?.storageNotice && (
          <p className="text-[11px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-800 pt-2.5">
            {status.storageNotice}
          </p>
        )}
      </div>
    </div>
  );
};
