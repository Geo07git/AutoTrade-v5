import { OKXAdapter } from '../OKXAdapter';

const ok = (cond: boolean, msg: string) => {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
};

const eq = <T>(actual: T, expected: T, msg: string) => {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${msg}): expected ${String(expected)}, got ${String(actual)}`);
  }
};

type TestFn = () => Promise<void> | void;
const tests: Array<{ name: string; fn: TestFn }> = [];
const test = (name: string, fn: TestFn) => tests.push({ name, fn });

const baseParams = {
  instId: 'ZEC-USD_UM_XPERP-310530',
  direction: 'neutral' as const,
  minPx: 815,
  maxPx: 860,
  gridNum: 5,
  runType: '1' as const,
  lever: 5,
  sz: 15,
  tpRatio: 0.05,
  slRatio: 0.025,
  maxAllowedMarginUSD: 16,
  maxAllowedLeverage: 5,
};

function makeMockAdapter(): OKXAdapter {
  return new OKXAdapter('test-key', 'test-secret', 'test-pass', false, 'EEA');
}

function makeMockFetch(opts?: {
  minInvestmentAmt?: string;
  orderAlgoStatus?: number;
  orderAlgoBody?: any;
  throwOrderAlgoTimeout?: boolean;
}) {
  let orderAlgoCalls = 0;
  let pendingChecks = 0;

  const fetchMock: typeof fetch = async (input: any) => {
    const url = String(input);
    const jsonResp = (body: any, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    if (url.includes('/api/v5/account/config')) {
      return jsonResp({
        code: '0',
        data: [{ perm: 'read_only,trade', acctLv: '2', posMode: 'net_mode' }],
      });
    }
    if (url.includes('/api/v5/account/balance')) {
      return jsonResp({
        code: '0',
        data: [
          {
            totalEq: '29.97',
            details: [{ ccy: 'USDC', cashBal: '29.97', availBal: '29.97', eqUsd: '29.97', frozenBal: '0' }],
          },
        ],
      });
    }
    if (url.includes('/api/v5/public/instruments')) {
      return jsonResp({
        code: '0',
        data: [
          {
            instId: 'ZEC-USD_UM_XPERP-310530',
            state: 'live',
            ctVal: '0.01',
            minSz: '1',
            lotSz: '1',
            tickSz: '0.01',
            lever: '50',
            settleCcy: 'USD',
          },
        ],
      });
    }
    if (url.includes('/api/v5/market/ticker')) {
      return jsonResp({ code: '0', data: [{ last: '838.5', markPx: '838.5' }] });
    }
    if (url.includes('/api/v5/tradingBot/grid/orders-algo-pending')) {
      pendingChecks++;
      return jsonResp({ code: '0', data: [] });
    }
    if (url.includes('/api/v5/tradingBot/grid/orders-algo-history')) {
      return jsonResp({ code: '0', data: [] });
    }
    if (url.includes('/api/v5/tradingBot/grid/min-investment')) {
      return jsonResp({
        code: '0',
        data: [{ minInvestmentData: [{ amt: opts?.minInvestmentAmt ?? '13.64', ccy: 'USD' }], singleAmt: '0' }],
      });
    }
    if (url.includes('/api/v5/tradingBot/grid/order-algo')) {
      orderAlgoCalls++;
      if (opts?.throwOrderAlgoTimeout) {
        throw new Error('The operation was aborted due to timeout');
      }
      return jsonResp(
        opts?.orderAlgoBody ?? {
          code: '51000',
          msg: 'Parameter instId error',
          data: [{ algoId: '', sCode: '51000', sMsg: 'Parameter instId error' }],
        },
        opts?.orderAlgoStatus ?? 200
      );
    }
    return jsonResp({ code: '0', data: [] });
  };

  return {
    fetchMock,
    getOrderAlgoCalls: () => orderAlgoCalls,
    getPendingChecks: () => pendingChecks,
  };
}

test('refuses unconfirmed execution, non-_UM_XPERP, cap breaches, and minInvestment overflow before sending', async () => {
  const origFetch = globalThis.fetch;
  const mock = makeMockFetch({ minInvestmentAmt: '13.64' });
  globalThis.fetch = mock.fetchMock;
  try {
    const adapter = makeMockAdapter();

    const unconfirmed = await adapter.executeControlledNativeGridSingleAttempt({
      ...baseParams,
      confirmOperatorApproved: false,
    });
    eq(unconfirmed.attempted, false, 'unconfirmed request must not attempt LIVE POST');
    eq(unconfirmed.refusedReason, 'CONFIRMATION_REQUIRED', 'returns CONFIRMATION_REQUIRED');

    const badInst = await adapter.executeControlledNativeGridSingleAttempt({
      ...baseParams,
      instId: 'ZEC-USDT-SWAP',
      confirmOperatorApproved: true,
    });
    eq(badInst.attempted, false, 'rejects non-_UM_XPERP instrument');
    eq(badInst.refusedReason, 'PREFLIGHT_BLOCKED', 'blocked in preflight');

    const overCap = await adapter.executeControlledNativeGridSingleAttempt({
      ...baseParams,
      sz: 25,
      maxAllowedMarginUSD: 16,
      confirmOperatorApproved: true,
    });
    eq(overCap.attempted, false, 'rejects margin exceeding maxAllowedMarginUSD');
    ok(String(overCap.error).includes('plafonul') || String(overCap.error).includes('limita'), 'explains cap breach');

    // minInvestment exceeding operator cap blocks preflight
    globalThis.fetch = makeMockFetch({ minInvestmentAmt: '22.50' }).fetchMock;
    const minTooHigh = await adapter.inspectControlledNativeGridProbe({
      ...baseParams,
      maxAllowedMarginUSD: 16,
    });
    eq(minTooHigh.ready, false, 'preflight blocks when min-investment > maxAllowedMarginUSD');
    eq(mock.getOrderAlgoCalls(), 0, 'zero order-algo POST calls sent on guard refusals');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('fires AT MOST ONE zero-retry order-algo attempt, parses exact 51000/51001 error, and blocks 2nd call', async () => {
  const origFetch = globalThis.fetch;
  const mock = makeMockFetch({
    orderAlgoBody: {
      code: '51000',
      msg: 'Parameter instId error',
      data: [{ algoId: '', sCode: '51000', sMsg: 'Parameter instId error' }],
    },
  });
  globalThis.fetch = mock.fetchMock;
  try {
    const adapter = makeMockAdapter();
    const res1 = await adapter.executeControlledNativeGridSingleAttempt({
      ...baseParams,
      confirmOperatorApproved: true,
    });
    eq(res1.attempted, true, 'first approved attempt fires order-algo once');
    eq(mock.getOrderAlgoCalls(), 1, 'strictly 1 order-algo POST call, zero retries');
    eq(res1.okxResponse?.code, '51000', 'captures exact OKX code 51000');
    eq(res1.okxResponse?.sCode, '51000', 'captures exact sub-code 51000');
    ok(mock.getPendingChecks() >= 2, 'runs immediate read-only pending check after POST');

    // Second attempt in same session must be refused locally without touching OKX
    const res2 = await adapter.executeControlledNativeGridSingleAttempt({
      ...baseParams,
      confirmOperatorApproved: true,
    });
    eq(res2.attempted, false, 'second attempt is blocked by single-attempt latch');
    eq(res2.refusedReason, 'SINGLE_ATTEMPT_ALREADY_CONSUMED', 'returns SINGLE_ATTEMPT_ALREADY_CONSUMED');
    eq(mock.getOrderAlgoCalls(), 1, 'order-algo POST still called only once total');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('marks uncertainOutcome without retrying on timeout and runs read-only post-verification', async () => {
  const origFetch = globalThis.fetch;
  const mock = makeMockFetch({ throwOrderAlgoTimeout: true });
  globalThis.fetch = mock.fetchMock;
  try {
    const adapter = makeMockAdapter();
    const res = await adapter.executeControlledNativeGridSingleAttempt({
      ...baseParams,
      confirmOperatorApproved: true,
    });
    eq(res.attempted, true, 'attempt flagged true');
    eq(res.uncertainOutcome, true, 'timeout flags uncertainOutcome=true');
    eq(mock.getOrderAlgoCalls(), 1, 'ZERO retries on timeout');
    ok(res.postCheckReadOnly !== null, 'executes read-only verification after timeout');
  } finally {
    globalThis.fetch = origFetch;
  }
});

const run = async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok    ${t.name}`);
    } catch (err: any) {
      failed++;
      console.error(`  FAIL  ${t.name}\n        ${err?.message || err}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} controlled-native-grid-probe tests passed`);
  if (failed > 0) process.exitCode = 1;
};

void run();
