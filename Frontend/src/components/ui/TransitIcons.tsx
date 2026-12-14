import type { CustomPoiIcon, PinCategory } from '../../types/map';

export interface SymbolMeta {
  category: PinCategory;
  keywords: string;
}

export const SYMBOL_LIBRARY_META: readonly SymbolMeta[] = [
  { category: 'Stage', keywords: 'stage concert event show music' },
  { category: 'Food', keywords: 'food dining meal canteen' },
  { category: 'Water', keywords: 'water hydration bottle' },
  { category: 'Washroom', keywords: 'washroom wc toilet restroom bathroom' },
  { category: 'First Aid', keywords: 'medical first aid clinic hospital doctor' },
  { category: 'Registration', keywords: 'registration checkin badge counter' },
  { category: 'Help', keywords: 'help desk info information support' },
  { category: 'Parking', keywords: 'parking car vehicle bike lot' },
  { category: 'Charging', keywords: 'charging power outlet ev usb battery' },
  { category: 'Gate', keywords: 'gate entrance arch portal' },
  { category: 'Stairs', keywords: 'stairs steps floor access' },
  { category: 'Emergency', keywords: 'emergency evacuation alert danger' },
  { category: 'Store', keywords: 'store shop retail market stall boutique' },
  { category: 'Food Stall', keywords: 'food stall street snack booth' },
  { category: 'Cafe', keywords: 'cafe coffee tea chai beverage' },
  { category: 'Restaurant', keywords: 'restaurant dining eat kitchen bistro' },
  { category: 'Drinking Water', keywords: 'drinking water cooler fountain tap' },
  { category: 'Entry Gate', keywords: 'entry gate entrance checkpost welcome' },
  { category: 'Exit', keywords: 'exit way out egress leave' },
  { category: 'Ticket Counter', keywords: 'ticket counter pass booking box office' },
  { category: 'ATM', keywords: 'atm cash bank payment card upi money' },
  { category: 'Security', keywords: 'security guard police patrol check' },
  { category: 'Lost & Found', keywords: 'lost found baggage claim missing' },
  { category: 'Dustbin', keywords: 'dustbin trash bin waste recycle garbage' },
  { category: 'Lounge', keywords: 'lounge seating bench chair rest wait' },
  { category: 'Library', keywords: 'library books study read archive' },
  { category: 'Lab', keywords: 'lab laboratory science chemistry experiment' },
  { category: 'Classroom', keywords: 'classroom lecture room hall class' },
  { category: 'Hostel', keywords: 'hostel dorm stay bed residence room' },
  { category: 'Sports Ground', keywords: 'sports ground stadium field turf pitch' },
  { category: 'Prayer Room', keywords: 'temple prayer room chapel mosque worship' },
  { category: 'Bus Stop', keywords: 'bus stop transit coach transport' },
  { category: 'Auditorium', keywords: 'auditorium hall theater stage cinema' },
  { category: 'Exhibition', keywords: 'exhibition expo gallery showcase booth' },
  { category: 'Workshop', keywords: 'workshop maker tools lab craft' },
  { category: 'Seminar Hall', keywords: 'seminar hall talk keynote panel' },
  { category: 'Office', keywords: 'office admin department management' },
  { category: 'Reception', keywords: 'reception lobby front desk welcome' },
  { category: 'Meeting Room', keywords: 'meeting room conference boardroom' },
  { category: 'Cafeteria', keywords: 'cafeteria mess dining hall' },
  { category: 'Bakery', keywords: 'bakery pastry dessert bread sweets' },
  { category: 'Juice Bar', keywords: 'juice smoothie drinks bar' },
  { category: 'Pharmacy', keywords: 'pharmacy chemist medicine pills' },
  { category: 'Elevator', keywords: 'elevator lift accessible vertical' },
  { category: 'Ramp', keywords: 'ramp wheelchair accessible slope' },
  { category: 'Shuttle', keywords: 'shuttle golf cart buggy drop' },
  { category: 'Taxi Stand', keywords: 'taxi cab auto rickshaw pickup' },
  { category: 'Bike Rack', keywords: 'bike bicycle cycle stand' },
  { category: 'Lockers', keywords: 'lockers cloakroom luggage bag storage' },
  { category: 'WiFi Zone', keywords: 'wifi internet hotspot network' },
  { category: 'Baby Care', keywords: 'baby care nursing room family' },
  { category: 'Photo Spot', keywords: 'photo spot camera selfie viewpoint' },
  { category: 'Souvenir', keywords: 'souvenir gift merch merchandise shop' },
  { category: 'VIP Zone', keywords: 'vip zone lounge pass exclusive' },
  { category: 'Media Desk', keywords: 'media press broadcast interview' },
  { category: 'Fire Point', keywords: 'fire extinguisher hydrant safety' },
  { category: 'Assembly Point', keywords: 'assembly point muster safe zone' },
  { category: 'Garden', keywords: 'garden park tree lawn courtyard' },
] as const;

