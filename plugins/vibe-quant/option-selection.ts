export const optionMode = 'time_value_third' as const;
export type OptionMode = typeof optionMode;
export const optionModeName = '三分之一时间价值';

export interface OptionPreview {
  available: boolean;
  /** End of the completed reference minute, in Unix seconds. */
  asOf?: number;
  waitingFor?: string;
  call?: string | null;
  put?: string | null;
}

export function optionSelectionLabel(value: { mode?: OptionMode }) {
  return value.mode === optionMode ? optionModeName : '历史选约规则';
}
