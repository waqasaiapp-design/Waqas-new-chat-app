export interface ChatWallpaperPreset {
  id: string;
  label: string;
  lightBg: string;
  darkBg: string;
  doodleStrokeLight: string;
  doodleStrokeDark: string;
  hasDoodle: boolean;
}

export const CHAT_WALLPAPERS: ChatWallpaperPreset[] = [
  {
    id: 'doodle-cream',
    label: 'Classic Cream Doodle',
    lightBg: '#EFEAE2',
    darkBg: '#0B141A',
    doodleStrokeLight: '#BEB6AA',
    doodleStrokeDark: '#233138',
    hasDoodle: true,
  },
  {
    id: 'doodle-sage',
    label: 'Soft Mint Doodle',
    lightBg: '#E6F4EE',
    darkBg: '#091A16',
    doodleStrokeLight: '#9CCBB6',
    doodleStrokeDark: '#193C32',
    hasDoodle: true,
  },
  {
    id: 'doodle-sky',
    label: 'Calm Sky Doodle',
    lightBg: '#EAF1F8',
    darkBg: '#0D1724',
    doodleStrokeLight: '#A8BDD4',
    doodleStrokeDark: '#1F3147',
    hasDoodle: true,
  },
  {
    id: 'doodle-blush',
    label: 'Warm Sand Doodle',
    lightBg: '#F4ECE6',
    darkBg: '#191315',
    doodleStrokeLight: '#CBB8AC',
    doodleStrokeDark: '#36272B',
    hasDoodle: true,
  },
  {
    id: 'solid-cream',
    label: 'Clean Minimal Cream',
    lightBg: '#F5F2EC',
    darkBg: '#0B141A',
    doodleStrokeLight: 'transparent',
    doodleStrokeDark: 'transparent',
    hasDoodle: false,
  },
  {
    id: 'solid-slate',
    label: 'Crisp Daylight Mist',
    lightBg: '#EEF2F6',
    darkBg: '#111B21',
    doodleStrokeLight: 'transparent',
    doodleStrokeDark: 'transparent',
    hasDoodle: false,
  },
];

export const WALLPAPER_EVENT = 'waqas:wallpaper-changed';

export function getSavedChatWallpaperId(uid: string, convId?: string): string {
  try {
    if (convId) {
      const convSpecific = window.localStorage.getItem(`waqas_wallpaper_${uid}_conv_${convId}`);
      if (convSpecific && CHAT_WALLPAPERS.some((w) => w.id === convSpecific)) {
        return convSpecific;
      }
    }
    const globalSaved = window.localStorage.getItem(`waqas_wallpaper_${uid}`);
    if (globalSaved && CHAT_WALLPAPERS.some((w) => w.id === globalSaved)) {
      return globalSaved;
    }
  } catch {
    // ignore storage errors
  }
  return 'doodle-cream';
}

export function saveChatWallpaperId(uid: string, wallpaperId: string, convId?: string): void {
  try {
    if (convId) {
      window.localStorage.setItem(`waqas_wallpaper_${uid}_conv_${convId}`, wallpaperId);
    } else {
      window.localStorage.setItem(`waqas_wallpaper_${uid}`, wallpaperId);
    }
    window.dispatchEvent(
      new CustomEvent(WALLPAPER_EVENT, { detail: { uid, convId: convId || null, wallpaperId } })
    );
  } catch {
    // ignore storage errors
  }
}

export function buildDoodleDataUri(strokeColor: string, opacity = 0.34): string {
  if (!strokeColor || strokeColor === 'transparent') return '';
  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240" fill="none" stroke="${strokeColor}" stroke-opacity="${opacity}" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">
  <path d="M22 28c0-6 5-11 12-11s12 5 12 11c0 5-4 10-10 11l-7 5 2-6c-5-2-9-6-9-10z"/>
  <circle cx="88" cy="30" r="10"/>
  <path d="M84 27h.01M92 27h.01M84 33c2 2.5 6 2.5 8 0"/>
  <path d="M138 22l3 7 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z"/>
  <rect x="182" y="18" width="22" height="16" rx="3"/>
  <circle cx="193" cy="26" r="4"/>
  <path d="M188 18l2-3h6l2 3"/>
  <path d="M30 82c-5-4-9-9-9-14a5.5 5.5 0 0 1 9-4 5.5 5.5 0 0 1 9 4c0 5-4 10-9 14z"/>
  <path d="M72 86l6-14 6 14M74 82h8"/>
  <circle cx="122" cy="82" r="11"/>
  <path d="M111 82h22M122 71c3 3 5 7 5 11s-2 8-5 11M122 71c-3 3-5 7-5 11s2 8 5 11"/>
  <path d="M166 76v15a4 4 0 1 1-4-4V74l13-3v13a4 4 0 1 1-4-4"/>
  <path d="M210 72l10 10-10 10M200 82h20"/>
  <rect x="16" y="118" width="16" height="24" rx="3"/>
  <path d="M22 138h4"/>
  <path d="M62 128c0-7 6-12 14-12s14 5 14 12-6 12-14 12c-2 0-4-.4-6-1l-6 3 2-5c-3-2-4-5-4-9z"/>
  <path d="M115 118l8 16h-16z"/>
  <path d="M158 134c0-8 6-14 14-14 3 0 6 1 8 3-5 1-8 5-8 11s3 10 8 11c-2 2-5 3-8 3-8 0-14-6-14-14z"/>
  <path d="M196 122h22v14a8 8 0 0 1-8 8h-6a8 8 0 0 1-8-8v-14zM218 125h4a3 3 0 0 1 0 6h-4"/>
  <path d="M26 178l12-8-4 14-3-4z"/>
  <circle cx="78" cy="182" r="9"/>
  <path d="M78 168v4M78 192v4M64 182h4M88 182h4M68 172l3 3M85 189l3 3M88 172l-3 3M71 189l-3 3"/>
  <path d="M122 172v18M114 180h16"/>
  <path d="M158 184c4-8 14-8 18 0M162 176l-2-4M172 176l2-4"/>
  <rect x="198" y="170" width="22" height="16" rx="4"/>
  <path d="M204 176h10M204 180h6"/>
  <path d="M36 220c3-6 11-6 14 0s-11 10-14 0z"/>
  <path d="M90 214l4 10 10 2-7 7 2 10-9-5-9 5 2-10-7-7 10-2z"/>
  <path d="M144 218h20l-4 14h-12z"/>
  <circle cx="204" cy="222" r="8"/>
  <path d="M204 218v4l3 2"/>
</svg>`.trim();
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