interface TransitSymbolProps {
  category: PinCategory;
  customIcon?: CustomPoiIcon;
  size?: number;
  className?: string;
}

/**
 * 58+ Geometric Transit & Venue Symbol Library (strict 24x24 viewBox) + Custom Icon support.
 */
export function TransitSymbol({
  category,
  customIcon,
  size = 18,
  className = '',
}: TransitSymbolProps) {
  if (customIcon?.kind === 'image' && customIcon.value) {
    return (
      <img
        src={customIcon.value}
        alt=""
        width={size}
        height={size}
        style={{ width: size, height: size }}
        className={`object-contain rounded-sm shrink-0 ${className}`}
      />
    );
  }
  if (customIcon?.kind === 'emoji' && customIcon.value) {
    return (
      <span
        style={{
          width: size,
          height: size,
          fontSize: Math.max(10, Math.round(size * 0.85)),
          lineHeight: 1,
        }}
        className={`inline-flex items-center justify-center font-bold select-none shrink-0 ${className}`}
        aria-hidden="true"
      >
        {customIcon.value}
      </span>
    );
  }

  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'square' as const,
    strokeLinejoin: 'miter' as const,
    className,
    'aria-hidden': true,
  };

  switch (category) {
    case 'Stage':
      // Symmetrical star inside crisp circle
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <polygon
            points="12,5.8 13.8,9.8 18.2,10.2 14.9,13.1 15.9,17.4 12,15.1 8.1,17.4 9.1,13.1 5.8,10.2 10.2,9.8"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );

    case 'Food':
      // Crossed fork & knife (high-contrast diagonal transit mark)
      return (
        <svg {...common}>
          <path d="M5 5l14 14" />
          <path d="M19 5L5 19" />
          <path d="M4 7l3-3M7 4l2 2M4 7l2 2" />
          <path d="M17 4l3 3-2.5 2.5" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'Water':
      // Solid Swiss water droplet with crisp inner highlight
      return (
        <svg {...common}>
          <path
            d="M12 3.5C12 3.5 6.2 10.4 6.2 14.6a5.8 5.8 0 0 0 11.6 0C17.8 10.4 12 3.5 12 3.5Z"
            fill="currentColor"
            stroke="none"
          />
          <path
            d="M9.6 14.8a2.5 2.5 0 0 0 2.4 2.4"
            stroke="#FFFFFF"
            strokeWidth={1.6}
          />
        </svg>
      );

    case 'Washroom':
      // Geometric WC rounded badge
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <path d="M6.4 9.2l1.2 5.6 1.7-4 1.7 4 1.2-5.6" />
          <path d="M17.6 10.2a2.2 2.2 0 0 0-3.2 1.8 2.2 2.2 0 0 0 3.2 1.8" />
        </svg>
      );

    case 'First Aid':
      // Solid dark medical square with high-contrast cutout cross
      return (
        <svg {...common}>
          <rect x="3.5" y="3.5" width="17" height="17" rx="3" fill="currentColor" stroke="none" />
          <path d="M12 7.5v9M7.5 12h9" stroke="#FFFFFF" strokeWidth={2.5} />
        </svg>
      );

    case 'Registration':
      // High-contrast desk & person silhouette
      return (
        <svg {...common}>
          <circle cx="12" cy="6.8" r="2.4" fill="currentColor" stroke="none" />
          <path d="M7.5 13.5a4.5 4.5 0 0 1 9 0z" fill="currentColor" stroke="none" />
          <rect x="4" y="14.5" width="16" height="5" rx="1" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'Help':
      // Solid circle with crisp info stem
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" fill="currentColor" stroke="none" />
          <circle cx="12" cy="8" r="1.15" fill="#FFFFFF" stroke="none" />
          <path d="M12 11.2v5.3" stroke="#FFFFFF" strokeWidth={2.1} />
        </svg>
      );

    case 'Parking':
      // Solid P square badge
      return (
        <svg {...common}>
          <rect x="3.5" y="3.5" width="17" height="17" rx="3" fill="currentColor" stroke="none" />
          <path
            d="M9.5 16.5v-9h3.4a2.5 2.5 0 0 1 0 5H9.5"
            stroke="#FFFFFF"
            strokeWidth={2.2}
          />
        </svg>
      );

    case 'Charging':
      // Solid symmetrical lightning bolt
      return (
        <svg {...common}>
          <polygon
            points="13.2,2.5 5.8,13.2 11.4,13.2 10.6,21.5 18.2,10.8 12.6,10.8"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );

    case 'Gate':
      // Architectural pillar + entry arrow
      return (
        <svg {...common}>
          <path d="M18 4v16" strokeWidth={2.4} />
          <path d="M14 5v2.5M14 16.5V19" />
          <path d="M4 12h10" />
          <path d="M10.5 8.5L14 12l-3.5 3.5" />
        </svg>
      );

    case 'Stairs':
      // Crisp 3-step transit profile
      return (
        <svg {...common}>
          <path d="M4 18h4v-4h4v-4h4V6h4" strokeWidth={2.1} />
          <path d="M4 18h16" strokeWidth={1.3} />
        </svg>
      );

    case 'Emergency':
      // Exit doorframe with running figure
      return (
        <svg {...common}>
          <path d="M14 4h6v16h-6" />
          <circle cx="8" cy="6.5" r="1.5" fill="currentColor" stroke="none" />
          <path d="M5 11.5l3-1.5 3 2 2.5-.5" />
          <path d="M8 10l-1.5 4.5-2 3.5" />
          <path d="M9.5 13.5l2 4.5" />
        </svg>
      );

    case 'Store':
    case 'Souvenir':
      return (
        <svg {...common}>
          <path d="M4 9l1.5-5h13L20 9v2a2 2 0 0 1-4 0 2 2 0 0 1-4 0 2 2 0 0 1-4 0 2 2 0 0 1-4 0V9z" />
          <path d="M5.5 13v7h13v-7" />
        </svg>
      );

    case 'Food Stall':
      return (
        <svg {...common}>
          <path d="M3.5 9h17l-1.5-4.5h-14L3.5 9z" />
          <path d="M5 9v10h14V9" />
          <path d="M5 14h14" />
        </svg>
      );

    case 'Cafe':
    case 'Juice Bar':
      return (
        <svg {...common}>
          <path d="M5 9h11v6a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4V9z" />
          <path d="M16 10h2.5a2 2 0 0 1 0 4H16" />
          <path d="M8 4v2.5M12 4v2.5" />
        </svg>
      );

    case 'Restaurant':
    case 'Cafeteria':
      return (
        <svg {...common}>
          <path d="M6 4v7a2.5 2.5 0 0 0 2.5 2.5V20" />
          <path d="M8.5 4v7M11 4v7" />
          <path d="M16.5 4v16M16.5 4c1.8 1.5 2.5 3.5 2.5 6h-2.5" />
        </svg>
      );

    case 'Drinking Water':
      return (
        <svg {...common}>
          <path d="M7 5h10l-1.4 14H8.4L7 5z" />
          <path d="M8 10h8" />
        </svg>
      );

    case 'Entry Gate':
      return (
        <svg {...common}>
          <path d="M4 19V7l8-3 8 3v12" />
          <path d="M9 19v-6h6v6" />
        </svg>
      );

    case 'Exit':
      return (
        <svg {...common}>
          <path d="M10 4H4v16h6" />
          <path d="M9 12h11M16.5 8.5L20 12l-3.5 3.5" />
        </svg>
      );

    case 'Ticket Counter':
      return (
        <svg {...common}>
          <path d="M3 8a2 2 0 0 0 2 2v4a2 2 0 0 0-2 2h18a2 2 0 0 0-2-2v-4a2 2 0 0 0 2-2H3z" />
          <path d="M10 8v8" strokeDasharray="2 2" />
        </svg>
      );

    case 'ATM':
      return (
        <svg {...common}>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="M3 10h18M7 15h3" />
        </svg>
      );

    case 'Security':
      return (
        <svg {...common}>
          <path d="M12 3l7.5 3v5.5c0 4.5-3.2 8-7.5 9.5-4.3-1.5-7.5-5-7.5-9.5V6L12 3z" />
          <path d="M9.5 12l2 2 3.5-4" />
        </svg>
      );

    case 'Lost & Found':
      return (
        <svg {...common}>
          <rect x="4" y="8" width="16" height="12" rx="2" />
          <path d="M9 8V5.5h6V8" />
          <path d="M12 12.5v3M12 17h.01" />
        </svg>
      );

    case 'Dustbin':
      return (
        <svg {...common}>
          <path d="M4 6h16M9 6V4h6v2M6.5 6l1 14h9l1-14M10 10v6M14 10v6" />
        </svg>
      );

    case 'Lounge':
      return (
        <svg {...common}>
          <path d="M5 13V8a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v5" />
          <path d="M3 13h18v4H3v-4zM6 17v3M18 17v3" />
        </svg>
      );

    case 'Library':
      return (
        <svg {...common}>
          <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H12v16H6.5A2.5 2.5 0 0 0 4 21V5.5z" />
          <path d="M20 5.5A2.5 2.5 0 0 0 17.5 3H12v16h5.5A2.5 2.5 0 0 1 20 21V5.5z" />
        </svg>
      );

    case 'Lab':
      return (
        <svg {...common}>
          <path d="M9 3h6M10 3v5.5L5.2 17.6A2 2 0 0 0 7 20h10a2 2 0 0 0 1.8-2.4L14 8.5V3" />
          <path d="M7.5 14h9" />
        </svg>
      );

    case 'Classroom':
    case 'Seminar Hall':
      return (
        <svg {...common}>
          <rect x="3.5" y="4.5" width="17" height="11" rx="1" />
          <path d="M8 20l4-4.5 4 4.5" />
        </svg>
      );

    case 'Hostel':
      return (
        <svg {...common}>
          <path d="M3 18V7M3 13h18v5M7 10.5a1.5 1.5 0 1 0 0 .01M10 13V9.5h8a3 3 0 0 1 3 3.5" />
        </svg>
      );

    case 'Sports Ground':
      return (
        <svg {...common}>
          <rect x="3" y="5" width="18" height="14" rx="1.5" />
          <path d="M12 5v14" />
          <circle cx="12" cy="12" r="2.8" />
        </svg>
      );

    case 'Prayer Room':
      return (
        <svg {...common}>
          <path d="M12 4l4 4v12H8V8l4-4z" />
          <path d="M5 20V11h3M16 11h3v9M12 20v-4" />
        </svg>
      );

    case 'Bus Stop':
    case 'Shuttle':
      return (
        <svg {...common}>
          <rect x="5" y="4" width="14" height="13" rx="2" />
          <path d="M5 12h14M8 17v2.5M16 17v2.5M8.5 14.5h.01M15.5 14.5h.01" />
        </svg>
      );

    case 'Auditorium':
    case 'Exhibition':
      return (
        <svg {...common}>
          <path d="M4 18V7l8-3 8 3v11" />
          <path d="M8 18v-5h8v5M4 18h16" />
        </svg>
      );

    case 'Workshop':
      return (
        <svg {...common}>
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l2.8-2.8a5 5 0 0 1-6.9 6.9L7 20l-3-3 6.6-6.6a5 5 0 0 1 6.9-6.9l-2.8 2.8z" />
        </svg>
      );

    case 'Office':
    case 'Reception':
    case 'Meeting Room':
      return (
        <svg {...common}>
          <rect x="4" y="4" width="16" height="16" rx="1.5" />
          <path d="M9 8h2M13 8h2M9 12h2M13 12h2M10 20v-4h4v4" />
        </svg>
      );

    case 'Bakery':
      return (
        <svg {...common}>
          <path d="M5 14c0-4 3-7 7-7s7 3 7 7H5z" />
          <path d="M4 17h16" />
        </svg>
      );

    case 'Pharmacy':
      return (
        <svg {...common}>
          <rect x="4" y="4" width="16" height="16" rx="3" />
          <path d="M12 8v8M8 12h8" strokeWidth={2.4} />
        </svg>
      );

    case 'Elevator':
      return (
        <svg {...common}>
          <rect x="5" y="3.5" width="14" height="17" rx="1.5" />
          <path d="M12 7l-2.5 3h5L12 7zM12 17l-2.5-3h5L12 17z" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'Ramp':
      return (
        <svg {...common}>
          <path d="M4 18L20 9v9H4z" />
        </svg>
      );

    case 'Taxi Stand':
      return (
        <svg {...common}>
          <path d="M5 13l2-5h10l2 5v5H5v-5z" />
          <path d="M9.5 6h5M8 18v2M16 18v2" />
        </svg>
      );

    case 'Bike Rack':
      return (
        <svg {...common}>
          <circle cx="6.5" cy="15.5" r="3" />
          <circle cx="17.5" cy="15.5" r="3" />
          <path d="M6.5 15.5L10.5 9h4l3 6.5M10.5 9l1.5 6.5" />
        </svg>
      );

    case 'Lockers':
      return (
        <svg {...common}>
          <rect x="6" y="10" width="12" height="10" rx="2" />
          <path d="M8.5 10V7a3.5 3.5 0 0 1 7 0v3" />
        </svg>
      );

    case 'WiFi Zone':
      return (
        <svg {...common}>
          <path d="M4 9.5a11 11 0 0 1 16 0M7.5 13a6.5 6.5 0 0 1 9 0" />
          <circle cx="12" cy="17.5" r="1.3" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'Baby Care':
      return (
        <svg {...common}>
          <circle cx="12" cy="7.5" r="3" />
          <path d="M6.5 19a5.5 5.5 0 0 1 11 0" />
          <circle cx="18" cy="6" r="1.5" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'Photo Spot':
      return (
        <svg {...common}>
          <path d="M4 8h3.5l1.5-2.5h6L16.5 8H20v11H4V8z" />
          <circle cx="12" cy="13.5" r="3" />
        </svg>
      );

    case 'VIP Zone':
      return (
        <svg {...common}>
          <path d="M4 17l2-9 6 4 6-4 2 9H4z" />
        </svg>
      );

    case 'Media Desk':
      return (
        <svg {...common}>
          <rect x="9" y="4" width="6" height="9" rx="3" />
          <path d="M6 12a6 6 0 0 0 12 0M12 18v3M9 21h6" />
        </svg>
      );

    case 'Fire Point':
      return (
        <svg {...common}>
          <path d="M12 3.5c2 3 5 5.5 5 10a5 5 0 0 1-10 0c0-3 1.5-5.5 3-7.5 0 2 1 3 2 3z" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'Assembly Point':
      return (
        <svg {...common}>
          <path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4" />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
        </svg>
      );

    case 'Garden':
      return (
        <svg {...common}>
          <circle cx="12" cy="9" r="5" />
          <path d="M12 14v6M8.5 20h7" />
        </svg>
      );

    case 'Custom':
    default:
      return (
        <svg {...common}>
          <polygon points="12,3.5 14.4,9.2 20.5,9.7 15.8,13.7 17.3,19.7 12,16.5 6.7,19.7 8.2,13.7 3.5,9.7 9.6,9.2" />
        </svg>
      );
  }
}

export function PinBadge({
  category,
  customIcon,
  selected = false,
  size = 'md',
}: {
  category: PinCategory;
  customIcon?: CustomPoiIcon;
  selected?: boolean;
  size?: 'sm' | 'md';
}) {
  const dim = size === 'sm' ? 'w-8 h-8' : 'w-9 h-9';
  const iconPx = size === 'sm' ? 16 : 18;
  return (
    <span
      className={`inline-flex items-center justify-center shrink-0 rounded-lg border border-slate-200 transition-colors duration-150 ${dim} ${
        selected
          ? 'bg-[#0055FF] text-white border-[#0055FF]'
          : 'bg-[#FFFFFF] text-[#0F172A]'
      }`}
    >
      <TransitSymbol category={category} customIcon={customIcon} size={iconPx} />
    </span>
  );
}

interface IconProps {
  size?: number;
  className?: string;
}

export function BrandMarkIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="9.5" stroke="#0055FF" strokeWidth={2} />
      <polygon points="12,5.5 15.5,12 12,18.5 8.5,12" fill="#0D9488" />
      <circle cx="12" cy="12" r="1.8" fill="#FFFFFF" />
    </svg>
  );
}

