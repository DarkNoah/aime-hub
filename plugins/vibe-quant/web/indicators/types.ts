import type { Bar } from '../../shared.js';
import type { VolumeProfileData } from '../../volume-profile.js';
import type { BasisMinute } from '../../rolling-basis.js';
import type { AtmIvPoint, GexResult } from '../../gex.js';

export interface IndicatorContext {
  pricePrecision?: number;
  footprint?: import('../../footprint.js').FootprintData;
  gex?: GexResult;
  atmIv?: ReadonlyMap<number, AtmIvPoint>;
  volumeProfile?: VolumeProfileData;
  basis?: ReadonlyMap<number, BasisMinute>;
}

export type IndicatorType = 'main' | 'sub';
export type IndicatorValue = string | number | boolean;
export type IndicatorParameters = Record<string, IndicatorValue>;

interface ParameterBase {
  key: string;
  label: string;
  description?: string;
  group?: string;
}

export type IndicatorParameter =
  | (ParameterBase & {
      type: 'number';
      default: number;
      min?: number;
      max?: number;
      integer?: boolean;
      step?: number;
    })
  | (ParameterBase & {
      type: 'select';
      default: string;
      options: readonly { value: string; label: string }[];
    })
  | (ParameterBase & { type: 'color'; default: string; alpha?: boolean })
  | (ParameterBase & { type: 'time'; default: string })
  | (ParameterBase & { type: 'boolean'; default: boolean });

/** A missing value is a warm-up/whitespace point, never a fabricated zero. */
export interface IndicatorPoint {
  time: number;
  value?: number;
  color?: string;
}

/** Scripts own both their calculation and display style; the host owns series. */
export interface IndicatorPlot {
  id: string;
  type: 'line' | 'area' | 'histogram';
  title: string;
  color: string;
  topColor?: string;
  bottomColor?: string;
  lineWidth?: 1 | 2 | 3 | 4;
  data: IndicatorPoint[];
  zeroLine?: boolean;
  dashed?: boolean;
  lineStyle?: 'solid' | 'dashed' | 'dotted';
  percentAxis?: 'left';
  percentAxisPrecision?: number;
  /** Place behind candlesticks in the pane (e.g. dual-Y-axis background overlay). */
  background?: boolean;
  referenceLines?: { value: number; color: string }[];
  /** Decorations attached to this plot's pane and value scale. */
  overlay?: IndicatorPlotOverlay;
}

export type IndicatorFill = {
  color: string;
  gradient?: {
    top: number;
    bottom: number;
    topColor: string;
    bottomColor: string;
  };
} & (
  | { kind: 'band'; top: number; bottom: number }
  | { kind: 'area'; data: { index: number; upper?: number; lower?: number }[] }
);

export interface IndicatorPlotOverlay {
  drawings: IndicatorDrawing[];
  fills: IndicatorFill[];
  valueRange?: { min: number; max: number };
}

/** Series-pane drawings; coordinates are indices in the loaded bar window. */
export interface IndicatorDrawing {
  id: string;
  kind: 'line' | 'box' | 'label' | 'marker';
  markerShape?: 'triangle' | 'outline' | 'chevron';
  avoidOverlap?: boolean;
  candleArrow?: boolean;
  from: number;
  to: number;
  top: number;
  bottom: number;
  color: string;
  style?: string;
  lineWidth?: number;
  border?: boolean;
  /** Extend the drawing to the left edge of the pane, like Pine extend.both. */
  extendLeft?: boolean;
  extendRight?: boolean;
  text?: string;
  /** Show the rightmost visible interval's prices on the series scale. */
  priceAxisLabel?: string;
  /** Optional filled background for compact event badges. */
  labelBackground?: string;
  /** A pentagonal badge with its full-width pointed edge facing the price anchor. */
  labelPointer?: boolean;
  labelIndex?: number;
  /** Keep live strategy labels inside the price pane. */
  clampLabel?: boolean;
  /** Pin a snapshot label to the visible right end of its reference line. */
  rightEdgeLabel?: boolean;
  labelPrice?: number;
  align?: 'above' | 'below' | 'left' | 'line-end';
  size?: string;
}

export interface IndicatorOverlay {
  footprint?: import('./main/footprint/draw.js').FootprintLayer;
  gexProfile?: import('./main/gex/draw.js').GexProfileLayer;
  drawings: IndicatorDrawing[];
  candleColors?: (string | undefined)[];
  warnings?: string[];
  dashboards?: IndicatorDashboard[];
}

export interface GexSummary {
  tenor: string;
  time: string;
  currency?: 'USDT';
  futureProduct?: string;
  net: number | null;
  gross: number | null;
  call: number | null;
  put: number | null;
  spot: number;
  future: number;
  basis: number;
  callWall: number | null;
  putWall: number | null;
  flip: number | null;
  atmIv: number | null;
  skew: number | null;
  atmGamma: number | null;
  atmContract: string | null;
  covered: number;
  contracts: number;
  expiries: string[];
  showDetails: boolean;
  digits: number;
}

export interface IndicatorDashboard {
  id: string;
  title: string;
  position: 'top-left' | 'top-right' | 'right-center' | 'top-center';
  rows: { label: string; value: string; status?: boolean }[];
  note?: string;
  resizable?: boolean;
  gexSummary?: GexSummary;
}

export interface IndicatorDefinition {
  id: string;
  type: IndicatorType;
  name: string;
  description: string;
  source?: { name: string; url?: string };
  parameters: readonly IndicatorParameter[];
  defaultVisible: boolean;
  requiresCandles?: boolean;
  priceFormat?: 'price' | 'volume' | 'oscillator' | 'percent' | 'bp';
  contextKey?: keyof IndicatorContext;
  /** A second scale and pane controlled by the same indicator and settings. */
  companionPane?: Pick<
    IndicatorDefinition,
    | 'id'
    | 'type'
    | 'render'
    | 'renderOverlay'
    | 'precision'
    | 'priceFormat'
    | 'contextKey'
    | 'paneWeight'
  >;
  precision?: number;
  paneWeight?: number;
  validate?: (parameters: IndicatorParameters) => string | undefined;
  render: (
    bars: readonly Bar[],
    parameters: IndicatorParameters,
    context?: IndicatorContext,
  ) => IndicatorPlot[];
  renderOverlay?: (
    bars: readonly Bar[],
    parameters: IndicatorParameters,
    duration: number,
    context?: IndicatorContext,
  ) => IndicatorOverlay;
}

export interface IndicatorPreference {
  visible: boolean;
  parameters: IndicatorParameters;
}

export type IndicatorPreferences = Record<string, IndicatorPreference>;
