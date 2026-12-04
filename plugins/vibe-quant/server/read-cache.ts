// Share in-flight reads and briefly reuse successful results within one store.
export class ReadCache<T> {
  private entries = new Map<string, { expires: number; result: Promise<T> }>();

  constructor(
    private ttl: number,
    private capacity: number,
  ) {}

  read(key: string, load: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    this.entries.delete(key);
    if (this.entries.size >= this.capacity)
      this.entries.delete(this.entries.keys().next().value!);
    const entry = { expires: Infinity, result: load() };
    this.entries.set(key, entry);
    void entry.result.then(
      () => {
        entry.expires = Date.now() + this.ttl;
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
