import { useEffect, useState } from 'react';
import { Badge, ScrollArea } from '@app/plugin-ui';
import { pluginRequest } from '@app/plugin-sdk/web';
import { demoMinimumError, type DemoWallet } from '../../paper-trading';

interface Snapshot {
  wallet: DemoWallet | null;
  orders: {
    id: string;
    symbol: string;
    state: string;
    reason: string | null;
  }[];
}
export function DemoWalletPanel({
  pluginId,
  path,
  revision,
}: {
  pluginId: string;
  path: string;
  revision: number;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const data = await pluginRequest<Snapshot>(pluginId, path + '/demo', {
          signal: abort.signal,
        });
        if (!abort.signal.aborted) {
          setSnapshot(data);
          setFailed(!data.wallet?.spot && !data.wallet?.futures);
        }
      } catch {
        if (!abort.signal.aborted) setFailed(true);
      }
      if (!abort.signal.aborted)
        timer = setTimeout(poll, document.hidden ? 30000 : 10000);
    }
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [pluginId, path, revision]);
  const wallet = snapshot?.wallet,
    future = wallet?.futures;
  return (
    <section
      aria-label="Binance Demo 账户"
      className="mb-3 space-y-2 rounded-lg border p-3 text-xs"
    >
      <h3 className="font-semibold">Binance Demo 账户</h3>
      {failed ? (
        <p role="status">交易所账户暂不可用，正在重试</p>
      ) : !wallet ? (
        <p role="status">正在读取交易所账户…</p>
      ) : (
        <>
          {wallet.spot ? (
            <>
              <p>
                现货可用 USDT ·{' '}
                {wallet.spot.find((a) => a.asset === 'USDT')?.free ?? '0'}
              </p>
              <ScrollArea viewportProps={{ className: 'max-h-28' }}>
                {wallet.spot
                  .filter((a) => a.asset !== 'USDT')
                  .map((a) => (
                    <p key={a.asset}>
                      {a.asset} · 可用 {a.free} · 锁定 {a.locked}
                    </p>
                  ))}
              </ScrollArea>
            </>
          ) : (
            <p>现货钱包暂不可用，请检查 Demo 现货权限或连接。</p>
          )}
          {future ? (
            <>
              <p>
                永续可用 {future.available} USDT · 钱包 {future.wallet} USDT ·
                未实现盈亏 {future.unrealized} USDT
              </p>
              <ScrollArea viewportProps={{ className: 'max-h-28' }}>
                {future.positions.map((p) => (
                  <p key={p.symbol + p.positionSide}>
                    {p.symbol} · {p.positionSide} · {p.positionAmt} · 标记价{' '}
                    {p.markPrice}
                  </p>
                ))}
              </ScrollArea>
            </>
          ) : (
            <p>永续钱包暂不可用，请检查 Demo 合约权限或连接。</p>
          )}
        </>
      )}
      {snapshot?.orders?.map((o) => (
        <div key={o.id} className="flex flex-wrap items-center gap-2">
          <Badge variant={o.state === 'rejected' ? 'destructive' : 'outline'}>
            {o.state === 'rejected' ? '已拒绝' : '等待确认'}
          </Badge>
          <span>
            {o.symbol} ·{' '}
            {demoMinimumError(o.reason, o.symbol) ?? o.reason ?? '正在提交委托'}
          </span>
        </div>
      ))}
    </section>
  );
}
