import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import type {
  CustomPoiIcon,
  MapEdge,
  MapMode,
  MapNode,
  PinCategory,
  PoiNode,
} from '../../types/map';
import { SwissButton } from '../ui/SwissPrimitives';
import {
  SYMBOL_LIBRARY_META,
  TransitSymbol,
  TrashIcon,
} from '../ui/TransitIcons';

interface StudioInspectorProps {
  activeCategory: PinCategory;
  activeCustomIcon?: CustomPoiIcon | null;
  onSelectLibrarySymbol: (category: PinCategory) => void;
  onSelectCustomIcon?: (icon: CustomPoiIcon) => void;
  selectedNode: MapNode | null;
  selectedEdge: MapEdge | null;
  onUpdatePoi: (nodeId: string, patch: Partial<PoiNode>) => void;
  onDeleteNode: (nodeId: string) => void;
  onUpdateEdge: (edgeId: string, patch: Partial<MapEdge>) => void;
  onDeleteEdge: (edgeId: string) => void;
  mode: MapMode;
  eventStart: number;
  eventEnd: number;
  showModeToggle?: boolean;
  hasContent?: boolean;
  onClearAll?: () => void;
  onChangeLifecycle: (patch: {
    mode?: MapMode;
    eventStart?: number;
    eventEnd?: number;
  }) => void;
}

function toDateInputValue(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fromDateInputValue(val: string, endOfDay: boolean, fallback: number): number {
  if (!val) return fallback;
  const suffix = endOfDay ? 'T23:59:59' : 'T00:00:00';
  const ms = Date.parse(`${val}${suffix}`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : fallback;
}

export function ClearAllButton({
  disabled = false,
  compact = false,
  iconOnly = false,
  onClearAll,
}: {
  disabled?: boolean;
  compact?: boolean;
  iconOnly?: boolean;
  onClearAll: () => void;
}) {
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(false), 3000);
    return () => clearTimeout(timer);
  }, [confirming]);

  if (iconOnly) {
    return (
      <button
        type="button"
        disabled={disabled}
        title={confirming ? 'Click again to confirm Clear All' : 'Clear All'}
        aria-label={confirming ? 'Confirm Clear All' : 'Clear All'}
        onClick={() => {
          if (!confirming) {
            setConfirming(true);
            return;
          }
          setConfirming(false);
          onClearAll();
        }}
        className={`relative h-10 inline-flex items-center justify-center gap-1 rounded-lg font-mono-tech text-[10px] font-semibold transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
          confirming
            ? 'px-2.5 bg-[#0F172A] text-white'
            : 'w-10 bg-[#E8EEF5] text-[#334155] hover:bg-[#DCE5F0] hover:text-[#0F172A]'
        }`}
      >
        <TrashIcon size={17} />
        {confirming && <span>Confirm?</span>}
      </button>
    );
  }

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => {
        if (!confirming) {
          setConfirming(true);
          return;
        }
        setConfirming(false);
        onClearAll();
      }}
      className={`inline-flex items-center justify-center gap-1.5 rounded-lg font-semibold transition-all duration-150 ease-out cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
        compact ? 'px-2.5 py-1 text-[11px]' : 'w-full px-3 py-2 text-xs'
      } ${
        confirming
          ? 'bg-[#0F172A] text-white'
          : 'bg-[#E8EEF5] text-[#334155] hover:bg-[#DCE5F0] hover:text-[#0F172A]'
      }`}
    >
      <TrashIcon size={14} />
      <span>{confirming ? 'Confirm Clear?' : 'Clear All'}</span>
    </button>
  );
}

async function resizeCustomIconImageFile(file: File): Promise<string> {
  const srcUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read image'));
      el.src = srcUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.clearRect(0, 0, 64, 64);
    const scale = Math.min(64 / Math.max(1, img.width), 64 / Math.max(1, img.height));
    const w = Math.round(img.width * scale);
    const h = Math.round(img.height * scale);
    ctx.drawImage(img, Math.round((64 - w) / 2), Math.round((64 - h) / 2), w, h);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(srcUrl);
  }
}

