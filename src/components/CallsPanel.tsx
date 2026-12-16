import React, { useEffect, useState } from 'react';
import { Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Video } from 'lucide-react';
import { t } from '../i18n/translations';
import { getMyProfile, subscribeCallHistory } from '../lib/chatService';
import { loadCachedCalls, loadCachedPeerProfiles, saveCachedCalls } from '../lib/offlineStore';
import { CallRecord, Language, UserProfile } from '../types/chat';

interface CallsPanelProps {
  myProfile: UserProfile;
  language: Language;
  onRedial: (peer: UserProfile, type: 'voice' | 'video') => void;
}

export const CallsPanel: React.FC<CallsPanelProps> = ({ myProfile, language, onRedial }) => {
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [filter, setFilter] = useState<'all' | 'missed' | 'voice' | 'video'>('all');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    loadCachedCalls(myProfile.uid).then((cached) => {
      if (active && cached.length > 0) {
        setCalls((prev) => (prev.length > 0 ? prev : cached));
      }
    });
    const unsub = subscribeCallHistory(myProfile.uid, (fresh) => {
      if (!active) return;
      setCalls(fresh);
      saveCachedCalls(myProfile.uid, fresh).catch(() => {});
    });
    return () => {
      active = false;
      unsub();
    };
  }, [myProfile.uid]);

  const filtered = calls.filter((c) => {
    if (filter === 'missed') return c.status === 'missed' || c.status === 'rejected';
    if (filter === 'voice') return c.type === 'voice';
    if (filter === 'video') return c.type === 'video';
    return true;
  });

  const handleRedial = async (call: CallRecord) => {
    setNotice('');
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setNotice('Internet connection required to start an online voice or video call. You can use Nearby Chat offline.');
      return;
    }
    const peerUid = call.callerId === myProfile.uid ? call.calleeId : call.callerId;
    let peer: UserProfile | null = null;
    try {
      peer = await getMyProfile(peerUid);
    } catch {
      peer = null;
    }
    if (!peer) {
      const cachedPeers = await loadCachedPeerProfiles();
      peer = cachedPeers[peerUid] || null;
    }
    if (peer) {
      onRedial(peer, call.type);
    } else {
      setNotice('Could not reach recipient profile right now.');
    }
  };

  const formatTime = (ts: unknown) => {
    let d: Date;
    if (typeof ts === 'number') {
      d = new Date(ts);
    } else if (typeof (ts as { toMillis?: () => number })?.toMillis === 'function') {
      d = new Date((ts as { toMillis: () => number }).toMillis());
    } else if (typeof (ts as { toDate?: () => Date })?.toDate === 'function') {
      d = (ts as { toDate: () => Date }).toDate();
    } else if (typeof ts === 'string' && ts) {
      const parsed = new Date(ts);
      d = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
    } else {
      d = new Date();
    }
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  return (
    <div className="flex-1 overflow-y-auto p-6 max-w-3xl mx-auto w-full space-y-5">
      {notice && (
        <div className="p-3 rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-800 dark:text-amber-300">
          {notice}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-display text-xl font-bold">{t(language, 'recentCalls')}</h2>
        <div className="flex items-center gap-1 p-1 rounded-xl bg-emerald-50/70 dark:bg-[#111B21]">
          {(['all', 'missed', 'voice', 'video'] as const).map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium capitalize ${
                filter === f
                  ? 'bg-white dark:bg-emerald-700 text-emerald-700 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {f === 'all'
                ? t(language, 'allFilter')
                : f === 'missed'
                  ? t(language, 'missedCalls')
                  : f === 'voice'
                    ? t(language, 'voiceCalls')
                    : t(language, 'videoCalls')}
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="p-8 rounded-2xl border border-slate-200 dark:border-slate-800 text-center text-sm text-slate-500">
          No call records yet. Start a voice or video call from any chat or contact.
        </div>
      ) : (
        <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-2xl bg-white dark:bg-[#111B21]">
          {filtered.map((call) => {
            const outgoing = call.callerId === myProfile.uid;
            const peerName = outgoing ? call.calleeName : call.callerName;
            const missed = call.status === 'missed' || call.status === 'rejected';
            return (
              <div key={call.callId} className="p-4 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center shrink-0">
                    {peerName.slice(0, 1).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <p className={`text-sm font-semibold truncate ${missed ? 'text-rose-600 dark:text-rose-400' : ''}`}>
                      {peerName}
                    </p>
                    <div className="flex items-center gap-1.5 text-xs text-slate-500 tabular-nums">
                      {missed ? (
                        <PhoneMissed className="w-3.5 h-3.5 text-rose-500" />
                      ) : outgoing ? (
                        <PhoneOutgoing className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <PhoneIncoming className="w-3.5 h-3.5 text-emerald-600" />
                      )}
                      <span>{call.status}</span>
                      <span>·</span>
                      <span>{formatTime(call.startedAt)}</span>
                      {call.durationSec > 0 && (
                        <>
                          <span>·</span>
                          <span>{call.durationSec}s</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleRedial(call)}
                  className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100"
                  title="Call again"
                >
                  {call.type === 'video' ? <Video className="w-4 h-4" /> : <Phone className="w-4 h-4" />}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
