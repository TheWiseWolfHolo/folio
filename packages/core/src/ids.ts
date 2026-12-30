const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let lastMs = 0;
let lastRand: Uint8Array = new Uint8Array(10);

function randomBytes(len: number): Uint8Array {
  const buf = new Uint8Array(len);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

/** Monotonic ULID (26 chars, Crockford Base32, sortable by creation time). */
export function ulid(nowMs: number = Date.now()): string {
  const ts = Math.max(0, Math.floor(nowMs));
  let timeChars = '';
  let t = ts;
  for (let i = 0; i < 10; i++) {
    timeChars = CROCKFORD[t % 32] + timeChars;
    t = Math.floor(t / 32);
  }

  let rand: Uint8Array;
  if (ts === lastMs) {
    rand = new Uint8Array(lastRand);
    for (let i = 9; i >= 0; i--) {
      const val = rand[i] ?? 0;
      if (val < 255) {
        rand[i] = val + 1;
        break;
      }
      rand[i] = 0;
    }
  } else {
    lastMs = ts;
    rand = randomBytes(10);
  }
  lastRand = rand;

  // Encode 80 bits -> 16 Base32 chars
  let randChars = '';
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < 10; i++) {
    acc = (acc << 8) | (rand[i] ?? 0);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      randChars += CROCKFORD[(acc >>> bits) & 31];
    }
  }
  return timeChars + randChars.slice(0, 16);
}

export function prefixedId(prefix: string, nowMs?: number): string {
  return `${prefix}_${ulid(nowMs)}`;
}

/** Hybrid Logical Clock for deterministic field-level sync ordering. */
export class HlcClock {
  private lastPhysical = 0;
  private counter = 0;
  private readonly nodeId: string;

  constructor(nodeId = 'hub0') {
    this.nodeId = nodeId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'hub0';
  }

  next(nowMs: number = Date.now()): string {
    const physical = Math.max(nowMs, this.lastPhysical);
    if (physical === this.lastPhysical) {
      this.counter += 1;
    } else {
      this.lastPhysical = physical;
      this.counter = 0;
    }
    const msPart = String(this.lastPhysical).padStart(13, '0');
    const cntPart = this.counter.toString(36).padStart(4, '0');
    return `${msPart}-${cntPart}-${this.nodeId}`;
  }

  observe(remoteHlc: string, nowMs: number = Date.now()): string {
    const parts = remoteHlc.split('-');
    const remoteMs = Number.parseInt(parts[0] ?? '0', 10) || 0;
    const remoteCnt = Number.parseInt(parts[1] ?? '0', 36) || 0;
    const physical = Math.max(nowMs, this.lastPhysical, remoteMs);
    if (physical === this.lastPhysical && physical === remoteMs) {
      this.counter = Math.max(this.counter, remoteCnt) + 1;
    } else if (physical === this.lastPhysical) {
      this.counter += 1;
    } else if (physical === remoteMs) {
      this.lastPhysical = physical;
      this.counter = remoteCnt + 1;
    } else {
      this.lastPhysical = physical;
      this.counter = 0;
    }
    const msPart = String(this.lastPhysical).padStart(13, '0');
    const cntPart = this.counter.toString(36).padStart(4, '0');
    return `${msPart}-${cntPart}-${this.nodeId}`;
  }
}

/** Lexicographic sort rank generator. */
export function initialRank(index = 0): string {
  const base = 100000 + index * 1024;
  return base.toString(36).padStart(8, '0');
}

export function rankAfter(prevRank?: string | null): string {
  if (!prevRank) return initialRank(0);
  const parsed = Number.parseInt(prevRank.slice(0, 8), 36);
  if (Number.isFinite(parsed)) {
    return (parsed + 1024).toString(36).padStart(8, '0');
  }
  return `${prevRank}m`;
}