export function SymbolPickerGrid({
  activeCategory,
  activeCustomIcon = null,
  onSelectLibrarySymbol,
  onSelectCustomIcon,
  compact = false,
}: {
  activeCategory: PinCategory;
  activeCustomIcon?: CustomPoiIcon | null;
  onSelectLibrarySymbol: (category: PinCategory) => void;
  onSelectCustomIcon?: (icon: CustomPoiIcon) => void;
  compact?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [customEditorOpen, setCustomEditorOpen] = useState(
    activeCategory === 'Custom',
  );
  const [glyphInput, setGlyphInput] = useState(
    activeCustomIcon?.kind === 'emoji' ? activeCustomIcon.value : '',
  );
  const [uploadError, setUploadError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SYMBOL_LIBRARY_META;
    return SYMBOL_LIBRARY_META.filter(
      (item) =>
        item.category.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q),
    );
  }, [query]);

  const handleApplyGlyph = () => {
    const chars = Array.from(glyphInput.trim()).slice(0, 2).join('');
    if (!chars) return;
    onSelectCustomIcon?.({ kind: 'emoji', value: chars });
    onSelectLibrarySymbol('Custom');
  };

  const handleImageUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadError(null);
    try {
      const dataUrl = await resizeCustomIconImageFile(file);
      onSelectCustomIcon?.({ kind: 'image', value: dataUrl });
      onSelectLibrarySymbol('Custom');
    } catch {
      setUploadError('Could not load PNG/SVG/WEBP icon.');
    }
  };

  return (
    <div className="space-y-2">
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search 50+ icons (store, cafe, ATM...)"
        aria-label="Search venue symbols"
        className="w-full bg-[#F4F7FA] border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-[#0F172A] placeholder:text-[#64748B] focus:outline-none focus:border-[#0055FF]"
      />

      <div
        className={`grid grid-cols-3 gap-1.5 overflow-y-auto pr-0.5 ${
          compact ? 'max-h-48' : 'max-h-56'
        }`}
      >
        <button
          type="button"
          onClick={() => {
            setCustomEditorOpen((open) => !open);
            onSelectLibrarySymbol('Custom');
          }}
          className={`flex flex-col items-center justify-center gap-1 py-2.5 px-1 rounded-lg transition-all duration-150 ease-out cursor-pointer ${
            activeCategory === 'Custom'
              ? 'bg-[#DCE5F0] text-[#0F172A] ring-2 ring-[#0055FF]'
              : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
          }`}
        >
          <TransitSymbol
            category="Custom"
            customIcon={activeCustomIcon ?? undefined}
            size={22}
          />
          <span className="text-[11px] font-semibold leading-tight text-center">
            Custom Icon
          </span>
        </button>

        {filtered.map(({ category }) => {
          const active = activeCategory === category;
          return (
            <button
              key={category}
              type="button"
              onClick={() => {
                setCustomEditorOpen(false);
                onSelectLibrarySymbol(category);
              }}
              className={`flex flex-col items-center justify-center gap-1 py-2.5 px-1 rounded-lg transition-all duration-150 ease-out cursor-pointer ${
                active
                  ? 'bg-[#DCE5F0] text-[#0F172A] ring-2 ring-[#0055FF]'
                  : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
              }`}
            >
              <TransitSymbol category={category} size={22} />
              <span className="text-[11px] font-medium leading-tight text-center line-clamp-2">
                {category}
              </span>
            </button>
          );
        })}
      </div>

      {(customEditorOpen || activeCategory === 'Custom') && (
        <CustomIconCreatorPanel
          activeCustomIcon={activeCustomIcon}
          glyphInput={glyphInput}
          onGlyphInputChange={setGlyphInput}
          onApplyGlyph={handleApplyGlyph}
          onUploadFile={handleImageUpload}
          uploadError={uploadError}
        />
      )}
    </div>
  );
}

