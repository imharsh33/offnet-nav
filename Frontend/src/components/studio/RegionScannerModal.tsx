import { useState } from 'react';
import type { DesiredBounds, LatLngTuple } from '../../types/map';
import {
  DEFAULT_SCAN_RADIUS_METERS,
  MAX_SCAN_SPAN_METERS,
  createBlankCanvasMap,
  fetchOsmVenueArea,
  isNullIsland,
  scanVenueWithOverpass,
  type ScanResult,
} from '../../engine/overpassScanner';
import { requestStrictLiveGpsFix } from '../../engine/positioning';
import { StatusTag, SwissButton } from '../ui/SwissPrimitives';

interface RegionScannerModalProps {
  initialCenter: LatLngTuple;
  customDesiredBounds?: DesiredBounds | null;
  onLiveLocationLocked?: (latLng: LatLngTuple, accuracyMeters: number) => void;
  onErrorToast?: (message: string) => void;
  onClose: () => void;
  onScanComplete: (result: ScanResult) => void;
}

export function RegionScannerModal({
  initialCenter,
  customDesiredBounds = null,
  onLiveLocationLocked,
  onErrorToast,
  onClose,
  onScanComplete,
}: RegionScannerModalProps) {
  const [radiusM, setRadiusM] = useState(DEFAULT_SCAN_RADIUS_METERS);
  const [includeAmenities, setIncludeAmenities] = useState(true);
  const [locatingGps, setLocatingGps] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [telemetryBadge, setTelemetryBadge] = useState<string | null>(null);
  const [isErrorStatus, setIsErrorStatus] = useState(false);

  const hasCustomDesireArea = Boolean(
    customDesiredBounds &&
      customDesiredBounds.maxLat > customDesiredBounds.minLat &&
      customDesiredBounds.maxLng > customDesiredBounds.minLng &&
      !isNullIsland(initialCenter[0], initialCenter[1]),
  );

  const handleScanCustomDesireArea = async () => {
    if (!customDesiredBounds) return;
    setIsErrorStatus(false);
    setTelemetryBadge('DESIRE AREA BOUNDS ACTIVE');
    setScanning(true);
    setStatusMsg('Scanning OpenStreetMap vectors inside Desire Area...');

    try {
      const result = await scanVenueWithOverpass(
        {
          south: customDesiredBounds.minLat,
          west: customDesiredBounds.minLng,
          north: customDesiredBounds.maxLat,
          east: customDesiredBounds.maxLng,
        },
        {
          includeStarterAmenities: includeAmenities,
          onStatus: (msg) => setStatusMsg(msg),
        },
      );

      if (result.source === 'blank-canvas') {
        const msg =
          result.fallbackReason ??
          '0 vectors found inside selected Desire Area — adjust bounds or try Blank Grid';
        setIsErrorStatus(true);
        setStatusMsg(msg);
        onErrorToast?.(msg);
        return;
      }

      onScanComplete(result);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Scan failed — try again or use Blank Grid';
      setIsErrorStatus(true);
      setStatusMsg(msg);
      onErrorToast?.(msg);
    } finally {
      setScanning(false);
    }
  };

  const handleScanMyLiveLocation = async () => {
    setLocatingGps(true);
    setIsErrorStatus(false);
    setTelemetryBadge(null);
    setStatusMsg('Acquiring live GPS location...');

    try {
      const gps = await requestStrictLiveGpsFix({ timeoutMs: 10_000 });

      setLocatingGps(false);

      if (!gps.ok || !gps.latLng) {
        const errMsg =
          gps.reason ||
          'GPS permission denied or unavailable — enable precise location and try again.';
        setIsErrorStatus(true);
        setStatusMsg(errMsg);
        onErrorToast?.(errMsg);
        return;
      }

      const [liveLat, liveLng] = gps.latLng;
      const accuracy = gps.accuracyMeters ?? 999;
      onLiveLocationLocked?.([liveLat, liveLng], accuracy);

      setTelemetryBadge(
        accuracy <= 25
          ? `GPS LOCK (±${Math.round(accuracy)}M)`
          : `LIVE FIX (±${Math.round(accuracy)}M) • ${liveLat.toFixed(5)}, ${liveLng.toFixed(5)}`,
      );

      setScanning(true);
      setStatusMsg(
        `Scanning OpenStreetMap vectors around ${liveLat.toFixed(5)}, ${liveLng.toFixed(5)}...`,
      );

      const result = await fetchOsmVenueArea(liveLat, liveLng, radiusM, {
        includeStarterAmenities: includeAmenities,
        onStatus: (msg) => setStatusMsg(msg),
      });

      if (result.source === 'blank-canvas') {
        const msg =
          result.fallbackReason ??
          `0 vectors within ${radiusM}m of (${liveLat.toFixed(4)}, ${liveLng.toFixed(4)})`;
        setIsErrorStatus(true);
        setStatusMsg(msg);
        onErrorToast?.(msg);
        return;
      }

      onScanComplete({
        ...result,
        accuracyMeters: accuracy,
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Scan failed — try again or use Blank Grid';
      setIsErrorStatus(true);
      setStatusMsg(msg);
      onErrorToast?.(msg);
    } finally {
      setLocatingGps(false);
      setScanning(false);
    }
  };

  const handleBlankCanvas = () => {
    onScanComplete(
      createBlankCanvasMap(
        initialCenter,
        'Ready on blank metric grid',
      ),
    );
  };

  const diameterM = radiusM * 2;
  const previewSidePx = Math.max(
    56,
    Math.round((diameterM / MAX_SCAN_SPAN_METERS) * 160),
  );
  const busy = scanning || locatingGps;

  return (
    <div
      className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-center justify-center p-4"
      onClick={() => !busy && onClose()}
    >
      <div
        className="bg-[#FFFFFF] border border-slate-200/80 shadow-[0_12px_32px_rgba(15,23,42,0.18)] rounded-xl w-full max-w-md p-4 space-y-4 text-[#0F172A]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200/80 pb-2.5">
          <div>
            <h2 className="text-sm font-bold uppercase tracking-wide">
              Scan Venue Area
            </h2>
            <p className="font-mono-tech text-[11px] text-[#64748B]">
              LIVE GPS OVERPASS SCAN · MAX 2 KM × 2 KM
            </p>
          </div>
          <button
            type="button"
            aria-label="Close scanner"
            disabled={busy}
            onClick={onClose}
            className="w-8 h-8 inline-flex items-center justify-center bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] rounded-lg text-sm font-bold cursor-pointer disabled:opacity-40 transition-colors"
          >
            ×
          </button>
        </div>

        {/* Visual Bounding Box Frame */}
        <div className="bg-[#F4F7FA] rounded-lg p-3.5 flex flex-col items-center justify-center gap-2">
          <div
            style={{
              width: `${previewSidePx}px`,
              height: `${Math.round(previewSidePx * 0.65)}px`,
            }}
            className="border-2 border-dashed border-[#0D9488] bg-[#0D9488]/10 flex items-center justify-center transition-all duration-150 ease-out"
          >
            <span className="font-mono-tech text-[11px] font-bold text-[#0D9488] bg-[#FFFFFF] border border-[#0D9488] rounded px-1.5 py-0.5">
              R={radiusM}m ({diameterM}m)
            </span>
          </div>
          <StatusTag tone="teal">CENTERED ON LIVE YOU POSITION</StatusTag>
        </div>

        {/* Scan Radius (200m to 1000m, default 600m) */}
        <label className="flex flex-col gap-1.5 text-xs font-semibold">
          <span className="flex justify-between">
            <span>Scan Radius</span>
            <span className="font-mono-tech">{radiusM}m</span>
          </span>
          <input
            type="range"
            min={200}
            max={MAX_SCAN_SPAN_METERS / 2}
            step={50}
            value={radiusM}
            onChange={(e) => setRadiusM(Number(e.target.value))}
            disabled={busy}
            className="accent-[#0055FF]"
          />
        </label>

        <label className="flex items-center justify-between gap-2 text-xs font-medium bg-[#E8EEF5] rounded-lg px-3 py-2.5 cursor-pointer">
          <span>Import campus landmarks &amp; amenities</span>
          <input
            type="checkbox"
            checked={includeAmenities}
            onChange={(e) => setIncludeAmenities(e.target.checked)}
            disabled={busy}
            className="accent-[#0F172A]"
          />
        </label>

        {telemetryBadge && (
          <div className="font-mono-tech text-[11px] rounded-lg px-2.5 py-1.5 bg-[#E8EEF5] text-[#0F172A]">
            {telemetryBadge}
          </div>
        )}

        {statusMsg && (
          <p
            className={`font-mono-tech text-[11px] rounded-lg px-2.5 py-2 ${
              isErrorStatus
                ? 'bg-[#E8EEF5] text-[#0F172A] border border-slate-300'
                : 'bg-[#E8EEF5] text-[#0F172A]'
            }`}
          >
            {statusMsg}
          </p>
        )}

        {/* Two Clean Actions */}
        <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-slate-200/80">
          <button
            type="button"
            onClick={() => {
              void (hasCustomDesireArea
                ? handleScanCustomDesireArea()
                : handleScanMyLiveLocation());
            }}
            disabled={busy}
            className="flex-1 inline-flex items-center justify-center bg-[#0055FF] text-white hover:bg-[#0044CC] rounded-lg px-3 py-2 sm:px-4 sm:py-2.5 text-xs sm:text-sm font-semibold whitespace-nowrap transition-colors cursor-pointer disabled:opacity-45"
          >
            {locatingGps
              ? 'Acquiring live GPS location...'
              : scanning
                ? 'Scanning OpenStreetMap...'
                : hasCustomDesireArea
                  ? 'Scan Desire Area'
                  : 'Scan My Live Location'}
          </button>

          <SwissButton
            variant="surface"
            onClick={() => handleBlankCanvas()}
            disabled={busy}
            className="flex-1 py-2 sm:py-2.5"
          >
            Start With Blank Grid
          </SwissButton>
        </div>
      </div>
    </div>
  );
}
