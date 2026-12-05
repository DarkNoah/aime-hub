// Share in-flight reads and briefly reuse successful results within one store.
export class ReadCache<T> {
  private entries = new Map<string, { expires: number; result: Promise<T> }>();

  constructor(
    private ttl: number,
    private capacity: number,
  ) {}

  read(
    key: string,
    load: () => Promise<T>,
    retain?: (value: T) => boolean,
  ): Promise<T> {
    const cached = this.entries.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    this.entries.delete(key);
    const entry = { expires: Infinity, result: load() };
    this.entries.set(key, entry);
    void entry.result.then(
      (value) => {
        if (this.entries.get(key) !== entry) return;
        if (retain && !retain(value)) {
          this.entries.delete(key);
          return;
        }
        entry.expires = Date.now() + this.ttl;
        if (this.entries.size > this.capacity) {
          for (const [key, stored] of this.entries) {
            if (stored.expires !== Infinity) this.entries.delete(key);
            if (this.entries.size <= this.capacity) break;
          }
        }
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return entry.result;
  }

  clear() {
    this.entries.clear();
  }
}
