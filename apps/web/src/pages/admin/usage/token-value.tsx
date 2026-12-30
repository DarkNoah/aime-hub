import { compactTokens } from './format';

const exact = new Intl.NumberFormat('en');

export function TokenValue({ value }: { value: number | null }) {
  return (
    <span title={value === null ? undefined : exact.format(value)}>
      {compactTokens(value)}
    </span>
  );
}
