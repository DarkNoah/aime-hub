export interface PanelPosition {
  x: number;
  y: number;
}
export type PanelPositions = Record<string, PanelPosition>;
export const panelPositionKey = 'vibe-quant:indicator-panel-positions:v1';
const clamp = (value: number) => Math.min(1, Math.max(0, value));
export function panelPosition(
  x: number,
  y: number,
  freeWidth: number,
  freeHeight: number,
): PanelPosition {
  return {
    x: freeWidth > 0 ? clamp(x / freeWidth) : 0,
    y: freeHeight > 0 ? clamp(y / freeHeight) : 0,
  };
}
export function loadPanelPositions(): PanelPositions {
  try {
    const saved = JSON.parse(localStorage.getItem(panelPositionKey) ?? '{}');
    return Object.fromEntries(
      Object.entries(saved).filter(
        (entry): entry is [string, PanelPosition] => {
          const value = entry[1] as Partial<PanelPosition> | null;
          return (
            !!value &&
            typeof value.x === 'number' &&
            typeof value.y === 'number' &&
            [value.x, value.y].every(
              (n) => Number.isFinite(n) && n >= 0 && n <= 1,
            )
          );
        },
      ),
    );
  } catch {
    return {};
  }
}
