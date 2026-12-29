/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  BotStatusResponse,
  AuditLog,
  OrderRecord,
  Position,
  ExecutionMode,
  ProfileType,
} from './shared/types';
import { BloombergTerminal } from './components/BloombergTerminal';
import { useDynamicTaskbar } from './hooks/useDynamicTaskbar';

export default function App() {
  const [status, setStatus] = useState<BotStatusResponse | null>(null);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [orders, setOrders] = useState<OrderRecord[]>([]);

  // Activate dynamic taskbar title & badge (memoized, no timer loop)
  useDynamicTaskbar({ status });
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isReconciling, setIsReconciling] = useState<boolean>(false);
  const [isScanningNow, setIsScanningNow] = useState<boolean>(false);

  // Live Heartbeat & Network Telemetry state
  const [tickCount, setTickCount] = useState<number>(0);
  const [lastSyncAt, setLastSyncAt] = useState<number>(() => Date.now());
  const [pingMs, setPingMs] = useState<number>(12);
  const isFetchingStatusRef = useRef<boolean>(false);
  const isFetchingLogsRef = useRef<boolean>(false);
  const isFetchingOrdersRef = useRef<boolean>(false);
  const statusFailStreakRef = useRef<number>(0);
  const logsFailStreakRef = useRef<number>(0);
  const ordersFailStreakRef = useRef<number>(0);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollCounterRef = useRef<number>(0);
  const lastOrdersVersionRef = useRef<number>(0);

  // Auto-dismiss alert banners after 10 seconds
  useEffect(() => {
    if (!errorMessage && !successMessage) return;
    const timer = setTimeout(() => {
      setErrorMessage(null);
      setSuccessMessage(null);
    }, 10000);
    return () => clearTimeout(timer);
  }, [errorMessage, successMessage]);

  const handleDismissAlert = () => {
    setErrorMessage(null);
    setSuccessMessage(null);
  };

  // Authentication token stored locally for control endpoints
  const [controlToken, setControlToken] = useState<string>(() => {
    return localStorage.getItem('tb5_control_token') || 'tradebot5_admin_token';
  });

  const handleUpdateControlToken = (token: string) => {
    const trimmed = token.trim();
    localStorage.setItem('tb5_control_token', trimmed);
    setControlToken(trimmed);
    setSuccessMessage('Bot Control Token a fost actualizat și salvat local.');
  };

  const getAuthHeaders = () => ({
    'Content-Type': 'application/json',
    'x-bot-token': controlToken || 'tradebot5_admin_token',
  });

  const safeJson = async (res: Response): Promise<any> => {
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return {
        success: false,
        error: `Serverul a returnat un răspuns temporar invalid (HTTP ${res.status}). Reîncercați în câteva secunde.`,
      };
    }
  };

  const fetchStatus = async () => {
    if (isFetchingStatusRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    isFetchingStatusRef.current = true;
    const t0 = performance.now();
    try {
      const qs =
        lastOrdersVersionRef.current > 0
          ? `?ordersVersion=${lastOrdersVersionRef.current}`
          : '';
      const res = await fetch(`/api/bot/status${qs}`, {
        signal: pollAbortRef.current?.signal,
      });
      const contentType = res.headers.get('content-type');
      if (res.ok && contentType && contentType.includes('application/json')) {
        const data: any = await res.json();
        const elapsed = Math.max(1, Math.round(performance.now() - t0));
        statusFailStreakRef.current = 0;
        setStatus(data);
        if (typeof data.ordersVersion === 'number' && data.ordersVersion > 0) {
          lastOrdersVersionRef.current = data.ordersVersion;
        }
        if (data.activeControlToken && typeof data.activeControlToken === 'string') {
          const currentSaved = localStorage.getItem('tb5_control_token');
          if (!currentSaved || currentSaved !== data.activeControlToken) {
            setControlToken(data.activeControlToken);
            localStorage.setItem('tb5_control_token', data.activeControlToken);
          }
        }
        if (!data.ordersUnchanged && Array.isArray(data.orders)) {
          setOrders(data.orders);
        }
        setPingMs(elapsed);
        setLastSyncAt(Date.now());
        setTickCount((c) => c + 1);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || pollAbortRef.current?.signal.aborted) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      statusFailStreakRef.current += 1;
      if (statusFailStreakRef.current >= 3) {
        console.warn('[Network] Transient error fetching status:', err);
      }
    } finally {
      isFetchingStatusRef.current = false;
    }
  };

  const fetchLogs = async () => {
    if (isFetchingLogsRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    isFetchingLogsRef.current = true;
    try {
      const res = await fetch('/api/bot/logs?limit=100', {
        signal: pollAbortRef.current?.signal,
      });
      const contentType = res.headers.get('content-type');
      if (res.ok && contentType && contentType.includes('application/json')) {
        const data = await res.json();
        logsFailStreakRef.current = 0;
        if (Array.isArray(data)) {
          setLogs(data.slice(0, 100));
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || pollAbortRef.current?.signal.aborted) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      logsFailStreakRef.current += 1;
      if (logsFailStreakRef.current >= 3) {
        console.warn('[Network] Transient error fetching logs:', err);
      }
    } finally {
      isFetchingLogsRef.current = false;
    }
  };

  const fetchOrders = async () => {
    if (isFetchingOrdersRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    isFetchingOrdersRef.current = true;
    try {
      const res = await fetch('/api/bot/orders', {
        signal: pollAbortRef.current?.signal,
      });
      const contentType = res.headers.get('content-type');
      if (res.ok && contentType && contentType.includes('application/json')) {
        const data = await res.json();
        ordersFailStreakRef.current = 0;
        if (Array.isArray(data)) {
          setOrders(data.slice(0, 150));
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || pollAbortRef.current?.signal.aborted) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      ordersFailStreakRef.current += 1;
      if (ordersFailStreakRef.current >= 3) {
        console.warn('[Network] Transient error fetching orders:', err);
      }
    } finally {
      isFetchingOrdersRef.current = false;
    }
  };

  useEffect(() => {
    pollAbortRef.current = new AbortController();
    fetchStatus();
    fetchLogs();

    // Unified single-flight polling every 4s (status includes orders & sentiment; logs fetched every 8s)
    const interval = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      pollCounterRef.current += 1;
      fetchStatus();
      if (pollCounterRef.current % 2 === 0) {
        fetchLogs();
      }
    }, 4000);

    // Background keep-alive when tab is hidden
    let worker: Worker | null = null;
    try {
      const workerBlob = new Blob(
        [`setInterval(function() { postMessage('tick'); }, 20000);`],
        { type: 'application/javascript' }
      );
      worker = new Worker(URL.createObjectURL(workerBlob));
      worker.onmessage = () => {
        if (document.visibilityState === 'hidden') {
          fetch('/api/health').catch(() => {});
        }
      };
    } catch {}

    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        fetchStatus();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);

    return () => {
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
      clearInterval(interval);
      if (worker) worker.terminate();
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, []);

  const switchExecutionMode = async (mode: ExecutionMode) => {
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      const res = await fetch('/api/bot/mode', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ mode }),
      });
      const data = await safeJson(res);

      if (!res.ok) {
        setErrorMessage(data.error || 'Eroare la schimbarea modului de execuție');
      } else {
        try {
          localStorage.setItem('tb5_execution_mode_backup', mode);
        } catch {}
        setSuccessMessage(`Modul de execuție a fost schimbat în ${mode}`);
        await fetchStatus();
        await fetchLogs();
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Eroare la schimbarea modului');
    }
  };

  const handleUpdateCredentials = async (
    apiKey: string,
    secretKey: string,
    passphrase: string,
    testnet: boolean,
    region: 'EEA' | 'GLOBAL' | 'AUTO' = 'EEA'
  ): Promise<{ success: boolean; error?: string }> => {
    setErrorMessage(null);
    setSuccessMessage(null);
    const cleanKey = (apiKey || '').trim();
    const cleanSecret = (secretKey || '').trim();
    const cleanPass = (passphrase || '').trim();
    const cleanRegion = region || 'EEA';
    const isDemo = Boolean(testnet);

    if (cleanKey && cleanSecret && cleanPass) {
      try {
        localStorage.setItem(
          'tb5_okx_creds_backup',
          JSON.stringify({
            apiKey: cleanKey,
            secretKey: cleanSecret,
            passphrase: cleanPass,
            testnet: isDemo,
            region: cleanRegion,
          })
        );
      } catch {}
    }

    try {
      const res = await fetch('/api/bot/credentials', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          apiKey: cleanKey,
          secretKey: cleanSecret,
          passphrase: cleanPass,
          testnet: isDemo,
          region: cleanRegion,
        }),
      });
      const data = await safeJson(res);
      if (!res.ok) {
        const err = data.error || 'Eroare la salvarea cheilor OKX';
        setErrorMessage(err);
        return { success: false, error: err };
      }
      setSuccessMessage(data.message || 'Cheile OKX au fost salvate persistent și verificate.');
      await fetchStatus();
      await fetchLogs();
      return { success: true };
    } catch (err: any) {
      const errMsg = err.message || 'Eroare de rețea la salvarea cheilor';
      setErrorMessage(errMsg);
      return { success: false, error: errMsg };
    }
  };

  const handleTestOKXConnection = async (creds?: {
    apiKey?: string;
    secretKey?: string;
    passphrase?: string;
    isDemo?: boolean;
  }) => {
    try {
      const res = await fetch('/api/bot/okx/test-connection', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify(creds || {}),
      });
      return await safeJson(res);
    } catch (err: any) {
      return { reachable: false, authenticated: false, error: err.message || 'Eroare la testarea conexiunii OKX' };
    }
  };

  const handleSaveTelegramConfig = async (token: string, chatId: string, botUsername?: string) => {
    try {
      const res = await fetch('/api/bot/telegram/config', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ token, chatId, botUsername }),
      });
      const data = await safeJson(res);
      if (!res.ok || !data.success) {
        return { success: false, error: data.error || 'Eroare la salvarea configurației Telegram' };
      }
      setSuccessMessage(data.message || 'Configurația Telegram a fost salvată.');
      await fetchStatus();
      return { success: true, message: data.message, status: data.status };
    } catch (err: any) {
      return { success: false, error: err.message || 'Eroare de rețea la salvarea Telegram' };
    }
  };

  const handleUpdateLeverage = async (leverage: number, marginMode: 'cross' | 'isolated', enabled: boolean) => {
    try {
      const res = await fetch('/api/bot/leverage', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ leverage, marginMode, enabled }),
      });
      const data = await safeJson(res);
      if (!res.ok) {
        const err = data.error || 'Eroare la actualizarea levierului';
        setErrorMessage(err);
        return { success: false, error: err };
      }
      setSuccessMessage(data.enabled ? `Levier activat la ${data.leverage}x (${data.marginMode.toUpperCase()})` : 'Levier dezactivat (1x Spot-like)');
      await fetchStatus();
      return { success: true };
    } catch (err: any) {
      const errStr = err.message || 'Eroare de rețea la salvarea levierului';
      setErrorMessage(errStr);
      return { success: false, error: errStr };
    }
  };

  const handleTestTelegramConnection = async (token?: string, chatId?: string) => {
    try {
      const res = await fetch('/api/bot/telegram/test-connection', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ token, chatId }),
      });
      return await safeJson(res);
    } catch (err: any) {
      return {
        success: false,
        reachable: false,
        validToken: false,
        error: err.message || 'Eroare de rețea la testarea Telegram',
      };
    }
  };

  const handleToggleTelegramNotifications = async (enabled?: boolean) => {
    try {
      const res = await fetch('/api/bot/telegram/toggle', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify(typeof enabled === 'boolean' ? { enabled } : {}),
      });
      const data = await safeJson(res);
      if (!res.ok || !data.success) {
        const errMsg = data?.error || 'Eroare la comutarea notificărilor Telegram';
        setErrorMessage(errMsg);
        return { success: false, error: errMsg };
      }
      setSuccessMessage(
        data.message ||
          (data.enabled
            ? 'Notificările Telegram au fost PORNITE (ON).'
            : 'Notificările Telegram au fost OPRITE (OFF).')
      );
      await fetchStatus();
      return { success: true, enabled: Boolean(data.enabled), message: data.message };
    } catch (err: any) {
      const errMsg = err?.message || 'Eroare de rețea la comutarea notificărilor Telegram';
      setErrorMessage(errMsg);
      return { success: false, error: errMsg };
    }
  };

  const resetPaperAccount = async () => {
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const res = await fetch('/api/bot/paper-reset', {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      const data = await safeJson(res);
      if (!res.ok) {
        setErrorMessage(data.error || 'Failed to reset paper account');
      } else {
        setSuccessMessage('Paper account reset successfully to $200.00');
        await fetchStatus();
        await fetchLogs();
        await fetchOrders();
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to reset paper account');
    }
  };

  const toggleKillswitch = async () => {
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const res = await fetch('/api/bot/killswitch', {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      const data = await safeJson(res);
      if (!res.ok || data.success === false) {
        setErrorMessage(data.error || 'Failed to toggle kill switch');
      } else {
        if (data.status) {
          setStatus(data.status);
        }
        setSuccessMessage(
          data.killSwitchEngaged
            ? 'OPRIRE DE URGENȚĂ (KILL SWITCH) ACTIVATĂ! Toți boții au fost opriți.'
            : 'Kill Switch dezactivat. Sistemul este pregătit.'
        );
        await fetchStatus();
        await fetchLogs();
        await fetchOrders();
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to toggle kill switch');
    }
  };

  const switchProfile = async (profile: ProfileType) => {
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const res = await fetch('/api/bot/profile', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ profile }),
      });
      const data = await safeJson(res);
      if (!res.ok) {
        setErrorMessage(data.error || 'Failed to switch profile');
      } else {
        setSuccessMessage(`Active profile set to ${profile}`);
        await fetchStatus();
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to switch profile');
    }
  };

  const updateProfileSettings = async (profileType: ProfileType, settings: any) => {
    setErrorMessage(null);
    try {
      const res = await fetch('/api/bot/profile/settings', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ profileType, settings }),
      });
      const data = await safeJson(res);
      if (!res.ok || data.success === false) {
        const errStr = data.error || 'Failed to update settings';
        setErrorMessage(errStr);
        return { success: false, error: errStr, errors: data.errors };
      } else {
        if (data.status) setStatus(data.status);
        return { success: true };
      }
    } catch (err: any) {
      const errStr = err.message || 'Failed to update settings';
      setErrorMessage(errStr);
      return { success: false, error: errStr };
    }
  };

  const closePositionManually = async (symbol: string) => {
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const res = await fetch(`/api/bot/position/${symbol}/close`, {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      const data = await safeJson(res);
      if (!res.ok) {
        setErrorMessage(data.error || 'Failed to close position');
      } else {
        setSuccessMessage(`Closed position for ${symbol}`);
        await fetchStatus();
        await fetchOrders();
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to close position');
    }
  };

  const handleTriggerScan = async () => {
    setIsScanningNow(true);
    setErrorMessage(null);
    try {
      const res = await fetch('/api/bot/scanner/scan', {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      const data = await safeJson(res);
      if (!res.ok) {
        setErrorMessage(data.error || 'Scan failed');
      } else {
        setSuccessMessage(`Universe scan completed. Found ${data.length || 0} candidates.`);
        await fetchStatus();
        await fetchLogs();
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Scan failed');
    } finally {
      setIsScanningNow(false);
    }
  };

  const handleClearLogs = async () => {
    try {
      const res = await fetch('/api/bot/logs/clear', {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      if (res.ok) {
        setLogs([]);
        setSuccessMessage('Desk Audit Feed cleared.');
        await fetchLogs();
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to clear logs');
    }
  };

  const handleClearOrders = async () => {
    try {
      const res = await fetch('/api/bot/orders/clear', {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      if (res.ok) {
        setOrders([]);
        setSuccessMessage('Order Blotter history cleared.');
        await fetchOrders();
        await fetchLogs();
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to clear orders');
    }
  };

  return (
      <BloombergTerminal
      status={status}
      logs={logs}
      orders={orders}
      telemetry={{
        tickCount,
        lastSyncAt,
        pingMs,
        rxFlash: false,
      }}
      onRefresh={() => {
        fetchStatus();
        fetchLogs();
        fetchOrders();
      }}
      onSwitchMode={switchExecutionMode}
      onSwitchProfile={switchProfile}
      onUpdateProfileSettings={updateProfileSettings}
      onClosePosition={closePositionManually}
      onResetPaper={resetPaperAccount}
      onToggleKillSwitch={toggleKillswitch}
      onTriggerScan={handleTriggerScan}
      onClearLogs={handleClearLogs}
      onClearOrders={handleClearOrders}
      onUpdateCredentials={handleUpdateCredentials}
      onTestOKXConnection={handleTestOKXConnection}
      onUpdateLeverage={handleUpdateLeverage}
      onSaveTelegramConfig={handleSaveTelegramConfig}
      onTestTelegramConnection={handleTestTelegramConnection}
      onToggleTelegramNotifications={handleToggleTelegramNotifications}
      controlToken={controlToken}
      onUpdateControlToken={handleUpdateControlToken}
      errorMessage={errorMessage}
      successMessage={successMessage}
      onDismissAlert={handleDismissAlert}
    />
  );
}
