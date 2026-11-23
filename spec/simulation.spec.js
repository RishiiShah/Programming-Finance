import { simulateBars, runSimulation } from '../src/services/simulation.js';
import { STRATEGIES, backtestBars, recommend } from '../src/services/strategy.js';
import { freshDb, withQuote } from './helpers/fixtures.js';
import { q } from '../src/db.js';
import { saveHistory, syntheticHistory } from '../src/services/stock.js';

function flatBars(length = 206) {
  return Array.from({ length }, (_, i) => ({ date: new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0,10),
    open: 100, high: 101, low: 99, close: 100, volume: 1000 }));
}
const settings = { strategy: 'BUY_HOLD', initialCash: 1000, allocationPct: 0.25, riskPct: 0.01,
  stopAtr: 2, takeProfitR: 0, trailingStop: false, costBps: 0 };

describe('Trading algorithm signals', () => {
  it('implements EMA trend entries, exits, warm-up and equality', () => {
    const s = STRATEGIES.EMA_TREND;
    const up = Array.from({length:80},(_,i)=>100+i);
    const down = [...up].reverse();
    expect(s.signal(s.prepare(up),20)).toBe('HOLD');
    expect(s.signal(s.prepare(up),79)).toBe('BUY');
    expect(s.signal(s.prepare(down),79)).toBe('SELL');
    expect(s.signal(s.prepare(new Array(80).fill(100)),79)).toBe('HOLD');
  });

  it('excludes the current bar from Donchian entry and exit channels', () => {
    const bars = flatBars(23);
    bars[20] = {...bars[20],close:110,high:115};
    bars[21] = {...bars[21],close:90,low:85};
    const s = STRATEGIES.DONCHIAN_BREAKOUT;
    const x = s.prepare(bars.map(b=>b.close),bars);
    expect(s.signal(x,19)).toBe('HOLD');
    expect(s.signal(x,20)).toBe('BUY');
    expect(s.signal(x,21)).toBe('SELL');
  });

  it('filters RSI pullbacks by the long-term trend', () => {
    const s=STRATEGIES.RSI_TREND;
    expect(s.signal({close:[110],trend:[100],rsi:[35]},0)).toBe('BUY');
    expect(s.signal({close:[90],trend:[100],rsi:[35]},0)).toBe('SELL');
    expect(s.signal({close:[110],trend:[100],rsi:[65]},0)).toBe('SELL');
    expect(s.signal({close:[110],trend:[100],rsi:[50]},0)).toBe('HOLD');
  });

  it('keeps historical signals unchanged when future bars are appended', () => {
    const base=syntheticHistory('CAUSAL',{years:1}).bars;
    const extended=[...base,{date:'2099-01-01',open:1,high:99999,low:0.01,close:50000,volume:1}];
    for(const key of ['EMA_TREND','DONCHIAN_BREAKOUT','RSI_TREND']) {
      const s=STRATEGIES[key];
      const a=s.prepare(base.map(b=>b.close),base);
      const b=s.prepare(extended.map(b=>b.close),extended);
      for(let i=0;i<base.length;i++)expect(s.signal(a,i)).toBe(s.signal(b,i));
    }
  });

  it('rejects invalid horizons, strategies, frequencies and risk tolerances', async () => {
    const bars=flatBars(452);
    expect(()=>backtestBars(bars,'BUY_HOLD',0)).toThrowError(/horizonYears/);
    expect(()=>backtestBars(bars,'constructor',1)).toThrowError(/Unknown strategy/);
    expect(()=>backtestBars(bars,'BUY_HOLD',1,'constructor')).toThrowError(/Unknown frequency/);
    await expectAsync(recommend('AAPL',1,'UNKNOWN')).toBeRejectedWithError(/riskTolerance/);
  });

  it('invalidates recommendation cache when prices change without changing dates', async () => {
    freshDb();
    const data=syntheticHistory('REVISION',{years:2});
    saveHistory('REVISION',data,'synthetic');
    const before=await recommend('REVISION',1);
    const bars=data.bars.map((b,i)=>({...b,open:b.open*(1+i/1000),high:b.high*(1+i/1000),low:b.low*(1+i/1000),close:b.close*(1+i/1000)}));
    saveHistory('REVISION',{...data,bars,lastPrice:bars.at(-1).close},'synthetic');
    const after=await recommend('REVISION',1);
    expect(after).not.toBe(before);
    expect(after.best.summary.medianReturn).not.toBe(before.best.summary.medianReturn);
  });
});

