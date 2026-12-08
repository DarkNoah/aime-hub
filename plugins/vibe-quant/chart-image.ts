import type { BasisMinute } from './rolling-basis.js';
import type { AtmIvPoint, GexResult } from './gex.js';
import type { Bar, Engine } from './shared.js';
import type { VolumeProfileData } from './volume-profile.js';

export interface ChartImageExtras {
  footprint?: import('./footprint.js').FootprintData;
  gex?: GexResult;
  atmIv?: AtmIvPoint[];
  volumeProfile?: VolumeProfileData;
  basis?: BasisMinute[];
  warnings: string[];
}

export interface ChartImageData extends ChartImageExtras {
  symbol: string;
  name?: string;
  priceTick?: number;
  duration: number;
  engine: Engine;
  bars: Bar[];
  /** Earlier bars warm up the indicators and stay outside the visible range. */
  firstVisible: number;
  indicators: string[];
}