export function SelectToolIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <path d="M5 3l14 8-6.2 1.8L10 19 5 3z" strokeLinejoin="miter" />
    </svg>
  );
}

export function ScanRegionIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4" />
      <rect x="8" y="8" width="8" height="8" strokeDasharray="2 2" />
    </svg>
  );
}

export function DesireAreaIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className} aria-hidden="true">
      <path d="M6 3v14a1 1 0 0 0 1 1h14" />
      <path d="M3 6h14a1 1 0 0 1 1 1v14" />
      <rect x="9" y="9" width="6" height="6" strokeDasharray="2 2" stroke="#0055FF" />
    </svg>
  );
}

export function DropPinIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <path d="M12 21s-6-5.6-6-10.5a6 6 0 1 1 12 0C18 15.4 12 21 12 21z" />
      <circle cx="12" cy="10.5" r="2" />
    </svg>
  );
}

export function DrawPathIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <circle cx="5" cy="18" r="2.2" />
      <circle cx="12" cy="8" r="2.2" />
      <circle cx="19" cy="14" r="2.2" />
      <path d="M6.4 16.1L10.6 9.9M13.7 9.5l3.6 3" />
    </svg>
  );
}

export function BlockPathIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M6.2 6.2l11.6 11.6" />
    </svg>
  );
}

