import React, { useRef } from 'react';
import { FolderSync, Info, Smartphone } from 'lucide-react';
import { Language } from '../types/chat';
import { MEDIA_PICKER_ACCEPT } from '../lib/photoGalleryStore';

interface UnifiedMediaSyncBannerProps {
  language: Language;
  hasNativeBridge: boolean;
  supportsDirectoryPicker: boolean;
  onFilesPicked: (files: FileList | null) => void;
}

export const UnifiedMediaSyncBanner: React.FC<UnifiedMediaSyncBannerProps> = ({
  language,
  hasNativeBridge,
  supportsDirectoryPicker,
  onFilesPicked,
}) => {
  const unifiedInputRef = useRef<HTMLInputElement | null>(null);

  if (hasNativeBridge) {
    return null;
  }

  return (
    <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-900 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <input
        ref={unifiedInputRef}
        type="file"
        multiple
        accept={MEDIA_PICKER_ACCEPT}
        className="hidden"
        onChange={(e) => {
          onFilesPicked(e.target.files);
          e.target.value = '';
        }}
      />

      <div className="flex items-start gap-3 min-w-0">
        <div className="w-9 h-9 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0 mt-0.5">
          {supportsDirectoryPicker ? (
            <Info className="w-4 h-4" />
          ) : (
            <Smartphone className="w-4 h-4" />
          )}
        </div>
        <div className="space-y-1 text-xs min-w-0">
          <p className="font-bold text-slate-900 dark:text-white">
            {language === 'ur'
              ? 'موبائل کی تصاویر، ویڈیوز اور آڈیو ایک ساتھ شامل کریں'
              : 'Import All Phone Photos, Videos & Audio in One Tap'}
          </p>
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            {language === 'ur'
              ? 'Android Chrome اور ویب براؤزر سیکیورٹی پابندی کی وجہ سے کوئی ویب سائٹ فون کی پوری گیلری خودکار نہیں پڑھ سکتی۔ نیچے بٹن سے اپنی تمام تصاویر، ویڈیوز اور آڈیو ایک ساتھ منتخب کریں — ایپ خودکار انہیں الگ الگ گیلری میں محفوظ کر لے گی (یا زیرو-کلک آٹو اسکین کے لیے WAQAS Android APK برج استعمال کریں)۔'
              : 'Android browsers block websites from silently reading phone folders without selection. Pick your photos, videos, and audio together once — WAQAS CHAT will automatically sort and save them into Video Gallery, Photo Gallery, and Audio Player (or wrap with WaqasMediaStoreBridge.kt for zero-click APK scanning).'}
          </p>
        </div>
      </div>

      <button
        type="button"
        onClick={() => unifiedInputRef.current?.click()}
        className="min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-2 shrink-0"
      >
        <FolderSync className="w-4 h-4" />
        <span>
          {language === 'ur'
            ? 'تمام میڈیا ایک ساتھ منتخب کریں'
            : 'Sync All Media Once'}
        </span>
      </button>
    </div>
  );
};