function CustomIconCreatorPanel({
  glyphInput,
  onGlyphInputChange,
  onApplyGlyph,
  onUploadFile,
  uploadError,
}: {
  activeCustomIcon?: CustomPoiIcon | null;
  glyphInput: string;
  onGlyphInputChange: (val: string) => void;
  onApplyGlyph: () => void;
  onUploadFile: (e: ChangeEvent<HTMLInputElement>) => void;
  uploadError: string | null;
}) {
  return (
    <div className="rounded-lg bg-[#F4F7FA] border border-slate-200/80 p-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono-tech text-[10px] font-semibold uppercase text-[#475569]">
          Custom Symbol / Upload (64×64)
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          value={glyphInput}
          maxLength={6}
          onChange={(e) => onGlyphInputChange(e.target.value)}
          placeholder="Emoji or 1–2 chars (☕)"
          className="flex-1 min-w-0 bg-[#FFFFFF] border border-slate-300 rounded-lg px-2 py-1 text-xs text-[#0F172A] focus:outline-none focus:border-[#0055FF]"
        />
        <button
          type="button"
          onClick={onApplyGlyph}
          className="px-2.5 py-1 rounded-lg bg-[#0055FF] text-white text-[11px] font-semibold hover:bg-[#0044CC] cursor-pointer shrink-0"
        >
          Use
        </button>
      </div>
      <label className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#FFFFFF] border border-slate-300 hover:bg-[#E8EEF5] px-2.5 py-1.5 text-[11px] font-semibold text-[#0F172A] cursor-pointer transition-colors">
        <span>Upload PNG / SVG / WEBP</span>
        <input
          type="file"
          accept="image/png,image/svg+xml,image/webp,image/jpeg"
          onChange={onUploadFile}
          className="sr-only"
        />
      </label>
      {uploadError && (
        <p className="text-[10px] font-medium text-[#B91C1C]">{uploadError}</p>
      )}
    </div>
  );
}

/**
 * Compact single-row horizontally scrollable icon selector popover for Map Studio.
 * Supports touch swipe and desktop mouse wheel horizontal scrolling without panning the map.
 */
