import { useEffect, useRef } from 'react';
import type { Point2D } from '../../types/map';
import { distanceMeters } from '../../engine/graphCompiler';
import type { RouteResult } from '../../engine/pathfinder';
import { CloseXIcon, PlayNavIcon, TrashIcon } from '../ui/TransitIcons';

interface TurnByTurnBannerProps {
  route: RouteResult | null;
  visitorPosition: Point2D | null;
  navigationActive: boolean;
  canRemoveCustomPin?: boolean;
  onRemoveCustomPin?: () => void;
  onStartNavigation: () => void;
  onClearRoute: () => void;
}

export function TurnByTurnBanner({
  route,
  visitorPosition,
  navigationActive,
  canRemoveCustomPin = false,
  onRemoveCustomPin,
  onStartNavigation,
  onClearRoute,
}: TurnByTurnBannerProps) {
  const vibratedStepKeyRef = useRef<string | null>(null);

  const primaryStep = route?.reachable ? route.steps[0] ?? null : null;

  useEffect(() => {
    if (!navigationActive || !primaryStep || !visitorPosition || !route?.reachable) return;
    if (primaryStep.maneuver === 'arrive') return;
    const distToTurn = distanceMeters(visitorPosition, primaryStep.point);
    const stepKey = `${route.targetLabel}:${primaryStep.point.x},${primaryStep.point.y}`;
    if (distToTurn <= 10 && vibratedStepKeyRef.current !== stepKey) {
      vibratedStepKeyRef.current = stepKey;
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(65);
      }
    }
  }, [navigationActive, primaryStep, visitorPosition, route]);

  if (!route) return null;

  return (
    <div
      role="region"
      aria-label={navigationActive ? 'Active Turn-by-Turn Navigation' : 'Route Preview'}
      className="w-full rounded-xl bg-[#0F172A] text-[#FFFFFF] shadow-[0_10px_28px_rgba(15,23,42,0.28)] pt-3 pb-3.5 px-4"
    >
      {route.reachable ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="font-mono-tech text-[11px] font-semibold text-[#5EEAD4] uppercase tracking-wide truncate">
              TO {route.targetLabel} · {Math.round(route.totalDistance)}m
            </p>
            <p className="text-sm sm:text-base font-bold text-[#FFFFFF] leading-snug mt-0.5 truncate">
              {primaryStep ? primaryStep.instruction : `Proceed to ${route.targetLabel}`}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
            {!navigationActive && canRemoveCustomPin && onRemoveCustomPin && (
              <button
                type="button"
                onClick={onRemoveCustomPin}
                title="Remove Pin"
                aria-label="Remove Pin"
                className="h-10 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#1E293B] text-[#FCA5A5] border border-slate-600/80 hover:bg-[#DC2626] hover:text-white hover:border-[#DC2626] text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer"
              >
                <TrashIcon size={15} />
                <span>Remove Pin</span>
              </button>
            )}
            {!navigationActive && (
              <button
                type="button"
                onClick={onStartNavigation}
                title="Start Navigation"
                aria-label="Start Navigation"
                className="w-10 h-10 inline-flex items-center justify-center rounded-lg bg-[#0055FF] text-white hover:bg-[#0044CC] transition-colors cursor-pointer"
              >
                <PlayNavIcon size={18} />
              </button>
            )}
            <button
              type="button"
              onClick={onClearRoute}
              title={navigationActive ? 'End Navigation' : 'Cancel Route'}
              aria-label={navigationActive ? 'End Navigation' : 'Cancel Route'}
              className="w-10 h-10 inline-flex items-center justify-center rounded-lg bg-[#1E293B] text-[#FFFFFF] hover:bg-[#334155] transition-colors cursor-pointer"
            >
              <CloseXIcon size={18} />
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="font-mono-tech text-[11px] font-bold text-[#5EEAD4] uppercase">
              ROUTE UNAVAILABLE
            </p>
            <p className="text-xs text-[#CBD5E1] mt-0.5 truncate">{route.reason}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {!navigationActive && canRemoveCustomPin && onRemoveCustomPin && (
              <button
                type="button"
                onClick={onRemoveCustomPin}
                title="Remove Pin"
                aria-label="Remove Pin"
                className="h-10 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#1E293B] text-[#FCA5A5] border border-slate-600/80 hover:bg-[#DC2626] hover:text-white hover:border-[#DC2626] text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer"
              >
                <TrashIcon size={15} />
                <span>Remove Pin</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClearRoute}
              title="Close Route Notice"
              aria-label="Close Route Notice"
              className="w-10 h-10 inline-flex items-center justify-center rounded-lg bg-[#1E293B] text-[#FFFFFF] hover:bg-[#334155] transition-colors cursor-pointer shrink-0"
            >
              <CloseXIcon size={18} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
