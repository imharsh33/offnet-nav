import { useMemo, useState } from 'react';
import type { CustomVisitorMark, PinCategory, PoiNode } from '../../types/map';
import { CustomMarkPinIcon, TransitSymbol, TrashIcon } from '../ui/TransitIcons';

export type QuickUtilityChip = 'Washroom' | 'Water' | 'First Aid' | 'Stage' | 'Exit';

const QUICK_CHIPS: Array<{ label: QuickUtilityChip; iconCategory: PinCategory }> = [
  { label: 'Washroom', iconCategory: 'Washroom' },
  { label: 'Water', iconCategory: 'Water' },
  { label: 'First Aid', iconCategory: 'First Aid' },
  { label: 'Stage', iconCategory: 'Stage' },
  { label: 'Exit', iconCategory: 'Gate' },
];

interface UtilitySearchBarProps {
  pois: PoiNode[];
  customMarks?: CustomVisitorMark[];
  activeChip: QuickUtilityChip | null;
  activeMarkId?: string | null;
  onSelectPoi: (poi: PoiNode) => void;
  onSelectCustomMark?: (mark: CustomVisitorMark) => void;
  onDeleteCustomMark?: (markId: string) => void;
  onSelectUtilityChip: (chip: QuickUtilityChip) => void;
  parkingSlot?: React.ReactNode;
}

export function UtilitySearchBar({
  pois,
  customMarks = [],
  activeChip,
  activeMarkId = null,
  onSelectPoi,
  onSelectCustomMark,
  onDeleteCustomMark,
  onSelectUtilityChip,
  parkingSlot,
}: UtilitySearchBarProps) {
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);

  const matchedMarks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return customMarks;
    return customMarks.filter(
      (m) => m.name.toLowerCase().includes(q) || 'my pin'.includes(q),
    );
  }, [customMarks, query]);

  const matchedPois = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return pois
      .filter(
        (p) =>
          p.label.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q),
      )
      .slice(0, 6);
  }, [pois, query]);

  const showDropdown = focused && (matchedMarks.length > 0 || matchedPois.length > 0);

  return (
    <div className="w-full space-y-2 relative">
      {/* Compact Destination Search (Top of Visitor HUD) */}
      <div className="relative">
        <input
          type="search"
          value={query}
          onFocus={() => setFocused(true)}
          onBlur={() => setTimeout(() => setFocused(false), 160)}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search stage, washroom, gate, or my pins..."
          className="w-full bg-[#FFFFFF] border border-slate-200/80 text-[#0F172A] placeholder:text-[#64748B] rounded-lg px-3 py-2 text-xs font-medium focus:outline-none focus:bg-[#FFFFFF] focus:border-[#0055FF] focus:ring-1 focus:ring-[#0055FF] transition-colors"
        />

        {showDropdown && (
          <div className="absolute left-0 right-0 top-full mt-1.5 z-40 bg-[#FFFFFF] border border-slate-200/80 rounded-xl shadow-[0_8px_24px_rgba(15,23,42,0.14)] divide-y divide-slate-200/80 max-h-56 overflow-y-auto">
            {matchedMarks.map((mark) => (
              <div
                key={mark.id}
                className="px-3 py-2 flex items-center gap-2 text-xs hover:bg-[#E8EEF5] transition-colors"
              >
                <button
                  type="button"
                  onMouseDown={() => {
                    onSelectCustomMark?.(mark);
                    setQuery(mark.name);
                    setFocused(false);
                  }}
                  className="flex-1 min-w-0 flex items-center gap-2 text-left cursor-pointer"
                >
                  <span className="text-[#0D9488] shrink-0">
                    <CustomMarkPinIcon size={15} />
                  </span>
                  <span className="font-semibold truncate">{mark.name}</span>
                  <span className="font-mono-tech text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-[#0D9488] text-white ml-auto shrink-0">
                    MY PIN
                  </span>
                </button>
                {onDeleteCustomMark && (
                  <button
                    type="button"
                    title={`Remove ${mark.name}`}
                    aria-label={`Remove ${mark.name}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onDeleteCustomMark(mark.id);
                    }}
                    className="w-7 h-7 inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] text-[#64748B] hover:bg-[#FEE2E2] hover:text-[#DC2626] transition-colors cursor-pointer shrink-0"
                  >
                    <TrashIcon size={13} />
                  </button>
                )}
              </div>
            ))}

            {matchedPois.map((poi) => (
              <button
                key={poi.id}
                type="button"
                onMouseDown={() => {
                  onSelectPoi(poi);
                  setQuery(poi.label);
                  setFocused(false);
                }}
                className="w-full px-3 py-2 flex items-center gap-2 text-left text-xs hover:bg-[#E8EEF5] cursor-pointer transition-colors"
              >
                <TransitSymbol
                  category={poi.category}
                  customIcon={poi.customIcon}
                  size={15}
                />
                <span className="font-semibold">{poi.label}</span>
                <span className="font-mono-tech text-[10px] text-[#64748B] ml-auto uppercase">
                  {poi.category}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Horizontal 1-tap utility chips + saved custom mark chips */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
        {QUICK_CHIPS.map((chip) => {
          const isActive = activeChip === chip.label;
          return (
            <button
              key={chip.label}
              type="button"
              onClick={() => onSelectUtilityChip(chip.label)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 sm:px-3 rounded-lg text-xs font-semibold shrink-0 whitespace-nowrap cursor-pointer transition-colors ${
                isActive
                  ? 'bg-[#0F172A] text-white'
                  : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
              }`}
            >
              <TransitSymbol category={chip.iconCategory} size={13} />
              {chip.label}
            </button>
          );
        })}

        {customMarks.map((mark) => {
          const selected = activeMarkId === mark.id;
          return (
            <button
              key={`chip_${mark.id}`}
              type="button"
              onClick={() => onSelectCustomMark?.(mark)}
              title={`Route to ${mark.name}`}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold shrink-0 cursor-pointer transition-colors ${
                selected
                  ? 'bg-[#0D9488] text-white'
                  : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
              }`}
            >
              <CustomMarkPinIcon size={12} />
              <span className="max-w-[110px] truncate">{mark.name}</span>
            </button>
          );
        })}

        {parkingSlot}
      </div>
    </div>
  );
}
