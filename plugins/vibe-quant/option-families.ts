const indexOptions = {
  IM: ['MO', 'SSE.000852'],
  IF: ['IO', 'SSE.000300'],
  IH: ['HO', 'SSE.000016'],
} as const;

export function indexOptionSeries(symbol: string) {
  const contract = /^CFFEX\.(IM|IF|IH)(\d{4})$/.exec(symbol);
  const main = /^(?:KQ\.m|NEAR)@CFFEX\.(IM|IF|IH)$/.exec(symbol);
  const product = contract?.[1] ?? main?.[1];
  if (!product) return undefined;
  const [option, underlying] =
    indexOptions[product as keyof typeof indexOptions];
  return { option, underlying, future: product, month: contract?.[2] };
}

/** A cash index uses its own price axis. Keep futures-only order selection separate. */
export function indexOptionFamily(symbol: string) {
  const series = indexOptionSeries(symbol);
  if (series) return series;
  for (const [option, underlying] of Object.values(indexOptions)) {
    if (symbol === underlying) return { option, underlying, future: undefined };
  }
}

/** Recover the dated underlying from exchange option codes, including old fills without metadata. */
export function optionContractTargets(symbol: string) {
  const match =
    /^([A-Z]+)\.([A-Za-z]+(?:-[A-Za-z]+)?)(\d{3,4})-?[CP]-?\d+(?:\.\d+)?$/i.exec(
      symbol,
    );
  if (!match) return;
  const [, exchange, product, month] = match;
  if (exchange === 'CFFEX') {
    for (const [future, [option, underlying]] of Object.entries(indexOptions)) {
      if (option === product)
        return { underlying, future: `${exchange}.${future}${month}` };
    }
    return;
  }
  return { underlying: `${exchange}.${product}${month}` };
}