describe('Historical replay execution', () => {
  afterEach(()=>delete STRATEGIES.REPLAY_TEST);

  it('executes next-open entries with whole shares bounded by allocation and stop risk', () => {
    const r=simulateBars(flatBars(),settings);
    expect(r.trades).toHaveSize(1);
    expect(r.trades[0].signalDate).toBe(flatBars()[200].date);
    expect(r.trades[0].date).toBe(flatBars()[201].date);
    expect(r.trades[0].quantity).toBe(2);
    expect(r.trades[0].cashAfter).toBe(800);
    expect(r.openPosition.stop).toBe(96);
    expect(r.summary.finalEquity).toBe(1000);
    expect(r.equity[0].shares).toBe(0);
  });

  it('accounts for entry and exit costs in cent-based cash and realized P&L', () => {
    STRATEGIES.REPLAY_TEST={name:'Known round trip',rules:'Fixture',prepare:()=>({}),signal:(_,i)=>i===200?'BUY':i===201?'SELL':'HOLD'};
    const r=simulateBars(flatBars(),{...settings,strategy:'REPLAY_TEST',allocationPct:0.5,riskPct:0.1,costBps:100});
    expect(r.trades.map(t=>t.quantity)).toEqual([4,4]);
    expect(r.trades.map(t=>t.fee)).toEqual([4,4]);
    expect(r.summary.finalEquity).toBe(992);
    expect(r.closedTrades[0].pnl).toBe(-8);
    expect(r.summary.totalFees).toBe(8);
    expect(r.summary.winRate).toBe(0);
  });

  it('fills an opening stop gap at the open, allowing losses beyond planned risk', () => {
    const bars=flatBars(203);bars[202]={...bars[202],open:90,high:92,low:88,close:90};
    const r=simulateBars(bars,settings);
    expect(r.trades[1].reason).toBe('STOP_GAP');
    expect(r.trades[1].price).toBe(90);
    expect(r.closedTrades[0].pnl).toBe(-20);
    expect(r.summary.finalEquity).toBe(980);
  });

  it('uses the stop first when both intraday stop and target were touched', () => {
    const bars=flatBars(203);bars[202]={...bars[202],high:120,low:90};
    const r=simulateBars(bars,{...settings,takeProfitR:3});
    expect(r.trades[1].reason).toBe('STOP');
    expect(r.trades[1].price).toBe(96);
    expect(r.summary.finalEquity).toBe(992);
  });

  it('fills targets intraday and opening target gaps at the available open', () => {
    const bars=flatBars(203);bars[202]={...bars[202],high:113,close:112};
    const target=simulateBars(bars,{...settings,takeProfitR:3});
    expect(target.trades[1].reason).toBe('TARGET');
    expect(target.trades[1].price).toBe(112);
    bars[202]={...bars[202],open:115,low:114,high:116,close:115};
    const gap=simulateBars(bars,{...settings,takeProfitR:3});
    expect(gap.trades[1].reason).toBe('TARGET_GAP');
    expect(gap.trades[1].price).toBe(115);
  });

  it('activates a newly raised trailing stop on the next bar only', () => {
    const bars=flatBars(203);bars[201]={...bars[201],high:121,close:120};
    const r=simulateBars(bars,{...settings,trailingStop:true});
    expect(r.trades[0].date).toBe(bars[201].date);
    expect(r.trades[1].date).toBe(bars[202].date);
    expect(r.trades[1].reason).toBe('STOP_GAP');
    expect(r.trades[1].price).toBe(100);
  });

  it('checks protective exits between monthly signal checks', () => {
    const bars=flatBars(203);bars[202]={...bars[202],low:95};
    const r=simulateBars(bars,{...settings,frequency:'MONTHLY'});
    expect(r.trades[1].reason).toBe('STOP');
  });

  it('skips unaffordable shares and zero-ATR entries without inventing fills', () => {
    const small=simulateBars(flatBars(),{...settings,initialCash:1});
    expect(small.trades).toHaveSize(0);
    expect(small.summary.finalEquity).toBe(1);
    expect(small.summary.skippedEntries).toBeGreaterThan(0);
    const flat=flatBars().map(b=>({...b,high:100,low:100}));
    expect(simulateBars(flat,settings).trades).toHaveSize(0);
  });

  it('sizes from prior ATR and respects the fee-inclusive planned risk budget', () => {
    const bars=flatBars(203);bars[201]={...bars[201],high:1000};
    const r=simulateBars(bars,{...settings,costBps:100});
    const entry=r.trades[0];
    expect(r.openPosition.stop).toBe(96);
    const exitNotional=Math.round(entry.quantity*r.openPosition.stop*100);
    const exitFee=Math.ceil(exitNotional*0.01);
    const plannedLoss=entry.quantity*entry.price+entry.fee-(exitNotional-exitFee)/100;
    expect(plannedLoss).toBeLessThanOrEqual(settings.initialCash*settings.riskPct);
    expect(entry.quantity*entry.price+entry.fee).toBeLessThanOrEqual(settings.initialCash*settings.allocationPct);
  });

  it('uses 252 bars ending at the requested end date when start is omitted', () => {
    const bars=flatBars(800);
    const r=simulateBars(bars,{...settings,to:bars[600].date});
    expect(r.to).toBe(bars[600].date);
    expect(r.from).toBe(bars[349].date);
    expect(r.bars).toBe(252);
  });

  it('is deterministic and future data cannot change earlier decisions', () => {
    const bars=flatBars();
    expect(simulateBars(bars,settings)).toEqual(simulateBars(bars,settings));
    const from=bars[200].date;
    const extended=flatBars(210);extended[209]={...extended[209],high:9999,close:9000};
    const a=simulateBars(bars,{...settings,from});
    const b=simulateBars(extended,{...settings,from});
    expect(b.equity.slice(0,a.equity.length)).toEqual(a.equity);
    expect(b.trades.filter(t=>t.date<=bars.at(-1).date)).toEqual(a.trades);
  });

  it('rejects malformed options, ranges and OHLC data', () => {
    const bars=flatBars();
    for(const options of [{strategy:'constructor'},{frequency:'bad'},{initialCash:0},{riskPct:0},{allocationPct:2},{stopAtr:0},{takeProfitR:-1},{trailingStop:'false'},{from:'2020-02-30'},{from:'2099-01-01'},{from:'2020-12-01',to:'2020-01-01'}]) {
      expect(()=>simulateBars(bars,{...settings,...options})).toThrowError();
    }
    expect(()=>simulateBars(bars.slice(0,201),settings)).toThrowError(/NO_DATA/);
    expect(()=>simulateBars([...bars].reverse(),settings)).toThrowError(/unordered/);
    const broken=flatBars();broken[200]={...broken[200],close:NaN};
    expect(()=>simulateBars(broken,settings)).toThrowError(/OHLC/);
    const tiny=flatBars().map(b=>({...b,open:1e-20,high:2e-20,low:0.5e-20,close:1e-20}));
    expect(()=>simulateBars(tiny,settings)).toThrowError(/whole-share/);
  });

  it('reconciles every cash/equity point and leaves persisted portfolios untouched', async () => {
    freshDb();withQuote('AAPL',100);
    const snapshot=()=>JSON.stringify(['portfolio','holding','orders','price_bar'].map(table=>q.all(`SELECT * FROM ${table}`)));
    const before=snapshot();
    const r=await runSimulation('AAPL',{...settings,costBps:10});
    expect(snapshot()).toBe(before);
    expect(r.source).toBe('synthetic');
    expect(r.equity.every(p=>p.cash>=0 && Number.isInteger(p.shares) && p.shares>=0 && p.equity>=p.cash)).toBeTrue();
    expect(r.trades.every(t=>Number.isSafeInteger(t.quantity) && t.quantity>0 && t.cashAfter>=0)).toBeTrue();
    expect(r.summary.totalFees).toBeCloseTo(r.trades.reduce((s,t)=>s+t.fee,0),8);
  });
});
