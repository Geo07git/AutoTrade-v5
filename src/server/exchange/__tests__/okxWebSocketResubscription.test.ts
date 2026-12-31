/**
 * WebSocket resubscription & diagnostic regression suite for OKXAdapter & PaperExecutionAdapter.
 *
 * Covers the 6 mandatory scenarios against an in-process WebSocketServer (no external network calls):
 *  1. Initial connect and ticker subscription.
 *  2. Forced socket closure (code 1006 / abnormal drop).
 *  3. Automatic reconnect and verification of subscription retransmission.
 *  4. Actual ticker delivery after reconnect (not just OPEN state).
 *  5. Calling subscribeSymbols() before socket is OPEN (OKXAdapter + PaperExecutionAdapter).
 *  6. Zero duplicate subscriptions per connection.
 *
 * Run: npm test
 */

import { WebSocketServer, WebSocket as WsClient } from 'ws';
import type { AddressInfo } from 'net';
import { OKXAdapter } from '../OKXAdapter';
import { PaperExecutionAdapter } from '../PaperExecutionAdapter';

const tests: { name: string; fn: () => void | Promise<void> }[] = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push({ name, fn });

const ok = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(msg);
};
const eq = (actual: unknown, expected: unknown, msg: string): void => {
  if (actual !== expected) {
    throw new Error(`${msg} (expected ${String(expected)}, got ${String(actual)})`);
  }
};

function waitFor(cond: () => boolean, timeoutMs = 6000, label = 'condition'): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

async function startMockWsServer(): Promise<{
  wss: WebSocketServer;
  url: string;
  connections: WsClient[];
  receivedMessages: Array<{ connIndex: number; raw: string; parsed: any }>;
  closeServer: () => Promise<void>;
}> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address() as AddressInfo;
  const url = `ws://127.0.0.1:${addr.port}/ws/v5/public`;

  const connections: WsClient[] = [];
  const receivedMessages: Array<{ connIndex: number; raw: string; parsed: any }> = [];

  wss.on('connection', (ws) => {
    const connIndex = connections.length;
    connections.push(ws);
    ws.on('message', (data) => {
      const raw = data.toString();
      if (raw === 'ping') {
        ws.send('pong');
        return;
      }
      let parsed: any = null;
      try {
        parsed = JSON.parse(raw);
      } catch {}
      receivedMessages.push({ connIndex, raw, parsed });

      if (parsed?.op === 'subscribe' && Array.isArray(parsed.args)) {
        for (const arg of parsed.args) {
          ws.send(JSON.stringify({ event: 'subscribe', arg }));
        }
      }
    });
  });

  const closeServer = async () => {
    for (const c of connections) {
      try {
        c.terminate();
      } catch {}
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  };

  return { wss, url, connections, receivedMessages, closeServer };
}

