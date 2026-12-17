// Bound wide rows as well as tall tables, including unsaved editor drafts.
export const CSV_ROW_LIMIT = 10_000;
export const CSV_COLUMN_LIMIT = 100;

export function parseCsvPreview(text: string, truncated = false) {
  const records: string[][] = [];
  let limited = truncated;
  let columns = 0;
  let index = text.startsWith('\uFEFF') ? 1 : 0;

  recordsLoop: while (index < text.length) {
    if (text[index] === '\n' || text[index] === '\r') {
      index++;
      continue;
    }
    if (records.length > CSV_ROW_LIMIT) {
      limited = true;
      break;
    }
    const row: string[] = [];
    while (true) {
      let value: string;
      if (text[index] === '"') {
        const start = ++index;
        while (index < text.length) {
          if (text[index] !== '"') index++;
          else if (text[index + 1] === '"') index += 2;
          else break;
        }
        if (index === text.length) {
          if (truncated) break recordsLoop;
          return null;
        }
        value = text.slice(start, index).replaceAll('""', '"');
        index++;
        while (text[index] === ' ' || text[index] === '\t') index++;
      } else {
        const start = index;
        while (index < text.length && !',\r\n'.includes(text[index])) index++;
        value = text.slice(start, index);
      }

      // A byte-limited response may end anywhere, even inside a multiline field.
      if (truncated && index === text.length) break recordsLoop;
      if (row.length < CSV_COLUMN_LIMIT) row.push(value);
      else limited = true;
      if (text[index] !== ',') break;
      index++;
    }
    if (index < text.length && text[index] !== '\n' && text[index] !== '\r')
      return null;
    records.push(row);
    columns = Math.max(columns, row.length);
  }

  const [header, ...rows] = records;
  return { header, rows, columns, limited };
}
