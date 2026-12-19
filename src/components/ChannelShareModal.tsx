import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, Download, Share2, X } from 'lucide-react';
import { buildChannelShareUrl } from '../lib/channelUtils';
import { Language } from '../types/chat';

interface ChannelShareModalProps {
  channelName: string;
  inviteCode: string;
  visibility: 'public' | 'private';
  language: Language;
  onClose: () => void;
}

export const ChannelShareModal: React.FC<ChannelShareModalProps> = ({
  channelName,
  inviteCode,
  visibility,
  language,
  onClose,
}) => {
  const isUr = language === 'ur';
  const shareUrl = buildChannelShareUrl(inviteCode);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(shareUrl, {
      width: 280,
      margin: 2,
      color: { dark: '#0B141A', light: '#FFFFFF' },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [shareUrl]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleShare = async () => {
    if (navigator.share) {
      try {
        await navigator.share({
          title: `${channelName} — WAQAS CHANNELS`,
          text: isUr
            ? `WAQAS CHAT پر "${channelName}" چینل کو فالو کریں`
            : `Follow "${channelName}" on WAQAS CHAT`,
          url: shareUrl,
        });
        return;
      } catch {
        // user cancelled
      }
    }
    handleCopy();
  };

  const handleDownloadQr = () => {
    if (!qrDataUrl) return;
    const a = document.createElement('a');
    a.href = qrDataUrl;
    a.download = `${channelName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'channel'}-qr.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-sm rounded-3xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="font-display font-bold text-base text-slate-900 dark:text-white">
              {isUr ? 'چینل شیئر کریں' : 'Share Channel'}
            </h3>
            <p className="text-[11px] text-slate-500 truncate">
              {channelName} · {visibility === 'private' ? (isUr ? 'پرائیویٹ لنک' : 'Private invite') : (isUr ? 'پبلک لنک' : 'Public link')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-col items-center gap-3 p-4 rounded-2xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800">
          {qrDataUrl ? (
            <img
              src={qrDataUrl}
              alt={`${channelName} QR code`}
              className="w-48 h-48 rounded-2xl bg-white p-2 border border-slate-200"
            />
          ) : (
            <div className="w-48 h-48 rounded-2xl bg-slate-200 dark:bg-slate-800 animate-pulse" />
          )}
          <p className="text-[11px] text-slate-500 text-center">
            {isUr
              ? 'اس QR کوڈ کو اسکین کر کے چینل کھولیں'
              : 'Scan this QR code in WAQAS CHAT or any camera to open this channel'}
          </p>
        </div>

        <div className="space-y-1.5">
          <label className="text-[11px] font-medium text-slate-500">
            {isUr ? 'شیئر ایبل چینل لنک' : 'Shareable channel link'}
          </label>
          <div className="flex items-center gap-2">
            <input
              type="text"
              readOnly
              value={shareUrl}
              className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs font-mono"
            />
            <button
              type="button"
              onClick={handleCopy}
              className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1 shrink-0"
            >
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? (isUr ? 'کاپی' : 'Copied') : (isUr ? 'کاپی' : 'Copy')}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={handleDownloadQr}
            disabled={!qrDataUrl}
            className="py-2.5 px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{isUr ? 'QR محفوظ کریں' : 'Save QR'}</span>
          </button>
          <button
            type="button"
            onClick={handleShare}
            className="py-2.5 px-3 rounded-xl bg-[#00A884] hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
          >
            <Share2 className="w-3.5 h-3.5" />
            <span>{isUr ? 'شیئر کریں' : 'Share'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
