import type { PluginContext } from '@app/plugin-sdk/server';
import type { PaperFill } from '../../paper-trading.js';
import { paperQuantityUnit } from '../../paper-trading.js';
import { paperOrderMessages } from '../../paper-order-messages.js';
import { demoOrders, webhookEvents } from './migration.js';
import { fills, groups } from './orders.js';

/** An event becomes deliverable when the local ledger or the Demo broker settles it. */
export async function publishWebhookResults({
  database,
  notifications,
  id,
}: Pick<PluginContext, 'database' | 'notifications' | 'id'>) {
  if (!notifications) return;
  const ready = await database.query<
    {
      group_id: string;
      order_id: string;
      owner: string;
      name: string;
      action: string;
      symbol: string;
      fill: PaperFill | null;
      reason: string | null;
    }[]
  >(`SELECT e.group_id,e.order_id,g.user_id AS owner,g.name,e.request->>'action' AS action,
    e.symbol,f.details || jsonb_build_object('quantity',f.quantity) AS fill,d.reason
    FROM ${webhookEvents} e JOIN ${groups} g ON g.id=e.group_id
    LEFT JOIN ${fills} f ON f.group_id=e.group_id AND f.id=e.order_id
    LEFT JOIN ${demoOrders} d ON d.group_id=e.group_id AND d.id=e.order_id
    WHERE e.notify AND (f.id IS NOT NULL OR d.state='rejected')
    ORDER BY f.sequence NULLS LAST,e.order_id LIMIT 64`);
  for (const row of ready) {
    const { fill } = row;
    await notifications.publish({
      userId: row.owner,
      eventId: 'paper-webhook:' + row.group_id + ':' + row.order_id,
      title:
        row.name +
        ' · Webhook ' +
        (row.action === 'open' ? '开仓' : '平仓') +
        (fill ? '成交' : '失败'),
      body: fill
        ? `${row.symbol} · ${fill.side === 'long' ? '多头' : '空头'} · ${fill.quantity} ${paperQuantityUnit(fill.kind, row.symbol)} · 成交价 ${fill.price}`
        : row.symbol +
          ' · ' +
          (paperOrderMessages[row.reason ?? ''] ?? row.reason ?? '委托被拒绝'),
      url: '/plugins/' + id + '/?symbol=' + encodeURIComponent(row.symbol),
      toast: true,
      desktop: true,
    });
    // Host notification IDs are stable across workers and retries after publication.
    await database.query(
      `UPDATE ${webhookEvents} SET notify=false WHERE group_id=$1 AND order_id=$2`,
      [row.group_id, row.order_id],
    );
  }
}

export function webhookResultWorker(context: PluginContext) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  return {
    start() {
      if (timer || !context.notifications) return;
      timer = setInterval(() => {
        running ??= publishWebhookResults(context)
          .catch(() =>
            console.warn(
              '[paper-trading] Webhook notification delivery will retry',
            ),
          )
          .finally(() => {
            running = undefined;
          });
      }, 3000);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