export function UndoIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <path d="M9 8H4V3" />
      <path d="M4 8a8 8 0 1 1 2.2 10.6" />
    </svg>
  );
}

export function CrosshairTargetIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <circle cx="12" cy="12" r="6.5" />
      <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function LayersIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <polygon points="12,3 21,8 12,13 3,8" />
      <path d="M3 12.5l9 5 9-5" />
      <path d="M3 17l9 5 9-5" />
    </svg>
  );
}

export function TrashIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <path d="M4 6h16" />
      <path d="M9 6V4h6v2" />
      <path d="M6 6l1 14h10l1-14" />
      <path d="M10 10v6M14 10v6" />
    </svg>
  );
}

export function WalkGpsIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <circle cx="13" cy="4.5" r="1.75" />
      <path d="M9 11l3.5-2.5 2.5 2 3 .5" />
      <path d="M12.5 8.5L11 14l-3 6" />
      <path d="M11 14l4 2.5 1 3.5" />
    </svg>
  );
}

export function GridSymbolsIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1" />
    </svg>
  );
}

export function ChevronDownIcon({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="square" className={className}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

export function EditPencilIcon({ size = 14, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className}>
      <path d="M16.5 3.5l4 4L8 20H4v-4L16.5 3.5z" />
      <path d="M13.5 6.5l4 4" />
    </svg>
  );
}

export function PlayNavIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <polygon points="7,4.5 20,12 7,19.5" fill="currentColor" />
    </svg>
  );
}

