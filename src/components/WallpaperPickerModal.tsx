import React, { useState } from 'react';
import { Check, Palette, X } from 'lucide-react';
import {
  buildDoodleDataUri,
  CHAT_WALLPAPERS,
  getSavedChatWallpaperId,
  saveChatWallpaperId,
} from '../lib/chatWallpaper';
import { ThemeMode } from '../types/chat';

interface WallpaperPickerModalProps {
  uid: string;
  convId?: string;
  convTitle?: string;
  theme?: ThemeMode;
  onClose: () => void;
}

export const WallpaperPickerModal: React.FC<WallpaperPickerModalProps> = ({
  uid,
  convId,
  convTitle,
  theme = 'light',
  onClose,
}) => {
  const [selectedId, setSelectedId] = useState<string>(() =>
    getSavedChatWallpaperId(uid, convId)
  );
  const [applyAll, setApplyAll] = useState<boolean>(!convId);

  const handleSave = () => {
    if (convId && !applyAll) {
      saveChatWallpaperId(uid, selectedId, convId);
    } else {
      saveChatWallpaperId(uid, selectedId);
      if (convId) {
        try {
          window.localStorage.removeItem(`waqas_wallpaper_${uid}_conv_${convId}`);
          window.dispatchEvent(
            new CustomEvent('waqas:wallpaper-changed', {
              detail: { uid, convId, wallpaperId: selectedId },
            })
          );
        } catch {
          // ignore
        }
      }
    }
    onClose();
  };

  const isDark =
    theme === 'dark' || document.documentElement.classList.contains('dark');

  return (
    <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Palette className="w-5 h-5 text-[#00A884]" />
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                Chat Wallpaper
              </h3>
              {convTitle && (
                <p className="text-[11px] text-slate-500 truncate max-w-[230px]">
                  {convTitle}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500"
            aria-label="Close wallpaper picker"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {CHAT_WALLPAPERS.map((wp) => {
              const active = wp.id === selectedId;
              const bg = isDark ? wp.darkBg : wp.lightBg;
              const stroke = isDark ? wp.doodleStrokeDark : wp.doodleStrokeLight;
              const doodle = wp.hasDoodle ? buildDoodleDataUri(stroke, isDark ? 0.35 : 0.42) : 'none';
              return (
                <button
                  key={wp.id}
                  type="button"
                  onClick={() => setSelectedId(wp.id)}
                  className={`relative rounded-xl overflow-hidden border-2 text-left transition-all ${
                    active
                      ? 'border-[#00A884] ring-2 ring-[#00A884]/25'
                      : 'border-slate-200 dark:border-slate-700 hover:border-slate-300'
                  }`}
                >
                  <div
                    className="h-24 p-2 flex flex-col justify-between"
                    style={{
                      backgroundColor: bg,
                      backgroundImage: doodle,
                      backgroundSize: '140px 140px',
                    }}
                  >
                    <div className="self-start px-2 py-1 rounded-md bg-white dark:bg-[#202C33] text-[9px] text-slate-800 dark:text-slate-100 shadow-xs">
                      Salam!
                    </div>
                    <div className="self-end px-2 py-1 rounded-md bg-[#D9FDD3] dark:bg-[#005C4B] text-[9px] text-slate-900 dark:text-white shadow-xs">
                      Walaikum Salam
                    </div>
                  </div>
                  <div className="px-2 py-1.5 bg-white dark:bg-[#182229] flex items-center justify-between gap-1">
                    <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
                      {wp.label}
                    </span>
                    {active && (
                      <span className="w-4 h-4 rounded-full bg-[#00A884] text-white flex items-center justify-center shrink-0">
                        <Check className="w-2.5 h-2.5" />
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {convId && (
            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={applyAll}
                onChange={(e) => setApplyAll(e.target.checked)}
                className="rounded border-slate-300 text-[#00A884] focus:ring-[#00A884]"
              />
              <span>Apply to all WAQAS CHAT conversations</span>
            </label>
          )}

          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="flex-1 py-2.5 rounded-xl bg-[#00A884] hover:bg-[#009675] text-white text-xs font-semibold"
            >
              Set Wallpaper
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
