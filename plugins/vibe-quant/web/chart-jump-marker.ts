import type { IChartApi, UTCTimestamp } from 'lightweight-charts';
import { barLabelTime } from './chart-time';
import { paneLeft } from './chart-navigation';

export function flashJumpMarker(
  chart: IChartApi,
  targetTime: number,
  duration: number,
) {
  const scale = chart.timeScale();
  const time = barLabelTime(targetTime, duration) as UTCTimestamp;
  const marker = document.createElement('div');
  marker.setAttribute('aria-hidden', 'true');
  marker.dataset.jumpTime = String(targetTime);
  marker.className =
    'pointer-events-none absolute top-0 left-0 z-1 w-0.5 -translate-x-1/2 bg-blue-500 shadow-[0_0_0_3px_#3b82f633]';
  chart.chartElement().append(marker);

  // Follow the candle through zooms, pans and pane resizes without redrawing the chart.
  function position() {
    const x = scale.timeToCoordinate(time);
    const { width, height } = chart.paneSize();
    marker.hidden = x === null || x < 0 || x >= width;
    if (x !== null && !marker.hidden) {
      marker.style.left = `${paneLeft(chart) + x}px`;
      marker.style.height = `${height}px`;
    }
    frame = requestAnimationFrame(position);
  }
  let frame = requestAnimationFrame(position);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const animation = marker.animate(
    { opacity: reduced ? [0.85, 0.85] : [1, 0.1, 1] },
    { duration: 500, iterations: 4, easing: 'ease-in-out' },
  );
  function stop() {
    cancelAnimationFrame(frame);
    animation.cancel();
    marker.remove();
  }
  animation.onfinish = stop;
  return stop;
}
