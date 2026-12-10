import { evaluate, type FraudCheckEvent, type FraudDecision } from './rules.js';

/**
 * AWS Lambda biçiminde handler: (event, context) => Promise<sonuç>.
 * Aynı kod değiştirilmeden AWS Lambda'ya yüklenebilir. Yerelde AWS'nin resmi Lambda taban
 * imajında, Runtime Interface Emulator (RIE) ile çalışır ve AWS'nin Invoke API'siyle çağrılır:
 *   POST http://fraud-check:8080/2015-03-31/functions/function/invocations
 */
interface LambdaContext {
  awsRequestId?: string;
  functionName?: string;
}

type Event = (FraudCheckEvent & { correlationId?: string }) | { ping: true };

export const handler = async (event: Event, context: LambdaContext): Promise<FraudDecision | { pong: true }> => {
  if ('ping' in event) return { pong: true };
  const result = evaluate(event);
  // Lambda'da stdout CloudWatch'a gider; burada da docker log'una yapılandırılmış JSON olarak düşer.
  console.log(
    JSON.stringify({
      level: result.decision === 'REJECT' ? 'warn' : 'info',
      time: new Date().toISOString(),
      service: 'fraud-check',
      correlationId: event.correlationId,
      requestId: context?.awsRequestId,
      msg: 'dolandırıcılık kontrolü',
      transferId: event.transferId,
      decision: result.decision,
      score: result.score,
      reasons: result.reasons,
    }),
  );
  return result;
};
