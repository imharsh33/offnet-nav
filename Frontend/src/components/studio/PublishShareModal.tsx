import { useState } from 'react';
import type { User } from 'firebase/auth';
import type { OffNetMap } from '../../types/map';
import {
  CheckIcon,
  CloseXIcon,
  CopyLinkIcon,
  WhatsAppShareIcon,
} from '../ui/TransitIcons';

interface PublishShareModalProps {
  map: OffNetMap;
  user: User | null;
  publishStatus: 'cloud' | 'local-only';
  isPublishing: boolean;
  publishError: string | null;
  unchangedVersion?: boolean;
  onRenameMap?: (nextName: string) => void;
  onPublishLiveMap?: () => Promise<void>;
  onClose: () => void;
}

export function PublishShareModal({
  map,
  publishStatus,
  publishError,
  unchangedVersion = false,
  onClose,
}: PublishShareModalProps) {
  const [copied, setCopied] = useState(false);

  const shareUrl = `${window.location.origin}/?map=${encodeURIComponent(map.id)}`;
  const mapTitle = map.name.trim() || 'OffNet Nav Venue';
  const whatsappHref = `https://wa.me/?text=${encodeURIComponent(
    `${mapTitle} — Open Live Offline Map: ${shareUrl}`,
  )}`;

  const statusTitle = unchangedVersion
    ? `Up to Date • v${map.version}`
    : map.version <= 1
      ? 'Published Successfully'
      : `Map Updated • v${map.version}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-2xl bg-white border border-slate-200/80 p-5 shadow-xl space-y-4 text-[#0F172A]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <h2 className="text-base font-bold tracking-tight text-[#0F172A]">
              {statusTitle}
            </h2>
            <p className="text-xs text-[#64748B] truncate">
              {mapTitle} · {publishStatus === 'cloud' ? 'Live' : 'Saved Locally'}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center cursor-pointer transition-colors shrink-0"
          >
            <CloseXIcon size={16} />
          </button>
        </div>

        {publishError && (
          <div className="border border-slate-300 bg-[#E8EEF5] text-[#0F172A] rounded-lg px-3 py-2 text-xs font-medium">
            {publishError}
          </div>
        )}

        <div className="flex items-center gap-2.5 pt-1">
          <button
            type="button"
            onClick={handleCopy}
            title="Copy Map Link"
            aria-label="Copy Map Link"
            className="w-11 h-11 rounded-xl bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center shrink-0 cursor-pointer transition-colors"
          >
            {copied ? (
              <CheckIcon size={18} className="text-[#0F8A4B]" />
            ) : (
              <CopyLinkIcon size={18} />
            )}
          </button>

          <a
            href={whatsappHref}
            target="_blank"
            rel="noopener noreferrer"
            className="flex-1 h-11 rounded-xl bg-[#0D9488] hover:bg-[#0F766E] text-white text-xs sm:text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap transition-colors"
          >
            <WhatsAppShareIcon size={17} />
            <span>Share on WhatsApp</span>
          </a>
        </div>
      </div>
    </div>
  );
}