export function HorizontalSymbolStrip({
  activeCategory,
  activeCustomIcon = null,
  onSelectLibrarySymbol,
  onSelectCustomIcon,
}: {
  activeCategory: PinCategory;
  activeCustomIcon?: CustomPoiIcon | null;
  onSelectLibrarySymbol: (category: PinCategory) => void;
  onSelectCustomIcon?: (icon: CustomPoiIcon) => void;
}) {
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const [glyphInput, setGlyphInput] = useState(
    activeCustomIcon?.kind === 'emoji' ? activeCustomIcon.value : '',
  );
  const [uploadError, setUploadError] = useState<string | null>(null);

  const handleApplyGlyph = () => {
    const chars = Array.from(glyphInput.trim()).slice(0, 2).join('');
    if (!chars) return;
    onSelectCustomIcon?.({ kind: 'emoji', value: chars });
    onSelectLibrarySymbol('Custom');
    setCustomEditorOpen(false);
  };

  const handleImageUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadError(null);
    try {
      const dataUrl = await resizeCustomIconImageFile(file);
      onSelectCustomIcon?.({ kind: 'image', value: dataUrl });
      onSelectLibrarySymbol('Custom');
      setCustomEditorOpen(false);
    } catch {
      setUploadError('Could not load PNG/SVG/WEBP icon.');
    }
  };

  return (
    <div
      data-canvas-overlay="true"
      onTouchStart={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      className="flex flex-col items-center gap-1.5"
    >
      <div
        onWheel={(e) => {
          if (e.deltaY !== 0) {
            e.currentTarget.scrollLeft += e.deltaY;
          }
        }}
        onTouchStart={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="flex flex-row flex-nowrap items-center gap-2 overflow-x-auto max-w-[290px] sm:max-w-[360px] p-2 rounded-2xl bg-white/95 backdrop-blur-md border border-slate-200/80 shadow-lg"
      >
        <button
          type="button"
          title="Custom Icon"
          aria-label="Custom Icon"
          onClick={() => {
            if (onSelectCustomIcon) {
              setCustomEditorOpen((open) => !open);
            } else {
              onSelectLibrarySymbol('Custom');
            }
          }}
          className={`shrink-0 w-10 h-10 inline-flex items-center justify-center rounded-xl transition-colors cursor-pointer ${
            activeCategory === 'Custom'
              ? 'bg-[#0055FF] text-white'
              : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
          }`}
        >
          <TransitSymbol
            category="Custom"
            customIcon={activeCustomIcon ?? undefined}
            size={20}
          />
        </button>

        {SYMBOL_LIBRARY_META.map(({ category }) => {
          const active = activeCategory === category;
          return (
            <button
              key={category}
              type="button"
              title={category}
              aria-label={category}
              onClick={() => {
                setCustomEditorOpen(false);
                onSelectLibrarySymbol(category);
              }}
              className={`shrink-0 w-10 h-10 inline-flex items-center justify-center rounded-xl transition-colors cursor-pointer ${
                active
                  ? 'bg-[#0F172A] text-white'
                  : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
              }`}
            >
              <TransitSymbol category={category} size={20} />
            </button>
          );
        })}
      </div>

      {customEditorOpen && onSelectCustomIcon && (
        <div className="w-[290px] sm:w-[340px] rounded-2xl bg-white/95 backdrop-blur-md border border-slate-200/80 shadow-lg p-2.5">
          <CustomIconCreatorPanel
            activeCustomIcon={activeCustomIcon}
            glyphInput={glyphInput}
            onGlyphInputChange={setGlyphInput}
            onApplyGlyph={handleApplyGlyph}
            onUploadFile={handleImageUpload}
            uploadError={uploadError}
          />
        </div>
      )}
    </div>
  );
}

export function StudioInspector({
  activeCategory,
  activeCustomIcon = null,
  onSelectLibrarySymbol,
  onSelectCustomIcon,
  selectedNode,
  selectedEdge,
  onUpdatePoi,
  onDeleteNode,
  onUpdateEdge,
  onDeleteEdge,
  mode,
  eventStart,
  eventEnd,
  showModeToggle = false,
  hasContent = true,
  onClearAll,
  onChangeLifecycle,
}: StudioInspectorProps) {
  return (
    <div className="space-y-5 text-xs">
      {/* SYMBOL LIBRARY (Searchable 58+ Venue & Commercial Grid + Custom Icon) */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="font-mono-tech text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
            SYMBOL LIBRARY
          </h3>
          <span className="font-mono-tech text-[10px] text-[#64748B]">
            {SYMBOL_LIBRARY_META.length}+ ICONS
          </span>
        </div>
        <SymbolPickerGrid
          activeCategory={activeCategory}
          activeCustomIcon={activeCustomIcon}
          onSelectLibrarySymbol={onSelectLibrarySymbol}
          onSelectCustomIcon={onSelectCustomIcon}
        />
      </section>

      {/* Optional Mobile Mode Toggle */}
      {showModeToggle && (
        <section className="space-y-2 border-t border-slate-200/80 pt-3">
          <h3 className="font-mono-tech text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
            MAP MODE
          </h3>
          <div className="grid grid-cols-2 bg-[#E8EEF5] rounded-lg p-0.5 gap-0.5">
            <button
              type="button"
              onClick={() => onChangeLifecycle({ mode: 'temporary' })}
              className={`py-1.5 rounded-md text-[11px] font-semibold cursor-pointer transition-colors ${
                mode === 'temporary'
                  ? 'bg-[#FFFFFF] text-[#0F172A] shadow-[0_1px_3px_rgba(15,23,42,0.08)]'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              Temporary Event
            </button>
            <button
              type="button"
              onClick={() => onChangeLifecycle({ mode: 'permanent' })}
              className={`py-1.5 rounded-md text-[11px] font-semibold cursor-pointer transition-colors ${
                mode === 'permanent'
                  ? 'bg-[#FFFFFF] text-[#0F172A] shadow-[0_1px_3px_rgba(15,23,42,0.08)]'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              Permanent Campus
            </button>
          </div>
        </section>
      )}

      {/* EVENT DATES (Side-by-side when Temporary Event is active) */}
      {mode === 'temporary' && (
        <section className="space-y-2 border-t border-slate-200/80 pt-3">
          <h3 className="font-mono-tech text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
            EVENT DATES
          </h3>
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-[11px] font-semibold text-[#334155]">
              Start Date:
              <input
                type="date"
                value={toDateInputValue(eventStart)}
                onChange={(e) =>
                  onChangeLifecycle({
                    eventStart: fromDateInputValue(e.target.value, false, eventStart),
                  })
                }
                className="font-mono-tech bg-[#F4F7FA] text-[#0F172A] border border-slate-300 focus:border-[#0055FF] focus:outline-none rounded-lg px-2 py-1.5 text-[11px] w-full"
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-semibold text-[#334155]">
              End Date:
              <input
                type="date"
                value={toDateInputValue(eventEnd)}
                onChange={(e) =>
                  onChangeLifecycle({
                    eventEnd: fromDateInputValue(e.target.value, true, eventEnd),
                  })
                }
                className="font-mono-tech bg-[#F4F7FA] text-[#0F172A] border border-slate-300 focus:border-[#0055FF] focus:outline-none rounded-lg px-2 py-1.5 text-[11px] w-full"
              />
            </label>
          </div>
        </section>
      )}

      {/* Selected Pin or Edge Inspector */}
      {selectedNode && (
        <section className="bg-[#F4F7FA] border border-slate-200 rounded-lg p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="font-mono-tech text-[11px] font-semibold uppercase text-[#0F172A]">
              {selectedNode.type === 'poi' ? 'SELECTED PIN' : 'JUNCTION NODE'}
            </span>
            <span className="font-mono-tech text-[10px] text-[#64748B]">
              ({selectedNode.x.toFixed(1)}m, {selectedNode.y.toFixed(1)}m)
            </span>
          </div>

          {selectedNode.type === 'poi' && (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#334155]">
                  <TransitSymbol
                    category={selectedNode.category}
                    customIcon={selectedNode.customIcon}
                    size={16}
                  />
                  <span>{selectedNode.category}</span>
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onUpdatePoi(selectedNode.id, {
                      category: activeCategory,
                      customIcon:
                        activeCategory === 'Custom' && activeCustomIcon
                          ? activeCustomIcon
                          : undefined,
                    })
                  }
                  className="text-[10px] font-semibold text-[#0055FF] hover:underline cursor-pointer"
                >
                  Apply Active Icon
                </button>
              </div>
              <label className="flex flex-col gap-1 text-[11px] font-semibold text-[#0F172A]">
                Pin Label
                <input
                  type="text"
                  value={selectedNode.label}
                  onChange={(e) =>
                    onUpdatePoi(selectedNode.id, { label: e.target.value })
                  }
                  className="bg-[#FFFFFF] border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs text-[#0F172A] focus:outline-none focus:border-[#0055FF]"
                />
              </label>
              <p className="font-mono-tech text-[10px] text-[#64748B]">
                Road Link:{' '}
                {selectedNode.entryNodeId
                  ? `SNAP → ${selectedNode.entryNodeId}`
                  : 'OFF-NETWORK (>30m)'}
              </p>
            </>
          )}

          <SwissButton
            variant="surface"
            onClick={() => onDeleteNode(selectedNode.id)}
            className="w-full text-[#334155] hover:text-[#0F172A]"
          >
            Delete {selectedNode.type === 'poi' ? 'Pin' : 'Junction'}
          </SwissButton>
        </section>
      )}

      {selectedEdge && (
        <section className="bg-[#F4F7FA] border border-slate-200 rounded-lg p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="font-mono-tech text-[11px] font-semibold uppercase text-[#0F172A]">
              SELECTED PATH
            </span>
            <span className="font-mono-tech text-[10px] text-[#64748B]">
              {selectedEdge.distance.toFixed(1)}m
            </span>
          </div>

          <label className="flex items-center justify-between gap-2 py-1 border-b border-slate-200 cursor-pointer">
            <span className="font-semibold text-[#0F172A]">Barricade / Closed</span>
            <input
              type="checkbox"
              checked={selectedEdge.closed}
              onChange={(e) =>
                onUpdateEdge(selectedEdge.id, { closed: e.target.checked })
              }
              className="accent-[#0F172A]"
            />
          </label>

          <label className="flex items-center justify-between gap-2 py-1 cursor-pointer">
            <span className="font-semibold text-[#0F172A]">Wheelchair Accessible</span>
            <input
              type="checkbox"
              checked={selectedEdge.accessible}
              onChange={(e) =>
                onUpdateEdge(selectedEdge.id, { accessible: e.target.checked })
              }
              className="accent-[#0F8A4B]"
            />
          </label>

          <SwissButton
            variant="surface"
            onClick={() => onDeleteEdge(selectedEdge.id)}
            className="w-full text-[#334155] hover:text-[#0F172A]"
          >
            Delete Path Segment
          </SwissButton>
        </section>
      )}

      {/* Inspector Footer: 1-Tap Clear All with 3s confirmation */}
      {onClearAll && (
        <section className="border-t border-slate-200/80 pt-3">
          <ClearAllButton disabled={!hasContent} onClearAll={onClearAll} />
        </section>
      )}
    </div>
  );
}
