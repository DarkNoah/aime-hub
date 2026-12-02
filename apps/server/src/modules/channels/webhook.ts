import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ORPCError } from '@orpc/server';
import type { DataSource } from 'typeorm';
import type {
  ChannelScope,
  WebhookConnection,
  WebhookSettings,
} from '@aime/shared/channels';
import type { SecretBox } from '../../lib/secret-box.js';
import {
  ChannelTargets,
  readChannelTarget,
  type StoredTarget,
} from './targets.js';

type Row = StoredTarget & {
  id: string;
  revision: string;
  actor_id: string;
  credential: string;
  enabled: boolean;
  additional_prompt: string;
};
const scopedWebhook = "scope_key=$1 AND provider='webhook'";

function view(row: Row): WebhookConnection {
  return {
    id: row.id,
    enabled: row.enabled,
    target: readChannelTarget(row),
    additionalPrompt: row.additional_prompt,
    webhookPath: `/api/channels/webhook/${row.id}`,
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
      `SELECT * FROM channel_connections WHERE ${scopedWebhook}`,
      [key],
    );
    return row ? view(row) : null;
  }

  async save(actor: string, scope: ChannelScope, data: WebhookSettings) {
    const key = await this.targets.managedScopeKey(actor, scope);
    return this.db.transaction(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'channel:webhook:' + key,
      ]);
      const [old]: Row[] = await db.query(
        `SELECT * FROM channel_connections WHERE ${scopedWebhook} FOR UPDATE`,
        [key],
      );
      const id = old?.id ?? randomUUID();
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
        `INSERT INTO channel_connections (id,scope_key,provider,actor_id,external_bot_id,credential,sender_ids,enabled,target,thread_id,revision,additional_prompt)
         VALUES ($1,$2,'webhook',$3,$4,$5,ARRAY['webhook'],$6,$7,$8,$9,$10)
         ON CONFLICT(scope_key,provider) DO UPDATE SET actor_id=EXCLUDED.actor_id,credential=EXCLUDED.credential,
         enabled=EXCLUDED.enabled,target=EXCLUDED.target,thread_id=EXCLUDED.thread_id,revision=EXCLUDED.revision,additional_prompt=EXCLUDED.additional_prompt RETURNING *`,
        [
          id,
          key,
          actor,
          id,
          credential,
          data.enabled,
          data.target.type,
          threadId,
          randomUUID(),
          data.additionalPrompt ?? old?.additional_prompt ?? '',
        ],
      );
      return view(row);
    });
  }

  async remove(actor: string, scope: ChannelScope) {
    const key = await this.targets.managedScopeKey(actor, scope);
    await this.db.query(
      `DELETE FROM channel_connections WHERE ${scopedWebhook}`,
      [key],
    );
  }

  async receive(id: string, request: Request) {
    const [row]: Row[] = await this.db.query(
      "SELECT * FROM channel_connections WHERE id=$1 AND provider='webhook'",
      [id],
    );
    if (!row) return new Response(null, { status: 404 });
    const secret = this.secrets.open(row.credential, id);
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
    const result = await this.targets.deliver(
      {
        id,
        revision: row.revision,
        provider: 'webhook',
        displayName: 'Webhook',
        webhook: { connectionId: id, kind, payload },
      },
      { id: deliveryId, senderId: 'webhook', text: JSON.stringify(payload) },
    );
    if (result === 'inactive') return new Response(null, { status: 409 });
    return Response.json({ accepted: true, duplicate: result === 'duplicate' });
  }
}
