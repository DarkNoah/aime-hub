export interface PanelPosition {
  x: number;
  y: number;
  size?: { width: number; height: number };
}
export function resizedPanel(
  left: number,
  top: number,
  width: number,
  height: number,
  bounds: Pick<DOMRect, 'width' | 'height'>,
): PanelPosition {
  width = Math.min(bounds.width, Math.max(220, width));
  height = Math.min(bounds.height, Math.max(180, height));
  return {
    ...panelPosition(left, top, bounds.width - width, bounds.height - height),
    size: { width, height },
  };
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
            (value.size === undefined ||
              (value.size !== null &&
                [value.size.width, value.size.height].every(
                  (n) => Number.isFinite(n) && n > 0,
                ))) &&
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