export function CloseXIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="square" className={className} aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

export function CheckIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="square" className={className} aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7" />
    </svg>
  );
}

export function AccessibleIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className} aria-hidden="true">
      <circle cx="13" cy="5" r="1.75" fill="currentColor" stroke="none" />
      <path d="M12.5 8.5v5.5h5l1.5 4.5" />
      <path d="M12.5 11.5h4" />
      <path d="M10.5 13a4.5 4.5 0 1 0 4.2 6" />
    </svg>
  );
}

export function PinPlusIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" className={className} aria-hidden="true">
      <path d="M12 20.5s-5.5-5-5.5-9.8a5.5 5.5 0 1 1 11 0c0 4.8-5.5 9.8-5.5 9.8z" />
      <path d="M12 8.2v5M9.5 10.7h5" />
    </svg>
  );
}

export function DownloadIcon({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="square" className={className} aria-hidden="true">
      <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M4.5 19.5h15" />
    </svg>
  );
}

export function CustomMarkPinIcon({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="square" className={className} aria-hidden="true">
      <path d="M12 20.5s-5.5-5-5.5-9.8a5.5 5.5 0 1 1 11 0c0 4.8-5.5 9.8-5.5 9.8z" fill="currentColor" stroke="none" />
      <circle cx="12" cy="10.7" r="2.2" fill="#FFFFFF" stroke="none" />
    </svg>
  );
}

