// Mongo shell-style query text → extended JSON for the backend.
// Accepts what people paste from mongosh / Compass: unquoted keys, single
// quotes, trailing commas, ObjectId(), ISODate(), new Date(), NumberLong(),
// NumberDecimal(), NumberInt() and /regex/flags. Nothing is evaluated.

export type Parsed = { ok: true; json: string; value: Record<string, unknown> } | { ok: false; error: string };

const HELPERS: Record<string, (arg: string | number | undefined) => unknown> = {
  ObjectId: (a) => ({ $oid: String(a ?? "") }),
  ISODate: (a) => ({ $date: isoDate(a) }),
  Date: (a) => ({ $date: isoDate(a) }),
  NumberLong: (a) => ({ $numberLong: String(a ?? "0") }),
  NumberDecimal: (a) => ({ $numberDecimal: String(a ?? "0") }),
  NumberInt: (a) => Number(a ?? 0),
  UUID: (a) => ({ $uuid: String(a ?? "") }),
};

/** Date-only strings get midnight UTC, which extended JSON needs. */
function isoDate(a: string | number | undefined): string {
  if (a == null) return new Date().toISOString();
  if (typeof a === "number") return new Date(a).toISOString();
  return /^\d{4}-\d{2}-\d{2}$/.test(a) ? `${a}T00:00:00Z` : a;
}

class Reader {
  i = 0;
  constructor(readonly s: string) {}
  ws() {
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (/\s/.test(c)) this.i++;
      else if (this.s.startsWith("//", this.i)) while (this.i < this.s.length && this.s[this.i] !== "\n") this.i++;
      else break;
    }
  }
  peek() {
    this.ws();
    return this.s[this.i];
  }
  fail(msg: string): never {
    throw new Error(`${msg} at position ${this.i + 1}`);
  }
  eat(c: string) {
    if (this.peek() !== c) this.fail(`Expected "${c}"`);
    this.i++;
  }
  value(): unknown {
    const c = this.peek();
    if (c === "{") return this.object();
    if (c === "[") return this.array();
    if (c === '"' || c === "'") return this.string();
    if (c === "/") return this.regex();
    if (c === "-" || c === "+" || c === "." || (c >= "0" && c <= "9")) return this.number();
    if (c && /[A-Za-z_$]/.test(c)) return this.word();
    return this.fail(c ? `Unexpected "${c}"` : "Unexpected end");
  }
  object() {
    this.eat("{");
    const out: Record<string, unknown> = {};
    while (this.peek() !== "}") {
      const k = this.peek() === '"' || this.peek() === "'" ? this.string() : this.ident();
      this.eat(":");
      out[k] = this.value();
      if (this.peek() === ",") this.i++;
      else if (this.peek() !== "}") this.fail('Expected "," or "}"');
    }
    this.i++;
    return out;
  }
  array() {
    this.eat("[");
    const out: unknown[] = [];
    while (this.peek() !== "]") {
      out.push(this.value());
      if (this.peek() === ",") this.i++;
      else if (this.peek() !== "]") this.fail('Expected "," or "]"');
    }
    this.i++;
    return out;
  }
  string(): string {
    const q = this.s[this.i++];
    let out = "";
    while (this.i < this.s.length && this.s[this.i] !== q) {
      const c = this.s[this.i++];
      if (c !== "\\") {
        out += c;
        continue;
      }
      const e = this.s[this.i++];
      if (e === "u") {
        out += String.fromCharCode(parseInt(this.s.slice(this.i, this.i + 4), 16));
        this.i += 4;
      } else out += ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" } as Record<string, string>)[e] ?? e;
    }
    if (this.s[this.i] !== q) this.fail("Unterminated string");
    this.i++;
    return out;
  }
  number(): number {
    const m = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(this.s.slice(this.i));
    if (!m) this.fail("Bad number");
    this.i += m[0].length;
    return Number(m[0]);
  }
  regex() {
    this.i++;
    let pat = "";
    while (this.i < this.s.length && this.s[this.i] !== "/") {
      if (this.s[this.i] === "\\") pat += this.s[this.i++];
      pat += this.s[this.i++];
    }
    if (this.s[this.i] !== "/") this.fail("Unterminated regex");
    this.i++;
    const flags = /^[imsx]*/.exec(this.s.slice(this.i))![0];
    this.i += flags.length;
    return { $regex: pat, $options: flags };
  }
  ident(): string {
    this.ws();
    const m = /^[A-Za-z_$][\w$.]*/.exec(this.s.slice(this.i));
    if (!m) this.fail("Expected a field name");
    this.i += m[0].length;
    return m[0];
  }
  word(): unknown {
    let w = this.ident();
    if (w === "true") return true;
    if (w === "false") return false;
    if (w === "null") return null;
    if (w === "new") w = this.ident();
    const helper = HELPERS[w];
    if (!helper) this.fail(`Unknown value "${w}"`);
    this.eat("(");
    let arg: string | number | undefined;
    const c = this.peek();
    if (c === '"' || c === "'") arg = this.string();
    else if (c !== ")") arg = this.number();
    this.eat(")");
    return helper(arg);
  }
}

/** Parse a filter or sort. Empty text means `{}`. */
export function parseQuery(text: string): Parsed {
  const s = text.trim();
  if (!s) return { ok: true, json: "{}", value: {} };
  try {
    const r = new Reader(s);
    const v = r.value();
    if (r.peek() !== undefined) r.fail("Unexpected text after the query");
    if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "Must be an object, like { status: 'active' }" };
    return { ok: true, json: JSON.stringify(v), value: v as Record<string, unknown> };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
