import type { ButtonHTMLAttributes, ReactNode } from 'react';

type ButtonVariant = 'surface' | 'ink' | 'blue' | 'emerald' | 'teal' | 'vermilion';

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  surface:
    'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0] active:bg-[#CFD9E6]',
  ink: 'bg-[#0F172A] text-[#FFFFFF] hover:bg-[#1E293B]',
  blue: 'bg-[#0055FF] text-white hover:bg-[#0044CC]',
  emerald: 'bg-[#0F8A4B] text-white hover:bg-[#0C733E]',
  teal: 'bg-[#0D9488] text-white hover:bg-[#0F766E]',
  vermilion: 'bg-[#0055FF] text-white hover:bg-[#0044CC]',
};

export function SwissButton({
  variant = 'surface',
  className = '',
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  children: ReactNode;
}) {
  return (
    <button
      {...props}
      className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 sm:px-4 sm:py-2 text-xs sm:text-sm font-semibold tracking-tight whitespace-nowrap transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${VARIANT_CLASSES[variant]} ${className}`}
    >
      {children}
    </button>
  );
}

type TagTone = 'neutral' | 'emerald' | 'teal' | 'vermilion' | 'blue' | 'ink';

const TAG_CLASSES: Record<TagTone, string> = {
  neutral: 'bg-[#E8EEF5] text-[#0F172A]',
  emerald: 'bg-[#0F8A4B] text-white',
  teal: 'bg-[#0D9488] text-white',
  vermilion: 'bg-[#0D9488] text-white',
  blue: 'bg-[#0055FF] text-white',
  ink: 'bg-[#0F172A] text-[#FFFFFF]',
};

export function StatusTag({
  tone = 'neutral',
  children,
  className = '',
}: {
  tone?: TagTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`font-mono-tech inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider leading-none whitespace-nowrap shrink-0 ${TAG_CLASSES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function detectInAppBrowser(userAgent?: string): string | null {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (!ua) return null;
  if (/WhatsApp/i.test(ua)) return 'WhatsApp';
  if (/Instagram/i.test(ua)) return 'Instagram';
  if (/FBAN|FBAV|FB_IAB/i.test(ua)) return 'Facebook';
  if (/Line\//i.test(ua)) return 'LINE';
  return null;
}

export function InAppBrowserBanner() {
  const host = detectInAppBrowser();
  if (!host) return null;

  return (
    <div
      role="alert"
      className="w-full bg-[#0F172A] text-white border-b border-slate-200/80 px-3 py-2 text-xs font-medium flex items-center justify-between gap-3"
    >
      <span>
        <strong>{host} In-App Browser Detected:</strong> Open in Chrome / Safari to Save Offline
      </span>
      <span className="font-mono-tech text-[10px] uppercase border border-white/70 rounded-[2px] px-1.5 py-0.5 shrink-0">
        SANDBOXED STORAGE
      </span>
    </div>
  );
}

export function formatCountdownShort(targetSec: number, nowMs = Date.now()): string {
  const diffMs = targetSec * 1000 - nowMs;
  if (diffMs <= 0) return 'EXPIRED';
  const totalMins = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days >= 1) return `ENDS IN ${days}D`;
  if (hours >= 1) return `ENDS IN ${hours}H ${mins}M`;
  return `ENDS IN ${Math.max(1, mins)}M`;
}
