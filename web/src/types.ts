export interface Money {
  amountMinor: number;
  currency: 'TRY';
  formatted: string;
}

export interface Wallet {
  id: string;
  userId: string;
  accountNo: string;
  ownerName: string;
  balance: Money;
  status: 'ACTIVE' | 'CLOSED';
  version: number;
  updatedAt: string;
}

export type TransferStatus = 'PENDING' | 'DEBITED' | 'CREDITED' | 'COMPLETED' | 'COMPENSATING' | 'ROLLED_BACK' | 'FAILED';
export type StepName = 'FRAUD_CHECK' | 'DEBIT_SENDER' | 'CREDIT_RECEIVER' | 'REFUND_SENDER' | 'COMPLETE';

export interface SagaStep {
  step: StepName;
  status: 'STARTED' | 'SUCCEEDED' | 'FAILED';
  attempt: number;
  compensation: boolean;
  detail?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface Transfer {
  id: string;
  status: TransferStatus;
  direction?: 'OUTGOING' | 'INCOMING';
  from: { accountNo: string; ownerName: string };
  to: { accountNo: string; ownerName: string };
  amount: Money;
  description?: string;
  failure?: { code: string; message: string };
  correlationId: string;
  createdAt: string;
  updatedAt: string;
  saga: { state: string; compensated: boolean; steps: SagaStep[] };
}

export interface Page<T> {
  items: T[];
  total?: number;
  nextCursor?: string;
}

export interface Operation {
  id: string;
  type: 'DEBIT' | 'CREDIT' | 'REFUND' | 'DEPOSIT';
  amount: Money;
  balanceAfter: Money;
  transferId?: string;
  createdAt: string;
}

export interface Notification {
  id: string;
  kind: string;
  title: string;
  body: string;
  transferId?: string;
  createdAt: string;
}

export interface FaultConfig {
  step: string;
  mode: 'ONCE' | 'ALWAYS' | 'RANDOM';
  kind?: 'BEFORE' | 'AFTER';
  probability: number;
  updatedAt?: string;
}

export interface IntegrityCheck {
  id: string;
  title: string;
  ok: boolean;
  detail: string;
}

export interface IntegrityRun {
  id: string;
  status: 'RUNNING' | 'PASSED' | 'FAILED' | 'ERROR';
  phase: 'PREPARING' | 'RUNNING' | 'SETTLING' | 'VERIFYING' | 'DONE';
  params: { count: number; concurrency: number; faultProbability: number };
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  progress: { total: number; finished: number; completed: number; rolledBack: number; failed: number };
  checks: IntegrityCheck[];
  error?: string;
}

export interface LogEntry {
  id: number;
  time: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  service: string;
  correlationId?: string;
  msg: string;
  data: Record<string, unknown>;
}

export interface ServiceHealth {
  name: string;
  status: 'up' | 'down';
  latencyMs: number;
  checks?: Record<string, string>;
}