test('1-4. OKXAdapter: initial subscribe, forced close (1006), reconnect re-subscribe, and live ticker delivery', async () => {
  const srv = await startMockWsServer();
  const adapter = new OKXAdapter('', '', '', true, 'EEA');
  try {
    (adapter as any).wsBaseUrl = srv.url;

    const tickers: Array<{ symbol: string; price: number }> = [];
    const connEvents: Array<{ connected: boolean; msg: string }> = [];
    adapter.onTickerUpdate = (symbol, price) => tickers.push({ symbol, price });
    adapter.onConnectionChange = (connected, msg) => connEvents.push({ connected, msg });

    // 1. Initial connect & subscribe
    adapter.initWebSocket(['BTC-USDT-SWAP', 'BTC-USD_UM_XPERP-310530']);
    await waitFor(
      () =>
        srv.connections.length === 1 &&
        srv.receivedMessages.some((m) => m.connIndex === 0 && m.parsed?.op === 'subscribe'),
      3000,
      'initial subscribe'
    );

    const firstSubs = srv.receivedMessages
      .filter((m) => m.connIndex === 0 && m.parsed?.op === 'subscribe')
      .flatMap((m) => m.parsed.args.map((a: any) => a.instId));
    eq(firstSubs.includes('BTC-USDT-SWAP'), true, 'subscribes BTC-USDT-SWAP initially');
    eq(firstSubs.includes('BTC-USD_UM_XPERP-310530'), true, 'subscribes _UM_XPERP initially');

    // Deliver initial ticker
    srv.connections[0].send(
      JSON.stringify({
        arg: { channel: 'tickers', instId: 'BTC-USDT-SWAP' },
        data: [{ instId: 'BTC-USDT-SWAP', last: '91000.5' }],
      })
    );
    await waitFor(() => tickers.length === 1, 2000, 'initial ticker delivery');
    eq(tickers[0].price, 91000.5, 'receives initial ticker price');

    // 2. Forced socket close (abnormal 1006 via terminate)
    srv.connections[0].terminate();
    await waitFor(() => connEvents.some((e) => !e.connected), 2000, 'disconnect event');

    // 3. Reconnect (~3s) and verify resubscription
    await waitFor(
      () =>
        srv.connections.length === 2 &&
        srv.receivedMessages.some((m) => m.connIndex === 1 && m.parsed?.op === 'subscribe'),
      6000,
      'reconnect & resubscribe'
    );

    const secondSubs = srv.receivedMessages
      .filter((m) => m.connIndex === 1 && m.parsed?.op === 'subscribe')
      .flatMap((m) => m.parsed.args.map((a: any) => a.instId));
    eq(secondSubs.includes('BTC-USDT-SWAP'), true, 'resubscribes BTC-USDT-SWAP after reconnect');
    eq(secondSubs.includes('BTC-USD_UM_XPERP-310530'), true, 'resubscribes _UM_XPERP after reconnect');

    // 4. Confirm tickers actually arrive after reconnect
    srv.connections[1].send(
      JSON.stringify({
        arg: { channel: 'tickers', instId: 'BTC-USD_UM_XPERP-310530' },
        data: [{ instId: 'BTC-USD_UM_XPERP-310530', last: '91250.2' }],
      })
    );
    await waitFor(() => tickers.length === 2, 2000, 'post-reconnect ticker delivery');
    eq(tickers[1].symbol, 'BTC-USD_UM_XPERP-310530', 'receives post-reconnect _UM_XPERP symbol');
    eq(tickers[1].price, 91250.2, 'receives post-reconnect ticker price');
  } finally {
    adapter.close();
    await srv.closeServer();
  }
});

