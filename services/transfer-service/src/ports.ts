import { callService, CircuitBreaker, Bulkhead, getCorrelationId, UpstreamError, AppError, type Logger } from '@cuzdan/common';
import type { FraudDecision, SagaPorts, WalletOp } from './saga.js';

export interface WalletView {
  id: string;
  userId: string;
  accountNo: string;
  ownerName: string;
  status: 'ACTIVE' | 'CLOSED';
}

/** Altyapı hatası mı (devreyi etkiler) yoksa iş kuralı reddi mi (etkilemez)? */
const isInfraError = (err: unknown) => !(err instanceof UpstreamError) || err.status === 0 || err.status >= 500;

export function createPorts(log: Logger, cfg: { walletUrl: string; fraudUrl: string; timeoutMs: number }) {
  const walletBreaker = new CircuitBreaker('wallet-service', log, { failureThreshold: 5, openMs: 5_000 });
  const fraudBreaker = new CircuitBreaker('fraud-check', log, { failureThreshold: 3, openMs: 10_000 });
  // Fonksiyonun eşzamanlılık sınırı (Lambda "reserved concurrency"; yerel emülatör tek çağrı işler).
  const fraudBulkhead = new Bulkhead('fraud-check', { maxConcurrent: Number(process.env.FRAUD_CONCURRENCY ?? 1), maxQueue: 200 });

  const ports: SagaPorts = {
    // Serverless fonksiyon: AWS Lambda Invoke API'si (yerelde Runtime Interface Emulator).
    async fraudCheck(input): Promise<FraudDecision> {
      return fraudBreaker.exec(() => fraudBulkhead.exec(async () => {
        let res: Response;
        try {
          res = await fetch(`${cfg.fraudUrl}/2015-03-31/functions/function/invocations`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...input, correlationId: getCorrelationId() }),
            signal: AbortSignal.timeout(cfg.timeoutMs),
          });
        } catch (err) {
          throw new UpstreamError('fraud-check', 0, { type: 'about:blank', title: 'fraud-check', status: 503, code: 'FRAUD_UNAVAILABLE', detail: (err as Error).message });
        }
        if (!res.ok) throw new UpstreamError('fraud-check', res.status >= 500 ? res.status : 502);
        const body = (await res.json()) as FraudDecision & { errorMessage?: string };
        if (body.errorMessage) throw new UpstreamError('fraud-check', 502, { type: 'about:blank', title: 'fraud-check', status: 502, code: 'FRAUD_ERROR', detail: body.errorMessage });
        return body;
      }), isInfraError);
    },

    async walletOp(op: WalletOp): Promise<void> {
      await walletBreaker.exec(
        () => callService('wallet-service', `${cfg.walletUrl}/internal/wallets/operations`, { method: 'POST', body: op, timeoutMs: cfg.timeoutMs }),
        isInfraError,
      );
    },

    async walletOpApplied(idempotencyKey: string): Promise<boolean> {
      try {
        await walletBreaker.exec(
          () => callService('wallet-service', `${cfg.walletUrl}/internal/wallets/operations/${encodeURIComponent(idempotencyKey)}`, { timeoutMs: cfg.timeoutMs }),
          isInfraError,
        );
        return true;
      } catch (err) {
        if (err instanceof UpstreamError && err.status === 404) return false;
        throw err;
      }
    },
  };

  const wallets = {
    byUser: (userId: string) => walletBreaker.exec(() => callService<WalletView>('wallet-service', `${cfg.walletUrl}/internal/wallets/by-user/${userId}`), isInfraError),
    byAccount: (accountNo: string) =>
      walletBreaker.exec(() => callService<WalletView>('wallet-service', `${cfg.walletUrl}/internal/wallets/by-account/${accountNo}`), isInfraError),
  };

  /** Kullanıcıya dönerken upstream hatasını kendi problem modelimize çevirir. */
  const rethrow = (err: unknown): never => {
    if (err instanceof UpstreamError) {
      if (err.status >= 400 && err.status < 500) throw new AppError(err.status, err.code, err.problem?.detail ?? err.message);
      throw new AppError(503, err.code, `${err.service} şu an yanıt vermiyor`);
    }
    throw err;
  };

  return { ports, wallets, rethrow, breakers: [walletBreaker, fraudBreaker], bulkheads: [fraudBulkhead] };
}
