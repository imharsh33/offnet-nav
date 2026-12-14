import type { Point2D, PrivateParkingPin } from '../../types/map';
import { distanceMeters } from '../../engine/graphCompiler';
import { CloseXIcon, PinPlusIcon } from '../ui/TransitIcons';

export function ParkingChip({
  parkingPin,
  placingMode,
  onOpenComposer,
  onRouteToVehicle,
}: {
  parkingPin: PrivateParkingPin | null;
  placingMode: boolean;
  onOpenComposer: () => void;
  onRouteToVehicle: () => void;
}) {
  if (parkingPin) {
    return (
      <button
        type="button"
        onClick={onRouteToVehicle}
        title="Route to Saved Spot / Vehicle"
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 sm:px-3 bg-[#0055FF] text-white rounded-lg text-xs font-semibold shrink-0 whitespace-nowrap cursor-pointer hover:bg-[#0044CC] transition-colors"
      >
        <span className="font-mono-tech font-bold">P</span>
        {parkingPin.note || 'Find Car'}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onOpenComposer}
      title="Mark Location / Parking"
      className={`inline-flex items-center gap-1 px-2.5 py-1.5 sm:px-3 rounded-lg text-xs font-semibold shrink-0 whitespace-nowrap cursor-pointer transition-colors ${
        placingMode
          ? 'bg-[#0D9488] text-white'
          : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
      }`}
    >
      <PinPlusIcon size={13} />
      <span>Save Spot</span>
    </button>
  );
}

export function ReachedVehicleBanner({
  parkingPin,
  visitorPosition,
  onClearPin,
}: {
  parkingPin: PrivateParkingPin | null;
  visitorPosition: Point2D | null;
  onClearPin: () => void;
}) {
  const distanceToVehicle =
    parkingPin && visitorPosition
      ? distanceMeters(visitorPosition, parkingPin)
      : null;
  const within5m = distanceToVehicle !== null && distanceToVehicle <= 5;

  if (!within5m || !parkingPin) return null;

  return (
    <div className="rounded-xl bg-[#0055FF] text-white shadow-[0_8px_24px_rgba(15,23,42,0.18)] px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
      <span className="font-semibold">
        Reached {parkingPin.note || 'Saved Spot'} ({distanceToVehicle!.toFixed(1)}m)?
      </span>
      <button
        type="button"
        onClick={onClearPin}
        title="Clear Saved Spot"
        aria-label="Clear Saved Spot"
        className="w-8 h-8 inline-flex items-center justify-center rounded-lg bg-[#FFFFFF] text-[#0F172A] hover:bg-[#E8EEF5] cursor-pointer shrink-0 transition-colors"
      >
        <CloseXIcon size={15} />
      </button>
    </div>
  );
}