export function UserAccountIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 19.5c0-3.3 3.1-5.5 7-5.5s7 2.2 7 5.5" />
    </svg>
  );
}

export function MapOutlineIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 6.5l6-2.5 6 2.5 6-2.5v13.5l-6 2.5-6-2.5-6 2.5V6.5z" />
      <path d="M9 4v13.5M15 6.5V20" />
    </svg>
  );
}

export function CloudMapIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M6.5 15.5h11a3.5 3.5 0 0 0 .4-6.98A5 5 0 0 0 8.2 7.4 4 4 0 0 0 6.5 15.5z" />
      <path d="M5 19h14M12 15.5V19" />
    </svg>
  );
}

export function HelpQuestionIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9.3 9a3 3 0 0 1 5.6 1.5c0 2-2.9 2.4-2.9 4.2" />
      <circle cx="12" cy="18" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CompassGuideIcon({ size = 18, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <polygon points="15.2,8.8 13.3,13.3 8.8,15.2 10.7,10.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CopyLinkIcon({ size = 16, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function WhatsAppShareIcon({ size = 17, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
    </svg>
  );
}

export function CalendarIcon({ size = 20, className = '' }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="16" rx="2.5" />
      <path d="M8 2.5v4M16 2.5v4M3.5 9.5h17" />
    </svg>
  );
}
