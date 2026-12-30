/** Keep the longest whole-codepoint prefix within a caller's UTF-8 byte budget. */
export function clipUtf8(text: string, limit: number): { text: string; truncated: boolean } {
  const total = Buffer.byteLength(text, 'utf8');
  if (total <= limit) return { text, truncated: false };

  // Captures normally exceed the caller budget by at most one codepoint.
  // Trim that small suffix rather than walking megabytes of retained output.
  // For a small budget, use the forward path instead; neither path allocates
  // another full UTF-8 buffer or splits a surrogate pair.
  if (total - limit <= limit) {
    let used = total;
    let end = text.length;
    while (used > limit && end > 0) {
      const last = text.charCodeAt(end - 1);
      const previous = end > 1 ? text.charCodeAt(end - 2) : 0;
      if (last >= 0xdc00 && last <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) {
        used -= 4;
        end -= 2;
      } else {
        // Lone surrogates encode as a three-byte replacement character,
        // but retain their original JS spelling just as the forward path does.
        used -= last < 0x80 ? 1 : last < 0x800 ? 2 : 3;
        end--;
      }
    }
    return { text: text.slice(0, end), truncated: true };
  }

  let used = 0;
  let end = 0;
  for (const codepoint of text) {
    const value = codepoint.codePointAt(0)!;
    const size = value < 0x80 ? 1 : value < 0x800 ? 2 : value < 0x10000 ? 3 : 4;
    if (used + size > limit) break;
    used += size;
    end += codepoint.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

export interface OutputPreview {
  head: string;
  tail?: string;
}

/** Always preserve the exact structured prefix. A separate, bounded text
 * preview can show the end of a log, even after an earlier step used the budget. */
export class OutputCapture {
  private prefix = '';
  private clipped = false;
  private bytes = 0;
  private end = '';
  private readonly capacity: number;

  constructor(readonly limit: number, readonly previewBytes = 0) {
    this.capacity = Math.max(limit, previewBytes);
  }

  get text(): string {
    return this.bytes > this.limit ? clipUtf8(this.prefix, this.limit).text : this.prefix;
  }

  get truncated(): boolean {
    return this.clipped || this.bytes > this.limit;
  }

  get remaining(): number {
    return this.clipped ? 0 : this.capacity - this.bytes;
  }

  append(data: string): void {
    if (!data) return;
    if (this.previewBytes && (this.clipped || Buffer.byteLength(data) > this.remaining)) {
      this.end = ((this.clipped ? this.end : this.prefix) + data).slice(-this.previewBytes);
    }
    if (this.clipped) return;
    const clipped = clipUtf8(data, this.remaining);
    this.prefix += clipped.text;
    this.bytes += Buffer.byteLength(clipped.text);
    this.clipped = clipped.truncated;
  }

  truncate(): void {
    if (!this.clipped && this.previewBytes) this.end = this.prefix.slice(-this.previewBytes);
    this.clipped = true;
  }

  get preview(): OutputPreview | undefined {
    if (!this.truncated && this.bytes <= this.previewBytes) return;
    if (!this.previewBytes) return;
    if (!this.clipped && this.bytes <= this.previewBytes) return { head: this.prefix };
    const head = clipUtf8(this.prefix, Math.ceil(this.previewBytes / 2)).text;
    // At most one UTF-16 unit per UTF-8 byte was retained. Skip a partial
    // leading code point rather than emitting a replacement character.
    const bytes = Buffer.from(this.clipped ? this.end : this.prefix.slice(-this.previewBytes));
    let start = Math.max(0, bytes.length - (this.previewBytes - Buffer.byteLength(head)));
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    return { head, tail: bytes.toString('utf8', start) };
  }
}
