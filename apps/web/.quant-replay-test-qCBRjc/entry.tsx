
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {Toaster} from 'sonner';import '/src/index.css';
import {MarketChartPanel} from '/@fs//Volumes/Data/workspace/aime-hub//plugins/vibe-quant/web/components/market-chart-panel.tsx';
import {useMarketBars} from '/@fs//Volumes/Data/workspace/aime-hub//plugins/vibe-quant/web/use-market-bars.ts';
function App(){const[symbol,setSymbol]=useState('TEST');const[period,setPeriod]=useState(60);const identity=symbol+':'+period;
const view=useMarketBars({pluginId:'vibe-quant',symbol,duration:period==='intraday'?60:period,intraday:period==='intraday',identity,retry:0});
return <main><Toaster/><button onClick={()=>setSymbol(symbol==='TEST'?'OTHER':'TEST')}>切换标的</button><input aria-label="外部输入"/>
<section className="flex min-w-0 flex-col border bg-card"><MarketChartPanel view={view} identity={identity} drawingSharedScope={symbol} period={period} onPeriodChange={setPeriod} priceTick={0.1}/></section></main>}
createRoot(document.getElementById('root')!).render(<App/>);