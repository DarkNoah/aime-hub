import { CHART_DURATIONS } from '../../shared.js';
import { INDICATORS } from '../../web/indicators/registry.js';

export const chartIndicators = INDICATORS.map(
  ({ id, name, type, description }) => {
    const durations = CHART_DURATIONS.filter((duration) => {
      if (id === 'rollingBasis') return duration === 60;
      if (id === 'volumeProfile') return duration <= 86400;
      if (id === 'orb') return duration <= 900;
      return true;
    });
    return { id, name, type, description, durations };
  },
);
