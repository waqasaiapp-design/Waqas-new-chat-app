import React, { useState } from 'react';
import {
  Captions,
  CheckCircle2,
  Hand,
  Headphones,
  Languages,
  Monitor,
  Moon,
  PlayCircle,
  RotateCcw,
  Sun,
  Trash2,
} from 'lucide-react';
import { Language, ThemeMode } from '../types/chat';
import {
  AudioChannelMode,
  VideoFitMode,
  VideoOrientationPref,
  VideoPlayerSettings,
} from '../types/videoPlayer';
import { getDefaultVideoPlayerSettings } from '../lib/videoLibraryStore';

interface VideoPlayerSettingsPanelProps {
  settings: VideoPlayerSettings;
  language: Language;
  theme: ThemeMode;
  historyCount: number;
  onChange: (next: VideoPlayerSettings) => void;
  onThemeChange: (next: ThemeMode) => void;
  onLanguageChange: (next: Language) => void;
  onClearHistory: () => Promise<void>;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

export const VideoPlayerSettingsPanel: React.FC<VideoPlayerSettingsPanelProps> = ({
  settings,
  language,
  theme,
  historyCount,
  onChange,
  onThemeChange,
  onLanguageChange,
  onClearHistory,
}) => {
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [feedback, setFeedback] = useState('');

  const updateField = <K extends keyof VideoPlayerSettings>(
    key: K,
    val: VideoPlayerSettings[K]
  ) => {
    onChange({ ...settings, [key]: val });
  };

  const updateSub = <K extends keyof VideoPlayerSettings['subtitleSettings']>(
    key: K,
    val: VideoPlayerSettings['subtitleSettings'][K]
  ) => {
    onChange({
      ...settings,
      subtitleSettings: { ...settings.subtitleSettings, [key]: val },
    });
  };

  const updateAudio = <K extends keyof VideoPlayerSettings['audioSettings']>(
    key: K,
    val: VideoPlayerSettings['audioSettings'][K]
  ) => {
    onChange({
      ...settings,
      audioSettings: { ...settings.audioSettings, [key]: val },
    });
  };

  const handleConfirmClearHistory = async () => {
    setClearing(true);
    try {
      await onClearHistory();
      setConfirmClear(false);
      setFeedback('Video playback history cleared.');
      window.setTimeout(() => setFeedback(''), 3000);
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-5 pb-8">
      {feedback && (
        <div className="flex items-center gap-2 px-4 py-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs font-medium text-emerald-800 dark:text-emerald-200">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}

      {/* Playback Behavior */}
      <section className="rounded-2xl border border-emerald-100 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 sm:p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
            <PlayCircle className="w-4 h-4 text-emerald-600" />
            <span>Playback Preferences</span>
          </h3>
          <button
            type="button"
            onClick={() => {
              onChange(getDefaultVideoPlayerSettings());
              setFeedback('Reset player preferences to defaults.');
              window.setTimeout(() => setFeedback(''), 3000);
            }}
            className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline flex items-center gap-1"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset defaults</span>
          </button>
        </div>

        <div className="grid sm:grid-cols-2 gap-4 text-xs">
          <div className="space-y-1.5">
            <label className="block font-semibold text-slate-700 dark:text-slate-300">
              Default Playback Speed
            </label>
            <select
              value={settings.defaultSpeed}
              onChange={(e) => updateField('defaultSpeed', Number(e.target.value))}
              className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A]"
            >
              {SPEED_OPTIONS.map((sp) => (
                <option key={sp} value={sp}>
                  {sp}x
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block font-semibold text-slate-700 dark:text-slate-300">
              Default Screen Orientation
            </label>
            <select
              value={settings.defaultOrientation}
              onChange={(e) =>
                updateField('defaultOrientation', e.target.value as VideoOrientationPref)
              }
              className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A]"
            >
              <option value="auto">Auto (Sensor / Responsive)</option>
              <option value="landscape">Landscape</option>
              <option value="portrait">Portrait</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block font-semibold text-slate-700 dark:text-slate-300">
              Default Aspect / Fit Mode
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {(['fit', 'crop', 'stretch'] as VideoFitMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => updateField('defaultFitMode', mode)}
                  className={`min-h-[44px] rounded-xl font-semibold capitalize border ${
                    settings.defaultFitMode === mode
                      ? 'bg-emerald-600 border-emerald-600 text-white'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between p-3 rounded-xl bg-emerald-50/60 dark:bg-[#0B141A] border border-emerald-100 dark:border-slate-800">
            <div>
              <p className="font-semibold text-slate-900 dark:text-white">Continue Watching</p>
              <p className="text-[11px] text-slate-500">Resume from last saved position</p>
            </div>
            <button
              type="button"
              onClick={() =>
                updateField('continueWatchingEnabled', !settings.continueWatchingEnabled)
              }
              className={`min-h-[38px] px-3.5 rounded-xl font-semibold ${
                settings.continueWatchingEnabled
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
              }`}
            >
              {settings.continueWatchingEnabled ? 'On' : 'Off'}
            </button>
          </div>
        </div>
      </section>

      {/* Gesture Controls */}
      <section className="rounded-2xl border border-emerald-100 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 sm:p-5 space-y-3 text-xs">
        <h3 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
          <Hand className="w-4 h-4 text-emerald-600" />
          <span>Touch & Gesture Controls</span>
        </h3>

        <div className="grid sm:grid-cols-3 gap-3">
          <div className="flex items-center justify-between p-3 rounded-xl bg-emerald-50/50 dark:bg-[#0B141A] border border-emerald-100 dark:border-slate-800">
            <span className="font-semibold">All Gestures</span>
            <button
              type="button"
              onClick={() => updateField('gesturesEnabled', !settings.gesturesEnabled)}
              className={`min-h-[36px] px-3 rounded-lg font-semibold ${
                settings.gesturesEnabled
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
              }`}
            >
              {settings.gesturesEnabled ? 'On' : 'Off'}
            </button>
          </div>

          <div className="flex items-center justify-between p-3 rounded-xl bg-emerald-50/50 dark:bg-[#0B141A] border border-emerald-100 dark:border-slate-800">
            <span className="font-semibold">Left Brightness Swipe</span>
            <button
              type="button"
              disabled={!settings.gesturesEnabled}
              onClick={() =>
                updateField('brightnessGestureEnabled', !settings.brightnessGestureEnabled)
              }
              className={`min-h-[36px] px-3 rounded-lg font-semibold disabled:opacity-40 ${
                settings.brightnessGestureEnabled
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
              }`}
            >
              {settings.brightnessGestureEnabled ? 'On' : 'Off'}
            </button>
          </div>

          <div className="flex items-center justify-between p-3 rounded-xl bg-emerald-50/50 dark:bg-[#0B141A] border border-emerald-100 dark:border-slate-800">
            <span className="font-semibold">Right Volume Swipe</span>
            <button
              type="button"
              disabled={!settings.gesturesEnabled}
              onClick={() => updateField('volumeGestureEnabled', !settings.volumeGestureEnabled)}
              className={`min-h-[36px] px-3 rounded-lg font-semibold disabled:opacity-40 ${
                settings.volumeGestureEnabled
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
              }`}
            >
              {settings.volumeGestureEnabled ? 'On' : 'Off'}
            </button>
          </div>
        </div>
        <p className="text-[11px] text-slate-500">
          Supported gestures: Left/Right double-tap (±10s), center double-tap (play/pause), horizontal swipe (seek), long-press (2x speed), pinch-to-zoom, left vertical swipe (viewport brightness), right vertical swipe (volume).
        </p>
      </section>

      {/* Subtitle Defaults */}
      <section className="rounded-2xl border border-emerald-100 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 sm:p-5 space-y-4 text-xs">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
            <Captions className="w-4 h-4 text-emerald-600" />
            <span>Subtitle Preferences (.SRT / .VTT)</span>
          </h3>
          <button
            type="button"
            onClick={() => updateSub('enabled', !settings.subtitleSettings.enabled)}
            className={`min-h-[36px] px-3.5 rounded-xl font-semibold ${
              settings.subtitleSettings.enabled
                ? 'bg-emerald-600 text-white'
                : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
            }`}
          >
            {settings.subtitleSettings.enabled ? 'Enabled' : 'Disabled'}
          </button>
        </div>

        <div className="grid sm:grid-cols-2 gap-4">
          <div>
            <div className="flex justify-between mb-1 font-semibold">
              <span>Font Size</span>
              <span className="tabular-nums">{settings.subtitleSettings.fontSizePx}px</span>
            </div>
            <input
              type="range"
              min={14}
              max={32}
              value={settings.subtitleSettings.fontSizePx}
              onChange={(e) => updateSub('fontSizePx', Number(e.target.value))}
              className="w-full accent-emerald-600"
            />
          </div>

          <div>
            <div className="flex justify-between mb-1 font-semibold">
              <span>Background Opacity</span>
              <span className="tabular-nums">
                {Math.round(settings.subtitleSettings.backgroundOpacity * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={0.9}
              step={0.05}
              value={settings.subtitleSettings.backgroundOpacity}
              onChange={(e) => updateSub('backgroundOpacity', Number(e.target.value))}
              className="w-full accent-emerald-600"
            />
          </div>

          <div>
            <div className="flex justify-between mb-1 font-semibold">
              <span>Bottom Position</span>
              <span className="tabular-nums">{settings.subtitleSettings.bottomOffsetPct}%</span>
            </div>
            <input
              type="range"
              min={5}
              max={35}
              value={settings.subtitleSettings.bottomOffsetPct}
              onChange={(e) => updateSub('bottomOffsetPct', Number(e.target.value))}
              className="w-full accent-emerald-600"
            />
          </div>

          <div>
            <span className="block font-semibold mb-1.5">Text Color</span>
            <div className="flex gap-2.5">
              {['#FFFFFF', '#FDE047', '#6EE7B7', '#93C5FD'].map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => updateSub('color', c)}
                  className={`w-8 h-8 rounded-full border-2 ${
                    settings.subtitleSettings.color === c
                      ? 'border-emerald-600 scale-110'
                      : 'border-slate-300 dark:border-slate-600'
                  }`}
                  style={{ backgroundColor: c }}
                  aria-label={`Subtitle color ${c}`}
                />
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Audio Defaults */}
      <section className="rounded-2xl border border-emerald-100 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 sm:p-5 space-y-4 text-xs">
        <h3 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
          <Headphones className="w-4 h-4 text-emerald-600" />
          <span>Audio Preferences</span>
        </h3>
        <div className="grid sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="block font-semibold">Default Channel Mode</label>
            <div className="grid grid-cols-3 gap-1.5">
              {(['original', 'stereo', 'mono'] as AudioChannelMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => updateAudio('channelMode', mode)}
                  className={`min-h-[44px] rounded-xl font-semibold capitalize border ${
                    settings.audioSettings.channelMode === mode
                      ? 'bg-emerald-600 border-emerald-600 text-white'
                      : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between font-semibold">
              <span>Default Audio Delay</span>
              <span className="tabular-nums">+{Math.max(0, settings.audioSettings.delayMs)} ms</span>
            </div>
            <input
              type="range"
              min={0}
              max={1000}
              step={25}
              value={Math.max(0, settings.audioSettings.delayMs)}
              onChange={(e) => updateAudio('delayMs', Number(e.target.value))}
              className="w-full accent-emerald-600"
            />
          </div>
        </div>
      </section>

      {/* Theme, Language & Playback History */}
      <section className="rounded-2xl border border-emerald-100 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 sm:p-5 space-y-4 text-xs">
        <h3 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
          <Monitor className="w-4 h-4 text-emerald-600" />
          <span>Theme, Language & History</span>
        </h3>

        <div className="grid sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <span className="block font-semibold">Appearance Theme</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => onThemeChange('light')}
                className={`min-h-[44px] rounded-xl border flex items-center justify-center gap-2 font-semibold ${
                  theme === 'light'
                    ? 'bg-emerald-600 border-emerald-600 text-white'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <Sun className="w-4 h-4" />
                <span>Light</span>
              </button>
              <button
                type="button"
                onClick={() => onThemeChange('dark')}
                className={`min-h-[44px] rounded-xl border flex items-center justify-center gap-2 font-semibold ${
                  theme === 'dark'
                    ? 'bg-emerald-600 border-emerald-600 text-white'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <Moon className="w-4 h-4" />
                <span>Dark</span>
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="block font-semibold">App Language</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => onLanguageChange('en')}
                className={`min-h-[44px] rounded-xl border flex items-center justify-center gap-1.5 font-semibold ${
                  language === 'en'
                    ? 'bg-emerald-600 border-emerald-600 text-white'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <Languages className="w-4 h-4" />
                <span>English</span>
              </button>
              <button
                type="button"
                onClick={() => onLanguageChange('ur')}
                className={`min-h-[44px] rounded-xl border flex items-center justify-center gap-1.5 font-semibold ${
                  language === 'ur'
                    ? 'bg-emerald-600 border-emerald-600 text-white'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <Languages className="w-4 h-4" />
                <span>اردو</span>
              </button>
            </div>
          </div>
        </div>

        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-semibold text-slate-900 dark:text-white">
              Playback History ({historyCount} entries)
            </p>
            <p className="text-[11px] text-slate-500">
              Clearing history removes watched timeline logs without deleting your video files.
            </p>
          </div>
          {!confirmClear ? (
            <button
              type="button"
              disabled={historyCount === 0}
              onClick={() => setConfirmClear(true)}
              className="min-h-[44px] px-4 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-40 font-semibold flex items-center gap-2"
            >
              <Trash2 className="w-4 h-4" />
              <span>Clear History</span>
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={clearing}
                onClick={handleConfirmClearHistory}
                className="min-h-[40px] px-3.5 rounded-xl bg-rose-600 text-white font-semibold"
              >
                {clearing ? 'Clearing...' : 'Confirm Clear'}
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
