import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import $RefParser from '@apidevtools/json-schema-ref-parser';
import { parse } from 'yaml';
import type { FastifyInstance, RouteOptions, FastifySchema } from 'fastify';

/**
 * Design-first: route'lar OpenAPI dosyasından türetilir.
 * Kod, operationId ile bir işleyici bağlar; HTTP metodu, yol ve istek doğrulama şemaları
 * (body, path, query, header) doğrudan spec'ten gelir. Spec'te olmayan bir route eklenemez,
 * spec'teki her operasyonun kodda karşılığı olduğu açılışta ve CI'daki sözleşme testinde denetlenir.
 */
type Json = Record<string, any>;

export interface Operation {
  operationId: string;
  method: string;
  path: string;
  url: string;
  schema: FastifySchema;
  responses: Json;
  deprecated: boolean;
}

export class OpenApiSpec {
  readonly operations = new Map<string, Operation>();
  private readonly bound = new Set<string>();

  private constructor(readonly doc: Json) {
    for (const [path, item] of Object.entries<Json>(doc.paths ?? {})) {
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        const op = item[method] as Json | undefined;
        if (!op?.operationId) continue;
        this.operations.set(op.operationId, {
          operationId: op.operationId,
          method: method.toUpperCase(),
          path,
          url: path.replace(/\{([^}]+)\}/g, ':$1'),
          schema: toFastifySchema([...(item.parameters ?? []), ...(op.parameters ?? [])], op.requestBody),
          responses: op.responses ?? {},
          deprecated: Boolean(op.deprecated),
        });
      }
    }
  }

  static async load(file: string): Promise<OpenApiSpec> {
    // Önce YAML'ın geçerli olduğunu doğrula, sonra harici $ref'leri (common.yaml) çözerek aç.
    parse(readFileSync(file, 'utf8'));
    const deref = (await $RefParser.dereference(resolve(file))) as Json;
    return new OpenApiSpec(deref);
  }

  /** operationId'ye işleyici bağlar. Spec'te olmayan operationId'de hata fırlatır. */
  route(app: FastifyInstance, operationId: string, opts: Omit<RouteOptions, 'method' | 'url' | 'schema'>): void {
    const op = this.operations.get(operationId);
    if (!op) throw new Error(`OpenAPI spec'te '${operationId}' operasyonu yok`);
    this.bound.add(operationId);
    const onSend = op.deprecated
      ? [
          async (_req: unknown, reply: { header: (k: string, v: string) => void }, payload: unknown) => {
            reply.header('Deprecation', 'true');
            reply.header('Sunset', 'Wed, 30 Jun 2027 23:59:59 GMT');
            reply.header('Link', `<${op.path.replace('/v1/', '/v2/')}>; rel="successor-version"`);
            return payload;
          },
        ]
      : undefined;
    app.route({ ...opts, method: op.method as RouteOptions['method'], url: op.url, schema: op.schema, ...(onSend ? { onSend } : {}) } as RouteOptions);
  }

  /** Spec'te tanımlı ama koda bağlanmamış operasyonlar (sözleşme boşluğu). */
  unbound(exclude: string[] = []): string[] {
    return [...this.operations.keys()].filter((id) => !this.bound.has(id) && !exclude.includes(id));
  }
}

function toFastifySchema(parameters: Json[], requestBody?: Json): FastifySchema {
  const groups: Record<string, { type: 'object'; properties: Json; required: string[] }> = {};
  const target: Record<string, string> = { path: 'params', query: 'querystring', header: 'headers' };
  for (const p of parameters) {
    const key = target[p.in];
    if (!key) continue;
    groups[key] ??= { type: 'object', properties: {}, required: [] };
    const name = p.in === 'header' ? String(p.name).toLowerCase() : p.name;
    groups[key].properties[name] = p.schema ?? {};
    if (p.required) groups[key].required.push(name);
  }
  const schema: FastifySchema = { ...groups };
  const body = requestBody?.content?.['application/json']?.schema;
  if (body) schema.body = body;
  return schema;
}

/** Fastify'ın AJV ayarları: OpenAPI 3.0 anahtar kelimelerini (example, nullable, deprecated) tanır. */
export const ajvOptions = {
  customOptions: { removeAdditional: false as const, coerceTypes: 'array' as const, useDefaults: true, strict: false, allErrors: true },
};
