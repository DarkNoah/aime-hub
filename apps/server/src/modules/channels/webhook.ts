import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ORPCError } from '@orpc/server';
import type { DataSource } from 'typeorm';
import {
  webhookPathPrefix,
  type ChannelScope,
  type WebhookConnection,
  type WebhookSettings,
} from '@aime/shared/channels';
import type { SecretBox } from '../../lib/secret-box.js';
import {
  ChannelTargets,
  readChannelTarget,
  type StoredTarget,
} from './targets.js';

type PublicRow = StoredTarget & {
  id: string;
  external_bot_id: string;
  enabled: boolean;
  additional_prompt: string;
  display_name: string;
};
type Row = PublicRow & {
  revision: string;
  actor_id: string;
  credential: string;
  connection_key: string;
};
const scopedWebhook = "scope_key=$1 AND provider='webhook'";

function view(row: PublicRow): WebhookConnection {
  return {
    id: row.id,
    name: row.display_name || 'Webhook',
    enabled: row.enabled,
    target: readChannelTarget(row),
    additionalPrompt: row.additional_prompt,
    webhookPath: webhookPathPrefix + row.external_bot_id,
  };
}

function matches(value: string, expected: string) {
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class WebhookChannels {
  constructor(
    private db: DataSource,
    private targets: ChannelTargets,
    private secrets: SecretBox,
  ) {}

  async get(actor: string, scope: ChannelScope) {
    const key = await this.targets.managedScopeKey(actor, scope);
    const [row]: Row[] = await this.db.query(
      `SELECT * FROM channel_connections WHERE ${scopedWebhook} AND connection_key=''`,
      [key],
    );
    return row ? view(row) : null;
  }

  async list(actor: string, scope: ChannelScope) {
    const key = await this.targets.managedScopeKey(actor, scope);
    const rows: PublicRow[] = await this.db.query(
      `SELECT id, external_bot_id, enabled, target, thread_id, additional_prompt, display_name
       FROM channel_connections WHERE ${scopedWebhook} ORDER BY display_name, id`,
      [key],
    );
    return rows.map(view);
  }

  async save(
    actor: string,
    scope: ChannelScope,
    data: WebhookSettings,
    selection:
      | { requestId: string; endpointId?: string }
      | { connectionId?: string } = {},
  ) {
    const key = await this.targets.managedScopeKey(actor, scope);
    const create = 'requestId' in selection ? selection : undefined;
    const requestId = create?.requestId;
    const connectionId =
      'connectionId' in selection ? selection.connectionId : undefined;
    return this.db.transaction(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'channel:webhook:' + key,
      ]);
      const [old]: Row[] = await db.query(
        `SELECT * FROM channel_connections WHERE ${scopedWebhook} AND ${connectionId ? 'id=$2' : 'connection_key=$2'} FOR UPDATE`,
        [key, connectionId ?? requestId ?? ''],
      );
      if (connectionId && !old) throw new ORPCError('NOT_FOUND');
      if (requestId && old) return view(old);
      const id = old?.id ?? randomUUID();
      const endpointId = old?.external_bot_id ?? create?.endpointId ?? id;
      const connectionKey = old?.connection_key ?? requestId ?? '';
      const name =
        (data.name ?? old?.display_name) ||
        (connectionKey ? `Webhook · ${id.slice(0, 8)}` : 'Webhook');
      const credential = data.secret
        ? this.secrets.seal(data.secret, id)
        : old?.credential;
      if (!credential) throw new ORPCError('BAD_REQUEST');
      const threadId = await this.targets.resolveThreadBinding(
        actor,
        scope,
        data.target,
        old,
      );
      const [row]: Row[] = await db.query(
        `INSERT INTO channel_connections (id,scope_key,provider,actor_id,external_bot_id,credential,sender_ids,enabled,target,thread_id,revision,additional_prompt,connection_key,display_name)
         VALUES ($1,$2,'webhook',$3,$4,$5,ARRAY['webhook'],$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT(provider,external_bot_id) DO UPDATE SET actor_id=EXCLUDED.actor_id,credential=EXCLUDED.credential,display_name=EXCLUDED.display_name,
         enabled=EXCLUDED.enabled,target=EXCLUDED.target,thread_id=EXCLUDED.thread_id,revision=EXCLUDED.revision,additional_prompt=EXCLUDED.additional_prompt
         WHERE channel_connections.id=EXCLUDED.id RETURNING *`,
        [
          id,
          key,
          actor,
          endpointId,
          credential,
          data.enabled,
          data.target.type,
          threadId,
          randomUUID(),
          data.additionalPrompt ?? old?.additional_prompt ?? '',
          connectionKey,
          name,
        ],
      );
      if (!row) throw new ORPCError('CONFLICT');
      return view(row);
    });
  }

  async remove(actor: string, scope: ChannelScope, connectionId?: string) {
    const key = await this.targets.managedScopeKey(actor, scope);
    await this.db.query(
      `DELETE FROM channel_connections WHERE ${scopedWebhook} AND ${connectionId ? 'id=$2' : "connection_key=''"}`,
      connectionId ? [key, connectionId] : [key],
    );
  }

  async trigger(
    actor: string,
    input: {
      scope: ChannelScope;
      connectionId: string;
      deliveryId: string;
      kind: string;
      payload: unknown;
    },
  ) {
    const key = await this.targets.managedScopeKey(actor, input.scope);
    const [row]: Pick<Row, 'id' | 'revision' | 'display_name' | 'actor_id'>[] =
      await this.db.query(
        `SELECT id, revision, display_name, actor_id FROM channel_connections WHERE ${scopedWebhook} AND id=$2 AND enabled`,
        [key, input.connectionId],
      );
    if (!row) throw new ORPCError('NOT_FOUND');
    // Delivery runs with the identity bound to the connection.
    if (row.actor_id !== actor) throw new ORPCError('FORBIDDEN');
    const result = await this.deliver(
      row,
      input.kind,
      input.payload,
      input.deliveryId,
    );
    if (result === 'inactive') throw new ORPCError('CONFLICT');
    return { accepted: true as const, duplicate: result === 'duplicate' };
  }

  async receive(endpointId: string, request: Request) {
    const [row]: Row[] = await this.db.query(
      "SELECT * FROM channel_connections WHERE external_bot_id=$1 AND provider='webhook'",
      [endpointId],
    );
    if (!row) return new Response(null, { status: 404 });
    const secret = this.secrets.open(row.credential, row.id);
    const bytes = Buffer.from(await request.arrayBuffer());
    const signature = request.headers.get('x-hub-signature-256');
    const authorized = signature
      ? matches(
          signature,
          'sha256=' + createHmac('sha256', secret).update(bytes).digest('hex'),
        )
      : matches(request.headers.get('authorization') ?? '', 'Bearer ' + secret);
    if (!authorized) return new Response(null, { status: 401 });
    if (!row.enabled) return new Response(null, { status: 404 });
    let payload: unknown;
    try {
      payload = JSON.parse(bytes.toString('utf8'));
    } catch {
      return new Response('Expected JSON', { status: 400 });
    }
    const kind = request.headers.get('x-github-event') || 'event';
    const deliveryId =
      request.headers.get('idempotency-key') ||
      request.headers.get('x-github-delivery') ||
      randomUUID();
    const result = await this.deliver(row, kind, payload, deliveryId);
    if (result === 'inactive') return new Response(null, { status: 409 });
    return Response.json({ accepted: true, duplicate: result === 'duplicate' });
  }

  private deliver(
    row: Pick<Row, 'id' | 'revision' | 'display_name'>,
    kind: string,
    payload: unknown,
    deliveryId: string,
  ) {
    return this.targets.deliver(
      {
        id: row.id,
        revision: row.revision,
        provider: 'webhook',
        displayName: row.display_name || 'Webhook',
        webhook: { connectionId: row.id, kind, payload },
      },
      { id: deliveryId, senderId: 'webhook', text: JSON.stringify(payload) },
    );
  }
}