test('5-6. OKXAdapter: subscribeSymbols() before OPEN queues and flushes once without duplicates', async () => {
  const srv = await startMockWsServer();
  const adapter = new OKXAdapter('', '', '', true, 'EEA');
  try {
    (adapter as any).wsBaseUrl = srv.url;

    // Call subscribeSymbols BEFORE initWebSocket and while CONNECTING
    adapter.subscribeSymbols(['ETH-USDT-SWAP', 'ETHUSDT']); // both normalize to ETH-USDT-SWAP
    adapter.initWebSocket(['BTC-USDT-SWAP']);
    adapter.subscribeSymbols(['ZEC-USD_UM_XPERP-310530', 'BTCUSDT']); // queued while CONNECTING

    await waitFor(
      () =>
        srv.connections.length === 1 &&
        srv.receivedMessages.some((m) => m.connIndex === 0 && m.parsed?.op === 'subscribe'),
      3000,
      'pre-OPEN queued subscribe flush'
    );

    // Call duplicate subscribeSymbols while already OPEN
    adapter.subscribeSymbols(['BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'ZEC-USD_UM_XPERP-310530']);
    // Also add one genuinely new symbol while OPEN
    adapter.subscribeSymbols(['SOL-USDT-SWAP', 'SOLUSDT']);

    await waitFor(
      () =>
        srv.receivedMessages
          .filter((m) => m.connIndex === 0 && m.parsed?.op === 'subscribe')
          .flatMap((m) => m.parsed.args.map((a: any) => a.instId))
          .includes('SOL-USDT-SWAP'),
      2000,
      'new symbol subscribe when OPEN'
    );

    const allSentArgs = srv.receivedMessages
      .filter((m) => m.connIndex === 0 && m.parsed?.op === 'subscribe')
      .flatMap((m) => m.parsed.args.map((a: any) => a.instId));

    const counts = new Map<string, number>();
    for (const s of allSentArgs) counts.set(s, (counts.get(s) || 0) + 1);

    eq(counts.get('ETH-USDT-SWAP'), 1, 'ETH-USDT-SWAP subscribed exactly once');
    eq(counts.get('BTC-USDT-SWAP'), 1, 'BTC-USDT-SWAP subscribed exactly once');
    eq(counts.get('ZEC-USD_UM_XPERP-310530'), 1, 'ZEC _UM_XPERP subscribed exactly once');
    eq(counts.get('SOL-USDT-SWAP'), 1, 'SOL-USDT-SWAP subscribed exactly once');
  } finally {
    adapter.close();
    await srv.closeServer();
  }
});

test('5-6 (Paper): PaperExecutionAdapter subscribes symbols queued before OPEN without duplicates', async () => {
  const srv = await startMockWsServer();
  const paper = new PaperExecutionAdapter();
  try {
    (paper as any).wsBaseUrl = srv.url;

    const tickers: Array<{ symbol: string; price: number }> = [];
    paper.onTickerUpdate = (symbol, price) => tickers.push({ symbol, price });

    paper.subscribeSymbols(['ETH-USDT-SWAP']);
    paper.initWebSocket(['BTC-USDT-SWAP']);
    paper.subscribeSymbols(['eth-usdt-swap', 'SOL-USDT-SWAP']); // pre-OPEN + case duplicate alias

    await waitFor(
      () =>
        srv.connections.length === 1 &&
        srv.receivedMessages.some((m) => m.connIndex === 0 && m.parsed?.op === 'subscribe'),
      3000,
      'PaperAdapter pre-OPEN flush'
    );

    paper.subscribeSymbols(['BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP']);
    await new Promise((r) => setTimeout(r, 150));

    const sent = srv.receivedMessages
      .filter((m) => m.connIndex === 0 && m.parsed?.op === 'subscribe')
      .flatMap((m) => m.parsed.args.map((a: any) => a.instId));

    const counts = new Map<string, number>();
    for (const s of sent) counts.set(s, (counts.get(s) || 0) + 1);

    eq(counts.get('BTC-USDT-SWAP'), 1, 'PaperAdapter subscribes BTC once');
    eq(counts.get('ETH-USDT-SWAP'), 1, 'PaperAdapter subscribes ETH once');
    eq(counts.get('SOL-USDT-SWAP'), 1, 'PaperAdapter subscribes SOL once');

    srv.connections[0].send(
      JSON.stringify({
        arg: { channel: 'tickers', instId: 'ETH-USDT-SWAP' },
        data: [{ instId: 'ETH-USDT-SWAP', last: '3120.4' }],
      })
    );
    await waitFor(() => tickers.length === 1, 2000, 'PaperAdapter ticker delivery');
    eq(tickers[0].price, 3120.4, 'PaperAdapter receives ticker for pre-OPEN queued symbol');
  } finally {
    paper.close();
    await srv.closeServer();
  }
});

test('endpoints: OKXAdapter and PaperExecutionAdapter use port 443 for EEA & Global and preserve RPI URLs', () => {
  const eea = new OKXAdapter('', '', '', false, 'EEA');
  eq((eea as any).wsBaseUrl, 'wss://wseea.okx.com/ws/v5/public', 'EEA public WS on 443');
  eq((eea as any).wsPrivateUrl, 'wss://wseea.okx.com/ws/v5/private', 'EEA private WS on 443');
  eq((eea as any).getRpiWsUrl(), 'wss://wseea.okx.com/ws/v5/public', 'EEA RPI WS unchanged');

  const auto = new OKXAdapter('', '', '', false, 'AUTO');
  eq((auto as any).wsBaseUrl, 'wss://wseea.okx.com/ws/v5/public', 'AUTO defaults public WS to EEA 443');
  eq((auto as any).wsPrivateUrl, 'wss://wseea.okx.com/ws/v5/private', 'AUTO defaults private WS to EEA 443');

  auto.setRegion('GLOBAL');
  eq((auto as any).wsBaseUrl, 'wss://ws.okx.com/ws/v5/public', 'GLOBAL public WS on 443');
  eq((auto as any).wsPrivateUrl, 'wss://ws.okx.com/ws/v5/private', 'GLOBAL private WS on 443');
  eq((auto as any).getRpiWsUrl(), 'wss://ws.okx.com/ws/v5/public', 'GLOBAL RPI WS unchanged');

  const paper = new PaperExecutionAdapter();
  eq((paper as any).wsBaseUrl, 'wss://wseea.okx.com/ws/v5/public', 'PaperExecutionAdapter public WS on 443');
});

test('WS Private: code=60024 (Wrong passphrase) & close 4001 suspend auth without warn spam or reconnect loop, and recover on updateCredentials', async () => {
  const srv = await startMockWsServer();
  const adapter = new OKXAdapter('test-key', 'test-secret', 'wrong-pass', false, 'EEA');
  const originalWarn = console.warn;
  const capturedWarns: string[] = [];
  console.warn = (...args: any[]) => {
    capturedWarns.push(args.map((a) => String(a)).join(' '));
  };

  try {
    (adapter as any).wsPrivateUrl = srv.url;
    (adapter as any).initPrivateWebSocket();

    await waitFor(
      () =>
        srv.connections.length === 1 &&
        srv.receivedMessages.some((m) => m.connIndex === 0 && m.parsed?.op === 'login'),
      3000,
      'WS Private initial login send'
    );

    // Simulate OKX Private WS rejecting passphrase (60024) and closing with 4001 Login failed.
    srv.connections[0].send(
      JSON.stringify({
        event: 'error',
        code: '60024',
        msg: 'Wrong passphrase',
      })
    );
    try {
      srv.connections[0].close(4001, 'Login failed.');
    } catch {}

    await waitFor(
      () => adapter.isCredentialsPermanentlyFailed(),
      2000,
      'credentialsPermanentlyFailed on 60024'
    );

    const authStatus = adapter.getAuthStatus();
    eq(authStatus.failed, true, 'authStatus.failed is true after 60024');
    ok(authStatus.message.includes('60024'), 'authStatus.message mentions 60024');
    eq((adapter as any).wsPrivateReconnectTimer, undefined, 'no reconnect timer scheduled after 60024/4001');

    // Wait briefly to confirm no reconnect attempt or warn spam happens
    await new Promise((r) => setTimeout(r, 150));
    eq(srv.connections.length, 1, 'does not reconnect after permanent 60024 failure');
    eq(
      capturedWarns.some((w) => w.includes('60024') || w.includes('4001') || w.includes('Login failed')),
      false,
      'does not emit console.warn for 60024/4001 credential mismatch'
    );

    // Updating credentials must reset permanent failure and reconnect cleanly
    adapter.updateCredentials('test-key', 'test-secret', 'right-pass', false, 'EEA');
    (adapter as any).wsPrivateUrl = srv.url;
    // Close the EEA socket attempt if updateCredentials started one on real URL, and connect to mock
    if ((adapter as any).wsPrivate) {
      const prev = (adapter as any).wsPrivate;
      (adapter as any).wsPrivate = undefined;
      try { prev.terminate(); } catch {}
    }
    (adapter as any).initPrivateWebSocket();

    await waitFor(
      () =>
        srv.connections.length >= 2 &&
        srv.receivedMessages.some((m) => m.connIndex === srv.connections.length - 1 && m.parsed?.op === 'login'),
      3000,
      'WS Private reconnect after updateCredentials'
    );

    const latestConn = srv.connections[srv.connections.length - 1];
    latestConn.send(JSON.stringify({ event: 'login', code: '0', msg: '' }));

    await waitFor(
      () => (adapter as any).wsPrivateLoggedIn === true,
      2000,
      'WS Private login confirmed after credential update'
    );
    eq(adapter.isCredentialsPermanentlyFailed(), false, 'credentialsPermanentlyFailed cleared on login');
  } finally {
    console.warn = originalWarn;
    adapter.close();
    await srv.closeServer();
  }
});

// Runner
const run = async (): Promise<void> => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok    ${t.name}`);
    } catch (err: any) {
      failed++;
      console.error(`  FAIL  ${t.name}`);
      console.error(`        ${err?.message || err}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} okx-websocket-resubscription tests passed`);
  if (failed > 0) process.exitCode = 1;
};

void run();
