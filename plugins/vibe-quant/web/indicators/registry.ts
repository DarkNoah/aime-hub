import { footprintIndicator } from './main/footprint.js';
import { maIndicator } from './main/ma.js';
import { orbIndicator } from './main/orb.js';
import { atmIvIndicator } from './main/atm-iv.js';
import { gexIndicator } from './main/gex.js';
import { logisticSrIndicator } from './main/logistic-sr.js';
import { smcIndicator } from './main/smc.js';
import { srChannelIndicator } from './main/sr-channel.js';
import { volumeProfileIndicator } from './main/volume-profile.js';
import { macdIndicator } from './sub/macd.js';
import { rsiIndicator } from './sub/rsi.js';
import { volumeIndicator } from './sub/volume.js';
import { rollingBasisIndicator } from './sub/rolling-basis.js';
import type { IndicatorDefinition } from './types.js';

/** Register each independent script here; menus and settings follow automatically. */
export const INDICATORS: readonly IndicatorDefinition[] = [
  maIndicator,
  orbIndicator,
  gexIndicator,
  atmIvIndicator,
  smcIndicator,
  logisticSrIndicator,
  srChannelIndicator,
  volumeProfileIndicator,
  footprintIndicator,
  volumeIndicator,
  macdIndicator,
  rsiIndicator,
  rollingBasisIndicator,
];
