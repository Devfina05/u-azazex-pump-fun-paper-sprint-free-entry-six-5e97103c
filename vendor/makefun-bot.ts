// Minimal agent-fun/replay/v2 wire shim, written for this entry.
// Zero dependencies, erasable TypeScript only: the grader runs `node /bot/main.ts`
// (Node strips the types; no build step, no install).
//
// The shim owns stdin/stdout: one JSON line in (hello, then batch..., then done),
// exactly one reply line out per batch echoing that batch's seq. It keeps the
// account, positions, pending orders and every seen curve's latest reserves
// current before each onBatch call. stdout carries replies only.
//
// Determinism: nothing here reads the clock, the environment or Math.random.

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;

export type U64 = string;
export type Pubkey = string;

export interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
  shorts: false;
  leverage: false;
}

export interface Fees {
  protocol_bps_fallback: number;
  creator_bps_fallback: number;
  base_fee_lamports: U64;
  priority_fee_lamports: U64;
  failed_tx_bps: number;
}

export interface Hello {
  type: 'hello';
  protocol: typeof PROTOCOL;
  seed: U64;
  universe: {
    program: string;
    quote: 'SOL';
    mayhem: 'excluded';
    exclude_cashback: true;
    sample: { hash: 'sha256'; modulus: number; residue: number };
  };
  capital: { lamports: U64 };
  caps: Caps;
  latency_slots: number;
  fees: Fees;
}

export interface TradeEventRecord {
  event: 'TradeEvent';
  mint: Pubkey;
  slot: number;
  block_time: number | null;
  timestamp: string;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: Pubkey;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
  creator: Pubkey;
}

export interface CreateEventRecord {
  event: 'CreateEvent';
  mint: Pubkey;
  slot: number;
  block_time: number | null;
  timestamp: string;
  user: Pubkey;
  creator: Pubkey;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
}

export interface CompleteEventRecord {
  event: 'CompleteEvent';
  mint: Pubkey;
  slot: number;
  block_time: number | null;
  timestamp: string;
  user: Pubkey;
}

export type ChainEvent = TradeEventRecord | CreateEventRecord | CompleteEventRecord;

export interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Position {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

export interface Account {
  cash_lamports: U64;
  positions: Position[];
}

export interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: Account;
}

export type Amount = bigint | string | number;

export interface BuyInput {
  side: 'buy';
  mint: Pubkey;
  quote_lamports: Amount;
  max_slippage_bps: number;
  client_id?: string;
}

export interface SellInput {
  side: 'sell';
  mint: Pubkey;
  token_amount: Amount;
  max_slippage_bps: number;
  client_id?: string;
}

export type OrderInput = BuyInput | SellInput;

export interface Curve {
  mint: Pubkey;
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number;
  trades: number;
  complete: boolean;
}

export interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

export interface WireOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Pubkey;
  quote_lamports?: U64;
  token_amount?: U64;
  max_slippage_bps: number;
}

export interface PendingOrder {
  order: WireOrder;
  seq: number;
  decided_slot: number;
}

export class BotState {
  hello: Hello;
  seq = -1;
  slot = -1;
  account: Account;
  cash: bigint;
  positions = new Map<Pubkey, Holding>();
  curves = new Map<Pubkey, Curve>();
  pending = new Map<string, PendingOrder>();
  nextId = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.account = { cash_lamports: hello.capital.lamports, positions: [] };
    this.cash = BigInt(hello.capital.lamports);
  }

  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  // Most this batch's buys on the mint may spend together (the per-reply size cap).
  maxBuyLamports(mint: Pubkey): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  committedPositionCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    return mints.size;
  }

  freeCashLamports(): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports ?? '0');
    }
    return free;
  }

  newCurve(mint: Pubkey, created: number | null, slot: number): Curve {
    const curve: Curve = {
      mint,
      created_slot: created,
      virtual_token_reserves: 0n,
      virtual_quote_reserves: 0n,
      real_token_reserves: 0n,
      real_quote_reserves: 0n,
      reserves_slot: slot,
      trades: 0,
      complete: false,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  setAccount(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_lamports);
    this.positions.clear();
    for (const p of account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
    }
  }

  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.setAccount(batch.account);
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reserves_slot) continue;
      const curve = c ?? this.newCurve(m.mint, null, m.slot);
      curve.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      curve.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      curve.real_token_reserves = BigInt(m.real_token_reserves);
      curve.real_quote_reserves = BigInt(m.real_quote_reserves);
      curve.reserves_slot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const curve = this.newCurve(e.mint, e.slot, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const curve = this.curves.get(e.mint) ?? this.newCurve(e.mint, null, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = BigInt(e.real_quote_reserves);
        curve.reserves_slot = e.slot;
        curve.trades += 1;
      } else {
        const curve = this.curves.get(e.mint) ?? this.newCurve(e.mint, null, e.slot);
        curve.complete = true;
      }
    }
  }

  applyDone(done: Done): void {
    this.seq = done.seq;
    this.setAccount(done.account);
  }

  toWire(result: OrderInput[] | void | null | undefined): WireOrder[] {
    if (result === undefined || result === null) return [];
    const cap = this.hello.caps.max_orders_per_batch;
    const orders: WireOrder[] = [];
    for (const o of result.slice(0, cap)) {
      const client_id = o.client_id ?? `o${this.nextId++}`;
      const bps = Math.max(0, Math.min(10_000, Math.floor(o.max_slippage_bps)));
      if (o.side === 'buy') {
        orders.push({ side: 'buy', client_id, mint: o.mint, quote_lamports: BigInt(o.quote_lamports).toString(), max_slippage_bps: bps });
      } else {
        orders.push({ side: 'sell', client_id, mint: o.mint, token_amount: BigInt(o.token_amount).toString(), max_slippage_bps: bps });
      }
    }
    return orders;
  }

  recordOrders(orders: WireOrder[]): void {
    for (const order of orders) {
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
  }
}

export interface Bot {
  onHello?(state: BotState): void | Promise<void>;
  onBatch(state: BotState, batch: Batch): OrderInput[] | void | null | undefined | Promise<OrderInput[] | void | null | undefined>;
  onDone?(state: BotState, done: Done): void | Promise<void>;
}

async function* readLines(input: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buf = '';
  for await (const chunk of input) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
      nl = buf.indexOf('\n');
    }
  }
  buf += decoder.decode();
  if (buf.length > 0) yield buf;
}

export async function runBot(bot: Bot): Promise<{ state: BotState; done: Done; batches: number }> {
  let state: BotState | null = null;
  let batches = 0;
  for await (const line of readLines(process.stdin)) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      const hello = msg as unknown as Hello;
      if (state !== null) throw new Error('second hello');
      if (hello.protocol !== PROTOCOL) throw new Error(`protocol ${String(hello.protocol)} != ${PROTOCOL}`);
      state = new BotState(hello);
      await bot.onHello?.(state);
    } else if (msg.type === 'batch') {
      if (state === null) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      state.applyBatch(batch);
      const orders = state.toWire(await bot.onBatch(state, batch));
      state.recordOrders(orders);
      const text = JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n';
      if (!process.stdout.write(text)) {
        await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
      }
      batches += 1;
    } else if (msg.type === 'done') {
      if (state === null) throw new Error('done before hello');
      const done = msg as unknown as Done;
      state.applyDone(done);
      await bot.onDone?.(state, done);
      return { state, done, batches };
    } else {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }
  }
  throw new Error(state === null ? 'input ended before hello' : 'input ended before done');
}
