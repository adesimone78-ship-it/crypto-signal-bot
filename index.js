const express = require('express');
const fetch = require('node-fetch');

const app = express();
const BOT_STARTED_AT = new Date().toISOString();
app.use(express.json());
// TradingView invia il messaggio come text/plain quando NON è un JSON valido
// (es. un {{plot_N}} che vale NaN o è vuoto). Senza questo parser quei
// segnali arrivavano come body vuoto e venivano scartati come SCONOSCIUTO.
app.use(express.text({ type: ['text/plain', 'text/*'] }));

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const TWELVE_KEY = process.env.TWELVE_KEY || 'demo';
const FINNHUB_KEY = process.env.FINNHUB_KEY || '';
const MARGIN_DEFAULT = 274.10;
const ORDER_DEFAULT = 548.20;

// === FILTRO TREND EMA 150/250 ===
// true  = i segnali contro-trend vengono bloccati ma tracciati in ombra
// false = tutti i segnali passano (il filtro non blocca nulla)
const TREND_FILTER_ENABLED = true;

const marginMap = {
  BTC:                           { margin: 274.10,   order: 548.20    },
  'CMCMARKETS:BTCUSD':           { margin: 1056.87,  order: 2113.74   }, // fallback, superato da orderFactorMap
  ETH:                           { margin: 381.94,   order: 763.88    },
  'CMCMARKETS:ETHUSD':           { margin: 1127.37,  order: 2254.74   }, // fallback, superato da orderFactorMap
  SOL:                           { margin: 274.10,   order: 548.20    },
  XAU:                           { margin: 970.97,   order: 19419.43  },
  'CMCMARKETS:GOLD':             { margin: 970.97,   order: 19419.43  },
  'CMCMARKETS:GOLDQ2026':        { margin: 970.97,   order: 19419.43  },
  XAGUSD:                        { margin: 1594.81,  order: 15948.15  },
  'CMCMARKETS:SILVER':           { margin: 1594.81,  order: 15948.15  },
  'CMCMARKETS:SILVERU2026':      { margin: 1594.81,  order: 15948.15  },
  'CMCMARKETS:SILVERN2026':      { margin: 1594.81,  order: 15948.15  },
  SILVERN2026:                   { margin: 1594.81,  order: 15948.15  },
  USOIL:                         { margin: 400.28,   order: 4002.80   },
  'EASYMARKETS:OILUSD':          { margin: 399.86,   order: 3998.59   },
  'FOREXCOM:NAS100':             { margin: 1294.68,  order: 25893.55  },
  US100:                         { margin: 1294.68,  order: 25893.55  },
  NAS100:                        { margin: 1294.68,  order: 25893.55  },
  'PEPPERSTONE:US500':           { margin: 330.50,   order: 6610.03   },
  US500:                         { margin: 330.50,   order: 6610.03   },
  'NASDAQ:TSLA':                 { margin: 612.36,   order: 3061.80   },
  TSLA:                          { margin: 612.36,   order: 3061.80   },
  'NASDAQ:NVDA':                 { margin: 607.92,   order: 3039.60   },
  // In prova (solo ombra) dal 20/11/2026 — size indicative, da calibrare su un ticket reale
  'CMCMARKETS:XRPUSD':           { margin: 1100.00,  order: 2200.00   },
  'CMCMARKETS:PLATINUM':         { margin: 500.00,   order: 10000.00  },
  // GER40 in prova dal 30/11/2026: 1 €/punto, margine 5% (indicativi)
  'FOREXCOM:GER40':              { margin: 1275.00,  order: 25500.00  },
  NVDA:                          { margin: 607.92,   order: 3039.60   },
};

// Su CMC Markets margine e controvalore ordine sono SEMPRE quantità × prezzo
// × %margine — MAI un importo fisso in euro. Un valore fisso in marginMap
// (com'era finora per tutti gli asset) diventa via via più sbagliato quanto
// più il prezzo di oggi si allontana dal prezzo a cui quel numero è stato
// calibrato — sui future/CFD di metalli/indici il prezzo si muove meno in
// proporzione, ma su crypto come BTC/ETH lo scarto può diventare enorme in
// poche settimane. Per gli asset qui sotto, invece del numero fisso, si
// salva k = controvalore_ordine_di_riferimento / prezzo_di_riferimento (dal
// ticket reale CMC Markets), e il controvalore vero si ricalcola per ogni
// segnale come k × prezzo di entry di QUEL segnale — scala sempre da solo,
// niente più da aggiornare manualmente ad ogni variazione di prezzo.
const orderFactorMap = {
  // BTCUSD: quantità 3, margine 50%, prezzo $80.780,00 il 18/09/2026 ->
  // margine €1.056,87 / ordine €2.113,74 (ticket reale CMC Markets)
  'CMCMARKETS:BTCUSD': { k: 2113.74 / 80780, marginPct: 0.5 },
  // ETHUSD: quantità 20, margine 50%, prezzo $2.584,50 il 18/09/2026 ->
  // margine €1.127,37 / ordine €2.254,74 (ticket reale CMC Markets)
  'CMCMARKETS:ETHUSD': { k: 2254.74 / 2584.50, marginPct: 0.5 },
};

function getMarginOrder(asset, entry) {
  const f = orderFactorMap[asset];
  if (f && entry) {
    const order = +(f.k * entry).toFixed(2);
    const margin = +(order * f.marginPct).toFixed(2);
    return { margin, order };
  }
  if (marginMap[asset]) return marginMap[asset];
  if (isStockAsset(asset)) {
    return { margin: +(STV_ORDER_DEFAULT * STV_MARGIN_PCT).toFixed(2), order: STV_ORDER_DEFAULT };
  }
  return { margin: MARGIN_DEFAULT, order: ORDER_DEFAULT };
}

// Azioni su borse note (per prezzi Yahoo e size di default)
// BATS = dati Cboe (TradingView li usa per le azioni USA senza abbonamento
// ai feed NYSE/NASDAQ); MIL_LS = Borsa di Milano nei simboli degli alert.
const STOCK_EXCHANGES = { NASDAQ: '', NYSE: '', AMEX: '', BATS: '', MIL: '.MI', MIL_LS: '.MI', EURONEXT: '.AS', XETR: '.DE' };
// Chiave per confrontare lo stesso titolo con prefissi diversi
// (es. NYSE:GME e BATS:GME, MIL:ENI e MIL_LS:ENI)
function stockKey(asset) {
  return asset.replace(/^(NASDAQ|NYSE|AMEX|BATS):/, 'US:').replace(/^MIL(_LS)?:/, 'MIL:');
}
function isStockAsset(asset) {
  const i = asset.indexOf(':');
  return i > 0 && Object.prototype.hasOwnProperty.call(STOCK_EXCHANGES, asset.slice(0, i));
}

const atrMap = {
  BTC: 0.018, 'CMCMARKETS:BTCUSD': 0.018,
  ETH: 0.018, 'CMCMARKETS:ETHUSD': 0.018,
  SOL: 0.022,
  XAU: 0.004, 'CMCMARKETS:GOLD': 0.004, 'CMCMARKETS:GOLDQ2026': 0.004,
  XAGUSD: 0.006, 'CMCMARKETS:SILVER': 0.006, 'CMCMARKETS:SILVERU2026': 0.006,
  SILVERN2026: 0.006, 'CMCMARKETS:SILVERN2026': 0.006,
  NAS100: 0.0035, US100: 0.0035, 'FOREXCOM:NAS100': 0.0035,
  'PEPPERSTONE:US500': 0.0035, US500: 0.0035,
  USOIL: 0.008, 'EASYMARKETS:OILUSD': 0.008,
  'NASDAQ:TSLA': 0.015, TSLA: 0.015,
  'CMCMARKETS:XRPUSD': 0.022, 'CMCMARKETS:PLATINUM': 0.006,
  'FOREXCOM:GER40': 0.005,
  DEFAULT: 0.018
};

// SL minimo garantito per asset
const minSlMap = {
  BTC: 0.020, 'CMCMARKETS:BTCUSD': 0.020,
  ETH: 0.020, 'CMCMARKETS:ETHUSD': 0.020,
  SOL: 0.025,
  XAU: 0.006, 'CMCMARKETS:GOLD': 0.006, 'CMCMARKETS:GOLDQ2026': 0.006,
  XAGUSD: 0.012, 'CMCMARKETS:SILVER': 0.012, 'CMCMARKETS:SILVERU2026': 0.012,
  SILVERN2026: 0.012, 'CMCMARKETS:SILVERN2026': 0.012,
  // 05/12/2026 da backtest regole bot sui segnali reali: OIL 1,5%→1,0%, NAS100 0,8%→1,2%
  USOIL: 0.010, 'EASYMARKETS:OILUSD': 0.010,
  NAS100: 0.012, US100: 0.012, 'FOREXCOM:NAS100': 0.012,
  'PEPPERSTONE:US500': 0.008, US500: 0.008,
  'NASDAQ:TSLA': 0.020, TSLA: 0.020,
  'NASDAQ:NVDA': 0.020, NVDA: 0.020,
  'CMCMARKETS:XRPUSD': 0.025, 'CMCMARKETS:PLATINUM': 0.010,
  'FOREXCOM:GER40': 0.005,
  DEFAULT: 0.010
};

const roundMap = {
  BTC: 10, 'CMCMARKETS:BTCUSD': 10,
  ETH: 1, 'CMCMARKETS:ETHUSD': 1,
  XAU: 1, 'CMCMARKETS:GOLD': 1, 'CMCMARKETS:GOLDQ2026': 1,
  XAGUSD: 0.1, 'CMCMARKETS:SILVER': 0.1, 'CMCMARKETS:SILVERU2026': 0.1,
  SILVERN2026: 0.1, 'CMCMARKETS:SILVERN2026': 0.1,
  USOIL: 0.1, 'EASYMARKETS:OILUSD': 0.1,
  NAS100: 10, US100: 10, 'FOREXCOM:NAS100': 10,
  'PEPPERSTONE:US500': 1, US500: 1,
  'NASDAQ:TSLA': 0.5, TSLA: 0.5,
  'NASDAQ:NVDA': 0.5, NVDA: 0.5,
  'CMCMARKETS:XRPUSD': 0.0001, 'CMCMARKETS:PLATINUM': 0.1,
  'FOREXCOM:GER40': 1,
  DEFAULT: 0.01
};

function roundPrice(price, asset) {
  const tick = roundMap[asset] || roundMap.DEFAULT;
  return Math.round(price / tick) * tick;
}

let positions = [];        // posizioni reali (notificate su Telegram)
let shadowPositions = [];  // segnali filtrati, tracciati in silenzio
let closedPositions = [];
let lastUpdateId = 0;
let processedIds = new Set();
let lastReportDay = -1;
let lastReportWeek = -1;
let lastReportMonth = -1;
let priceCache = {};       // cache prezzi per ridurre le chiamate API

// Asset il cui SL/TP viene controllato su un FUTURE Yahoo (GC=F, SI=F, NQ=F,
// ES=F, CL=F) mentre entry/segnale arrivano dal Cash/CFD di CMC Markets o
// simili. Future e cash non sono lo stesso strumento: possono scostarsi di
// qualche punto per la base future-cash, soprattutto vicino alle aperture di
// sessione. Per questi asset uno STOP LOSS va confermato su 2 controlli
// consecutivi (6 minuti) prima di essere eseguito, per non chiudere in perdita
// su un disallineamento momentaneo tra le due fonti invece che su un vero
// movimento di prezzo. Il TP non è soggetto alla stessa cautela: un falso
// positivo lì è comunque un guadagno, non un danno da evitare.
const FUTURES_SL_CONFIRM_ASSETS = new Set([
  'XAU', 'CMCMARKETS:GOLD', 'CMCMARKETS:GOLDQ2026',
  'XAGUSD', 'CMCMARKETS:SILVER', 'CMCMARKETS:SILVERU2026',
  'SILVERN2026', 'CMCMARKETS:SILVERN2026',
  'NAS100', 'US100', 'FOREXCOM:NAS100',
  'PEPPERSTONE:US500', 'US500',
  'USOIL', 'EASYMARKETS:OILUSD',
  'CMCMARKETS:PLATINUM'
]);

// Strategia RSI2 (Larry Connors), giornaliera su indici, dal 20/11/2026:
// entra long con chiusura > SMA200 e RSI(2) < 10, esce quando la chiusura
// supera la SMA5 (segnale "EXIT" da TradingView). Nessun TP, niente timeout
// 7 giorni, solo uno stop di emergenza largo. In prova (solo ombra) finché
// i dati reali non confermano il backtest.
const RSI2_EMERGENCY_SL = 0.08;
const RSI2_SHADOW_ONLY = true;

// Strategia STV (Supertrend V, solo long, 4h) su un paniere di azioni, dal
// 24/11/2026: entra su "Buy" e esce sul "Sell" successivo (segnale "EXIT" da
// TradingView). Nessun TP, niente timeout 7 giorni, stop di emergenza −10%.
// In prova (solo ombra) finché i dati reali non confermano il backtest.
const STV_EMERGENCY_SL = 0.10;
const STV_SHADOW_ONLY = true;
const STV_ORDER_DEFAULT = 5000;    // € di controvalore per le azioni
const STV_MARGIN_PCT = 0.20;       // margine 20% (leva 5) sulle azioni CFD

// Dal 03/12/2026 (backtest portafoglio 58 titoli, 4h, dal 2014):
// - filtro di trend: entra solo se EMA50 > EMA200 sul 4h (PF 1,47 → 1,61
//   con tetto 10; "prezzo > EMA200" invece peggiorava). La EMA la calcola il
//   bot da Yahoo (barre 1h raggruppate a 4h): gli alert mandano trend fisso 1.
// - tetto: massimo 10 posizioni STV aperte insieme. I segnali arrivano tutti
//   alla chiusura della candela 4h: il bot li raccoglie per 90 secondi e
//   apre prima quelli con più stelle. Gli esclusi restano tracciati in ombra.
const STV_TREND_FILTER = true;
const STV_MAX_OPEN = 10;
const STV_BATCH_MS = 90 * 1000;

// Tipi di ombra salvati in shadow_type (il resto è "ema" della strategia TEMA)
// trend = STV contro trend EMA50/200, cap = STV oltre il tetto di posizioni
const LABELED_SHADOW_TYPES = new Set(['duplicate', 'test', 'trend', 'cap', 'news']);
// Ombre che NON sono filtri/doppioni della strategia principale TEMA
const NON_MAIN_SHADOW = new Set(['test', 'trend', 'cap', 'news']);

// === Filtro notizie USA (dal 04/12/2026, IN PROVA: solo ombra) ===
// Il 04/12 gli short su oro, argento, platino, NAS100 e GER40 sono stati
// fermati tutti dal rialzo delle 14:30 (dato occupazione USA). Per misurare se
// conviene, i segnali TEMA che arrivano da NEWS_BEFORE_H ore prima a
// NEWS_AFTER_H ore dopo una notizia USA ad alto impatto vengono tracciati in
// ombra ('news') invece di diventare trade. Calendario: ForexFactory (JSON
// pubblico, settimana corrente e successiva), aggiornato ogni 3 ore.
const NEWS_FILTER_ENABLED = true;
const NEWS_BEFORE_H = 4;
const NEWS_AFTER_H = 1;
let newsEvents = [];
let newsFetchedAt = 0;
let newsLastErr = null;
// Notizie USA che muovono davvero metalli, indici e crypto (calendario TradingView)
const NEWS_KEY_TITLES = /Non Farm Payrolls|Unemployment Rate|Inflation Rate|^Interest Rate|Fed Interest Rate|PPI|Retail Sales|GDP Growth|PCE Price|ISM Manufacturing PMI|Fed Chair/i;
async function fetchTradingViewCalendar() {
  const from = new Date(Date.now() - 86400000).toISOString();
  const to = new Date(Date.now() + 10 * 86400000).toISOString();
  const res = await fetch('https://economic-calendar.tradingview.com/events?from=' + from + '&to=' + to + '&countries=US&minImportance=1', {
    headers: {
      'Origin': 'https://www.tradingview.com',
      'Referer': 'https://www.tradingview.com/',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Accept': 'application/json'
    }
  });
  const text = await res.text();
  if (!res.ok) throw new Error('TradingView HTTP ' + res.status + ' ' + text.slice(0, 60));
  const j = JSON.parse(text);
  return (j.result || []).filter(e => e && e.date && NEWS_KEY_TITLES.test(e.title || ''))
    .map(e => ({ t: Date.parse(e.date), title: e.title })).filter(e => isFinite(e.t));
}
async function refreshNewsCalendar() {
  // 1) TradingView (stessa fonte del sito), 2) ForexFactory come ripiego
  try {
    const ev = await fetchTradingViewCalendar();
    newsEvents = ev;
    newsFetchedAt = Date.now();
    newsLastErr = null;
    console.log('Calendario notizie USA (TradingView):', ev.length, 'eventi');
    return;
  } catch (e) {
    newsLastErr = e.message;
  }
  const all = [];
  const errs = [newsLastErr];
  // nextweek esiste solo da metà settimana in poi: un 404 lì è normale
  for (const f of ['ff_calendar_thisweek.json', 'ff_calendar_nextweek.json']) {
    try {
      const res = await fetch('https://nfs.faireconomy.media/' + f, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
          'Accept': 'application/json'
        }
      });
      const text = await res.text();
      if (!res.ok) { if (!(f.includes('next') && res.status === 404)) errs.push(f + ' HTTP ' + res.status + ' ' + text.slice(0, 60)); continue; }
      const data = JSON.parse(text);
      if (Array.isArray(data)) all.push(...data);
    } catch (e) {
      errs.push(f + ': ' + e.message);
    }
  }
  newsLastErr = errs.length ? errs.join(' | ') : null;
  const ev = all.filter(x => x && x.country === 'USD' && x.impact === 'High' && x.date)
    .map(x => ({ t: Date.parse(x.date), title: x.title }))
    .filter(x => isFinite(x.t));
  if (ev.length > 0 || all.length > 0) {
    newsEvents = ev;
    newsFetchedAt = Date.now();
    console.log('Calendario notizie USA aggiornato:', ev.length, 'eventi ad alto impatto');
  }
}
function newsNear(ts) {
  if (!NEWS_FILTER_ENABLED) return null;
  const hits = newsEvents.filter(e => ts >= e.t - NEWS_BEFORE_H * 3600000 && ts <= e.t + NEWS_AFTER_H * 3600000);
  if (!hits.length) return null;
  const t = hits[0].t;
  return { t, titles: [...new Set(hits.filter(h => h.t === t).map(h => h.title))] };
}

// Trend EMA50/EMA200 sul 4h dei titoli STV al 03/12/2026 sera, calcolato sui
// dati TradingView (backtest): serve al riordino delle posizioni aperte prima
// che gli alert mandassero il trend (Yahoo blocca il server del bot).
const STV_TREND_SNAPSHOT_DOWN = new Set(['AMD', 'BABA', 'BAC', 'CAT', 'COIN', 'CRM', 'FUTU', 'GOOGL', 'GS', 'HOOD',
  'INTC', 'JPM', 'LRCX', 'META', 'MNST', 'MRVL', 'MSTR', 'MU', 'NFLX', 'NVAX', 'NVDA', 'RGTI', 'SCHW', 'SMR', 'TSM',
  'BAMI', 'CMB', 'DAN', 'EQUI', 'MB', 'PST', 'RCS', 'STMMI', 'TIT', 'UCG', 'UNI']);
const STV_TREND_SNAPSHOT_UP = new Set(['FRO', 'HD', 'BTI', 'CCL', 'GME', 'TSLA', 'PANW', 'ACN', 'PLTR', 'AAPL',
  'MSFT', 'LLY', 'ABBV', 'RACE', 'AMGN', 'TEN', 'ENI', 'ENAV', 'CE', 'WBD', 'SPM', 'G']);
function stvTrendSnapshot(asset) {
  const tk = asset.split(':').pop();
  return STV_TREND_SNAPSHOT_DOWN.has(tk) ? -1 : STV_TREND_SNAPSHOT_UP.has(tk) ? 1 : null;
}

// Strategie che escono su segnale (non su TP/timeout)
const SIGNAL_EXIT_STRATEGIES = {
  RSI2: { sl: RSI2_EMERGENCY_SL, shadowOnly: RSI2_SHADOW_ONLY, exitReason: 'chiusura sopra la media a 5 giorni.' },
  STV:  { sl: STV_EMERGENCY_SL,  shadowOnly: STV_SHADOW_ONLY,  exitReason: 'segnale Sell di Supertrend V.' },
  TREND: { sl: 0.10, shadowOnly: true, exitReason: 'chiusura giornaliera più del 3% sotto la media a 200 giorni.' },
  // Dal 07/12/2026, in prova (vedi ricerca-nuove-strategie-forum-07-12):
  // 3 GIÙ su US500/NAS100 giornaliero — 3 chiusure in calo sopra la SMA200,
  // esce sopra la SMA5. Backtest dal 2000: PF 2,4 (S&P) e 2,7 (Nasdaq).
  D3: { sl: 0.08, shadowOnly: true, exitReason: 'chiusura sopra la media a 5 giorni.',
        exitRule: 'quando la chiusura supera la media a 5 giorni.' },
  // TREND CRYPTO su BTC/ETH/XRP giornaliero — long sopra la SMA50, esce sotto.
  // Ultimi 5 anni PF ~2 su tutte e tre; drawdown forti, quindi stop largo.
  CTREND: { sl: 0.15, shadowOnly: true, exitReason: 'chiusura giornaliera sotto la media a 50 giorni.',
        exitRule: 'chiusura giornaliera sotto la media a 50 giorni.' }
};
const KNOWN_STRATEGIES = new Set(['TEMA', 'RSI2', 'STV', 'TREND', 'D3', 'CTREND', 'TEMA1H']);
const STRATEGY_LABELS = { STV: 'SUPERTREND V', RSI2: 'RSI2', TREND: 'TREND EMA200', D3: '3 GIÙ', CTREND: 'TREND CRYPTO SMA50', TEMA1H: 'TEMA 1h (confronto)' };

// Dal 10/12/2026: stessa strategia TEMA su timeframe 1h (GOLD), solo in prova,
// per confrontarla con l'alert 2h reale (vedi gold-1h-vs-2h-10-12).
// Stesse regole della TEMA (SL/TP 3:1, filtro EMA, timeout) e una posizione
// alla volta come i trade reali (i segnali scartati vengono ignorati, vedi handleSignal).
const SHADOW_ONLY_STRATEGIES = new Set(['TEMA1H']);

// Messaggio di entrata generico per le strategie con uscita su segnale
// che non hanno un messaggio dedicato (D3, CTREND)
function buildSignalExitEntryMessage(strategy, asset, direction, entry, lv, isTest) {
  const fmt = (n) => fmtAsset(n, asset);
  const sxs = SIGNAL_EXIT_STRATEGIES[strategy];
  return (isTest ? '🧪 ' : '') + '🔔 <b>' + (STRATEGY_LABELS[strategy] || strategy) + ' — ENTRATA ' + direction + ' ' + asset.split(':').pop() + '</b>\n' +
    'Entry ' + fmt(entry) + ' | stop emergenza ' + fmt(lv.sl) + ' (−' + Math.round(sxs.sl * 100) + '%)\n' +
    'Uscita: su segnale, ' + (sxs.exitRule || sxs.exitReason) + '\n' +
    (isTest ? 'Strategia in prova: tracciata in ombra, nessun trade reale.' : 'Size: €' + lv.order.toFixed(2) + ' (margine €' + lv.margin.toFixed(2) + ')');
}

// Strategia TREND (dal 26/11/2026, solo AMZN, grafico giornaliero): compra
// quando la chiusura è sopra la EMA200, esce quando chiude più del 3% sotto.
// Backtest AMZN dal 2010: PF 6,33 (4,68 con stop −10%), 16,5%/anno, DD −19%.
function buildTrendEntryMessage(asset, direction, entry, lv, isTest) {
  const fmt = (n) => fmtAsset(n, asset);
  return (isTest ? '🧪 ' : '') + '🔔 <b>TREND EMA200 — ENTRATA ' + direction + ' ' + asset.split(':').pop() + '</b>\n' +
    'Entry ' + fmt(entry) + ' | stop emergenza ' + fmt(lv.sl) + ' (−10%)\n' +
    'Uscita: su segnale, chiusura giornaliera più del 3% sotto la media a 200 giorni.\n' +
    (isTest ? 'Strategia in prova: tracciata in ombra, nessun trade reale.' : 'Size: €' + lv.order.toFixed(2) + ' (margine €' + lv.margin.toFixed(2) + ')');
}

// Voto dei titoli STV dal backtest del 26/11/2026 (4h, solo long, orario
// regolare, costi 0,15%, stop −10%): [PF tutto il periodo, PF ultimo 30%,
// speculativo]. Il voto usa il PF più basso dei due (premia la costanza):
// ≥1,8 ★★★★★ | ≥1,65 ★★★★ | ≥1,5 ★★★ | ≥1,3 ★★ | sotto ★.
// I titoli speculativi (risultati gonfiati da pochi movimenti enormi) hanno
// al massimo 3 stelle.
const STV_RATING = {
  FUTU: [2.36, 1.35],
  FRO: [1.28, 1.54],
  MU: [1.51, 2.42],
  NFLX: [1.51, 1.98],
  HD: [1.43, 1.52],
  BTI: [1.31, 1.73],
  MNST: [1.54, 1.49],
  CCL: [1.48, 1.57],
  GME: [2.41, 2.24, 1],
  BABA: [1.46, 1.57],
  COIN: [1.57, 1.35],
  TSLA: [2.31, 1.31],
  TSM: [1.71, 1.79],
  AMD: [1.85, 2.45],
  BAC: [1.48, 2.25],
  PANW: [2.02, 1.79],
  ACN: [1.67, 1.45],
  NVDA: [2.35, 1.48],
  STMMI: [1.51, 2.04],
  PLTR: [2.52, 1.86],
  TEN: [1.34, 2.12],
  AAPL: [2.44, 1.64],
  META: [1.32, 1.76],
  GOOGL: [1.69, 1.81],
  MSFT: [1.32, 1.51],
  LLY: [1.67, 1.93],
  INTC: [1.53, 2.33],
  ABBV: [1.69, 1.49],
  DAN: [1.42, 1.48],
  CMB: [1.67, 2.32],
  MB: [1.95, 3.22],
  TIT: [1.74, 3.28],
  ENI: [1.45, 2.95],
  ENAV: [1.30, 2.28],
  UCG: [1.76, 1.76],
  CE: [1.64, 1.42],
  BAMI: [1.67, 1.43],
  WBD: [1.33, 1.08],
  PST: [1.27, 1.99],
  NVAX: [1.62, 2.16, 1],
  RGTI: [2.58, 1.73, 1],
  RACE: [1.81, 1.27],
  CRM: [1.51, 1.91],
  HOOD: [2.06, 3.43, 1],
  SMR: [1.54, 1.79, 1],
  MSTR: [2.38, 3.02, 1],
  UNI: [1.78, 1.55],
  EQUI: [1.52, 1.97],
  RCS: [1.49, 1.23],
  GS: [1.49, 1.33],
  MRVL: [1.41, 1.79],
  CAT: [1.80, 2.73],
  LRCX: [1.54, 1.65],
  JPM: [1.70, 2.76],
  SCHW: [1.58, 1.20],
  AMGN: [1.53, 1.57],
  SPM: [1.87, 1.78],
  G: [1.54, 2.90]
};
// Stelle e PF minimo del titolo (per ordinare i segnali che arrivano insieme)
function stvScore(asset) {
  const r = STV_RATING[asset.split(':').pop()];
  if (!r) return { stars: 0, minPf: 0 };
  const m = Math.min(r[0], r[1]);
  let st = m >= 1.8 ? 5 : m >= 1.65 ? 4 : m >= 1.5 ? 3 : m >= 1.3 ? 2 : 1;
  if (r[2]) st = Math.min(st, 3);
  return { stars: st, minPf: m };
}

function stvRatingLine(asset) {
  const r = STV_RATING[asset.split(':').pop()];
  if (!r) return 'Voto: n.d. (titolo non testato)';
  const st = stvScore(asset).stars;
  const f = (x) => x.toFixed(2).replace('.', ',');
  return 'Voto: ' + '★'.repeat(st) + '☆'.repeat(5 - st) + ' (PF ' + f(r[0]) + ' | recente ' + f(r[1]) + ')' +
    (r[2] ? ' ⚠️ speculativo' : '');
}

function buildStvEntryMessage(asset, direction, entry, lv, isTest, note) {
  const fmt = (n) => fmtAsset(n, asset);
  return (isTest ? '🧪 ' : '') + '🔔 <b>SUPERTREND V — ENTRATA ' + direction + ' ' + asset.split(':').pop() + '</b>\n' +
    'Entry ' + fmt(entry) + ' | stop emergenza ' + fmt(lv.sl) + ' (−' + (STV_EMERGENCY_SL * 100) + '%)\n' +
    stvRatingLine(asset) + '\n' +
    (note ? note + '\n' : '') +
    'Uscita: su segnale, al prossimo Sell (grafico 4h).\n' +
    (isTest ? 'Strategia in prova: tracciata in ombra, nessun trade reale.' : 'Size: €' + lv.order.toFixed(2) + ' (margine €' + lv.margin.toFixed(2) + ')');
}

function buildRsi2EntryMessage(asset, direction, entry, lv, isTest) {
  const fmt = (n) => fmtAsset(n, asset);
  return (isTest ? '🧪 ' : '') + '🔔 <b>RSI2 — ENTRATA ' + direction + ' ' + asset.split(':').pop() + '</b>\n' +
    'Entry ' + fmt(entry) + ' | stop emergenza ' + fmt(lv.sl) + ' (−' + (RSI2_EMERGENCY_SL * 100) + '%)\n' +
    'Uscita: su segnale, quando la chiusura supera la media a 5 giorni.\n' +
    (isTest ? 'Strategia in prova: tracciata in ombra, nessun trade reale.' : 'Size: €' + lv.order.toFixed(2) + ' (margine €' + lv.margin.toFixed(2) + ')');
}

// Asset "in prova": i segnali che sarebbero trade reali vengono tracciati
// come ombra (shadow_type 'test'), con un messaggio 🧪, senza trade reale.
// NAS100 dal 20/11/2026 (perdeva sui dati reali), XRP e PLATINUM nuovi.
const SHADOW_ONLY_ASSETS = new Set([
  'FOREXCOM:NAS100', 'CMCMARKETS:XRPUSD', 'CMCMARKETS:PLATINUM',
  'FOREXCOM:GER40',  // dal 30/11/2026, alert 1h, SL 0,5% (simulazione regole bot)
  // dal 05/12/2026: nel backtest nessun vantaggio con nessuno stop (BTC −12R, ETH 0R)
  'CMCMARKETS:BTCUSD', 'CMCMARKETS:ETHUSD', 'BTC', 'ETH'
]);

// Proxy ETF per asset non coperti dalle API gratuite (futures/indici)
const proxyMap = {
  XAU: 'GLD', 'CMCMARKETS:GOLD': 'GLD', 'CMCMARKETS:GOLDQ2026': 'GLD',
  XAGUSD: 'SLV', 'CMCMARKETS:SILVER': 'SLV',
  'CMCMARKETS:SILVERU2026': 'SLV', 'CMCMARKETS:SILVERN2026': 'SLV',
  SILVERN2026: 'SLV',
  USOIL: 'USO', 'EASYMARKETS:OILUSD': 'USO',
  NAS100: 'QQQ', US100: 'QQQ', 'FOREXCOM:NAS100': 'QQQ',
  'PEPPERSTONE:US500': 'SPY', US500: 'SPY',
  'CMCMARKETS:PLATINUM': 'PPLT'
};

// Legge il prezzo di un ETF da Finnhub (cache 5 minuti)
async function getFinnhubPrice(symbol) {
  const cached = priceCache['FH_' + symbol];
  if (cached && (Date.now() - cached.at) < 300000) return cached.price;

  try {
    const res = await fetch('https://finnhub.io/api/v1/quote?symbol=' +
      symbol + '&token=' + FINNHUB_KEY);
    const data = await res.json();
    if (data && data.c && data.c > 0) {
      priceCache['FH_' + symbol] = { price: data.c, at: Date.now() };
      return data.c;
    }
    console.warn('Finnhub risposta non valida per', symbol + ':', JSON.stringify(data));
  } catch (e) {
    console.error('Errore Finnhub per', symbol + ':', e.message);
  }
  return null;
}

// === SUPABASE ===
async function dbInsertTrade(pos, lv, isFiltered) {
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/trades', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY,
        'Prefer': 'return=representation'
      },
      body: JSON.stringify({
        asset: pos.asset,
        direction: pos.direction,
        entry: pos.entry,
        sl: pos.sl,
        tp: pos.tp,
        margin: lv.margin,
        order_eur: lv.order,
        opened_at: pos.openedAt,
        filtered: isFiltered === true,
        strategy: pos.strategy || 'TEMA',
        proxy_ratio: pos.proxyRatio || null,
        basis_ratio: pos.basisRatio || null,
        ...(LABELED_SHADOW_TYPES.has(pos.shadowType) ? { shadow_type: pos.shadowType } : {})
      })
    });
    let data = await res.json();
    // Se la colonna shadow_type non esiste ancora su Supabase, riprova senza
    // (il trade viene comunque salvato, solo senza etichetta "doppione").
    if (!Array.isArray(data) && LABELED_SHADOW_TYPES.has(pos.shadowType)) {
      console.warn('Insert con shadow_type fallito, riprovo senza:', JSON.stringify(data));
      const res2 = await fetch(SUPABASE_URL + '/rest/v1/trades', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': SUPABASE_KEY,
          'Authorization': 'Bearer ' + SUPABASE_KEY,
          'Prefer': 'return=representation'
        },
        body: JSON.stringify({
          asset: pos.asset, direction: pos.direction, entry: pos.entry,
          sl: pos.sl, tp: pos.tp, margin: lv.margin, order_eur: lv.order,
          opened_at: pos.openedAt, filtered: isFiltered === true,
          proxy_ratio: pos.proxyRatio || null, basis_ratio: pos.basisRatio || null
        })
      });
      data = await res2.json();
    }
    if (data && data[0]) {
      console.log((isFiltered ? 'Trade OMBRA' : 'Trade') + ' salvato su Supabase, id:', data[0].id);
      return data[0].id;
    }
  } catch (e) {
    console.error('Errore Supabase insert:', e.message);
  }
  return null;
}
async function logSignal(data) {
  try {
    await fetch(SUPABASE_URL + '/rest/v1/signals_log', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY,
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify(data)
    });
  } catch (e) {
    console.error('Errore logSignal:', e.message);
  }
}



async function dbCloseTrade(dbId, closePrice, result, pnlEur) {
  if (!dbId) return;
  try {
    await fetch(SUPABASE_URL + '/rest/v1/trades?id=eq.' + dbId, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY
      },
      body: JSON.stringify({
        closed_at: new Date().toISOString(),
        close_price: closePrice,
        result: result,
        pnl_eur: pnlEur
      })
    });
    console.log('Trade chiuso su Supabase, id:', dbId, '->', result);
  } catch (e) {
    console.error('Errore Supabase update:', e.message);
  }
}

async function dbGetStats() {
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/trades?select=*&order=opened_at.desc', {
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY
      }
    });
    return await res.json();
  } catch (e) {
    console.error('Errore Supabase stats:', e.message);
    return [];
  }
}

async function pingSupabase() {
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/trades?select=id&limit=1', {
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY
      }
    });
    if (res.ok) console.log('Supabase ping ok');
    else console.warn('Supabase ping fallito, status:', res.status);
  } catch (e) {
    console.error('Errore ping Supabase:', e.message);
  }
}

// Ricarica le posizioni ancora aperte da Supabase dopo un riavvio
async function reloadOpenPositions() {
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/trades?result=is.null&order=opened_at.asc', {
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY
      }
    });
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      console.log('Nessuna posizione aperta da ricaricare');
      return;
    }

    let reali = 0, ombra = 0;
    for (const r of rows) {
      const pos = {
        asset: r.asset,
        direction: r.direction,
        entry: parseFloat(r.entry),
        sl: parseFloat(r.sl),
        tp: parseFloat(r.tp),
        openedAt: new Date(r.opened_at),
        dbId: r.id,
        proxyRatio: r.proxy_ratio ? parseFloat(r.proxy_ratio) : null,
        basisRatio: r.basis_ratio ? parseFloat(r.basis_ratio) : null,
        shadowType: r.filtered === true ? (LABELED_SHADOW_TYPES.has(r.shadow_type) ? r.shadow_type : 'ema') : null,
        strategy: r.strategy || 'TEMA'
      };
      if (r.filtered === true) { shadowPositions.push(pos); ombra++; }
      else { positions.push(pos); reali++; }
    }
    console.log('Posizioni ricaricate da Supabase — reali:', reali, '| ombra:', ombra);
  } catch (e) {
    console.error('Errore reloadOpenPositions:', e.message);
  }
}

// Win rate calcolato SOLO sui trade reali (filtered = false)
async function getWinRates(asset) {
  try {
    const trades = await dbGetStats();
    if (!Array.isArray(trades)) return null;
    const closed = trades.filter(t =>
      t.result !== null && t.result !== undefined && t.filtered !== true
    );
    if (closed.length === 0) return null;

    const globalWins = closed.filter(t => t.result === 'WIN').length;
    const globalRate = ((globalWins / closed.length) * 100).toFixed(1);

    const assetTrades = closed.filter(t => t.asset === asset);
    let assetRate = null;
    if (assetTrades.length > 0) {
      const assetWins = assetTrades.filter(t => t.result === 'WIN').length;
      assetRate = ((assetWins / assetTrades.length) * 100).toFixed(1);
    }

    return { globalRate, globalCount: closed.length, assetRate, assetCount: assetTrades.length };
  } catch (e) {
    console.error('Errore getWinRates:', e.message);
    return null;
  }
}

function getAssetSuffix(asset) {
  const fiat = [
    'XAU', 'XAGUSD', 'NAS100', 'US100', 'USOIL', 'EURUSD', 'GBPUSD',
    'FOREXCOM:NAS100', 'EASYMARKETS:OILUSD',
    'CMCMARKETS:GOLD', 'CMCMARKETS:GOLDQ2026',
    'CMCMARKETS:SILVER', 'CMCMARKETS:SILVERU2026',
    'CMCMARKETS:SILVERN2026', 'SILVERN2026',
    'PEPPERSTONE:US500', 'US500', 'CMCMARKETS:PLATINUM'
  ];
  if (fiat.includes(asset)) return 'USD';
  if (asset === 'FOREXCOM:GER40') return 'EUR';
  if (asset === 'NASDAQ:TSLA' || asset === 'TSLA') return 'USD';
  if (asset === 'NASDAQ:NVDA' || asset === 'NVDA') return 'USD';
  return 'USDT';
}

function nowIT() {
  return new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' });
}

function fmtAsset(n, asset) {
  const tick = roundMap[asset] || roundMap.DEFAULT;
  const decimals = tick < 1 ? (tick.toString().split('.')[1] || '').length : 0;
  return n.toLocaleString('it-IT', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function calcLevels(entry, direction, asset, slOverride, tpOverride) {
  const { margin, order } = getMarginOrder(asset, entry);
  let sl, tp;
  let slAdjusted = false;
  const slNum = slOverride !== undefined && slOverride !== null ? parseFloat(slOverride) : null;
  const tpNum = tpOverride !== undefined && tpOverride !== null ? parseFloat(tpOverride) : null;

  if (slNum !== null && !isNaN(slNum) && slNum > 0) {
    sl = roundPrice(slNum, asset);
    if (tpNum !== null && !isNaN(tpNum) && tpNum > 0) {
      tp = roundPrice(tpNum, asset);
    } else {
      const slDist = Math.abs(entry - sl);
      tp = sl > entry ? roundPrice(entry - slDist * 3, asset) : roundPrice(entry + slDist * 3, asset);
      console.log('TP calcolato da SL dinamico:', sl, '-> TP:', tp, 'asset:', asset);
    }
  } else {
    const atrPct = atrMap[asset] || atrMap.DEFAULT;
    const slDist = entry * atrPct;
    const tpDist = slDist * 3;
    sl = direction === 'LONG' ? roundPrice(entry - slDist, asset) : roundPrice(entry + slDist, asset);
    tp = direction === 'LONG' ? roundPrice(entry + tpDist, asset) : roundPrice(entry - tpDist, asset);
  }

  const correctedDirection = sl > entry ? 'SHORT' : 'LONG';

  // SL minimo garantito
  const minSlPct = minSlMap[asset] || minSlMap.DEFAULT;
  const minSlDist = entry * minSlPct;
  const currentSlDist = Math.abs(entry - sl);

  if (currentSlDist < minSlDist) {
    const oldSl = sl;
    sl = correctedDirection === 'LONG'
      ? roundPrice(entry - minSlDist, asset)
      : roundPrice(entry + minSlDist, asset);
    const newSlDist = Math.abs(entry - sl);
    tp = correctedDirection === 'LONG'
      ? roundPrice(entry + newSlDist * 3, asset)
      : roundPrice(entry - newSlDist * 3, asset);
    slAdjusted = true;
    console.log('SL allargato al minimo:', oldSl, '->', sl,
      '(min ' + (minSlPct * 100).toFixed(2) + '%) | nuovo TP:', tp, '| asset:', asset);
  }

  const slDistFinal = Math.abs(entry - sl);
  const tpDistFinal = Math.abs(tp - entry);

  return {
    sl, tp, margin, order, correctedDirection, slAdjusted,
    slEur: +(slDistFinal / entry * order).toFixed(2),
    tpEur: +(tpDistFinal / entry * order).toFixed(2),
    slPct: +(slDistFinal / entry * 100).toFixed(2),
    tpPct: +(tpDistFinal / entry * 100).toFixed(2)
  };
}

// Simbolo Yahoo (future o azione) usato per controllare SL/TP
const YAHOO_MAP = {
  XAU: 'GC=F',
  'CMCMARKETS:GOLD': 'GC=F', 'CMCMARKETS:GOLDQ2026': 'GC=F',
  XAGUSD: 'SI=F',
  'CMCMARKETS:SILVER': 'SI=F', 'CMCMARKETS:SILVERU2026': 'SI=F',
  SILVERN2026: 'SI=F', 'CMCMARKETS:SILVERN2026': 'SI=F',
  NAS100: 'NQ=F', US100: 'NQ=F', 'FOREXCOM:NAS100': 'NQ=F',
  'PEPPERSTONE:US500': 'ES=F', US500: 'ES=F',
  USOIL: 'CL=F', 'EASYMARKETS:OILUSD': 'CL=F',
  'NASDAQ:TSLA': 'TSLA', TSLA: 'TSLA',
  'NASDAQ:NVDA': 'NVDA', NVDA: 'NVDA',
  'CMCMARKETS:PLATINUM': 'PL=F',
  // Indice DAX cash (Xetra 9:00-17:30): Yahoo non ha il future. Fuori orario
  // il prezzo resta fermo, SL/TP si controllano alla riapertura.
  'FOREXCOM:GER40': '^GDAXI'
};
function getYahooSymbol(asset) {
  if (YAHOO_MAP[asset]) return YAHOO_MAP[asset];
  if (isStockAsset(asset)) {
    const [ex, tk] = asset.split(':');
    return tk.replace(/\./g, '-') + STOCK_EXCHANGES[ex];
  }
  return null;
}

// Prezzo Yahoo "fresco" con fino a 3 tentativi su due host. All'ora tonda
// arrivano più alert insieme e Yahoo risponde spesso "Too Many Requests":
// con un solo tentativo la calibrazione future-cash falliva ~2 volte su 3.
async function fetchYahooFresh(symbol) {
  const hosts = ['query1', 'query2', 'query1'];
  for (let i = 0; i < hosts.length; i++) {
    try {
      const res = await fetch('https://' + hosts[i] + '.finance.yahoo.com/v8/finance/chart/' + symbol + '?interval=1m&range=1d', {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
          'Accept': 'application/json'
        }
      });
      const text = await res.text();
      if (!text.includes('Too Many Requests')) {
        const price = JSON.parse(text).chart.result[0].meta.regularMarketPrice;
        if (price && price > 0) {
          priceCache[symbol] = { price, at: Date.now() };
          return price;
        }
      }
      console.warn('Yahoo tentativo', i + 1, 'fallito per', symbol, '(' + hosts[i] + ')');
    } catch (e) {
      console.warn('Yahoo tentativo', i + 1, 'errore per', symbol + ':', e.message);
    }
    if (i < hosts.length - 1) await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return null;
}

// === Trend EMA50/EMA200 sul 4h per Supertrend V (dal 03/12/2026) ===
// Yahoo non ha barre a 4h: si scaricano le barre a 1h dell'ultimo anno e si
// raggruppano come TradingView (blocchi di 4 ore dall'apertura di ogni
// seduta: USA 9:30-13:30 e 13:30-16:00; Milano 9-13, 13-17, 17-17:30).
// Ritorna 1 (EMA50 > EMA200), -1, oppure null se i dati non sono disponibili
// (in quel caso il segnale non viene filtrato).
const stvTrendCache = {};
function hourlyTo4hCloses(ts, close, gmtoffset) {
  const out = [];
  let curDay = null, dayStart = 0, curB = -1, last = null;
  for (let i = 0; i < ts.length; i++) {
    const c = close[i];
    if (c === null || c === undefined || !isFinite(c)) continue;
    const lt = ts[i] + (gmtoffset || 0);
    const day = Math.floor(lt / 86400);
    if (day !== curDay) {
      if (last !== null) out.push(last);
      curDay = day; dayStart = lt; curB = 0; last = c;
      continue;
    }
    const b = Math.floor((lt - dayStart) / 14400);
    if (b !== curB) { out.push(last); curB = b; }
    last = c;
  }
  if (last !== null) out.push(last);
  return out;
}
function emaLast(values, n) {
  if (values.length < n) return null;
  let e = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  const k = 2 / (n + 1);
  for (let i = n; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}
// Statistiche per /health: quante volte il trend è stato calcolato o no
const stvTrendStats = { ok: 0, okDaily: 0, fail: 0, lastErr: null, lastAt: null };
async function yahooChart(sym, params) {
  const hosts = ['query1', 'query2', 'query1', 'query2'];
  let lastErr = null;
  for (let i = 0; i < hosts.length; i++) {
    try {
      const res = await fetch('https://' + hosts[i] + '.finance.yahoo.com/v8/finance/chart/' + sym + '?' + params, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
          'Accept': 'application/json'
        }
      });
      const text = await res.text();
      if (!text.includes('Too Many Requests')) {
        try {
          const j = JSON.parse(text);
          const r = j && j.chart && j.chart.result && j.chart.result[0];
          if (r && r.timestamp) return { r };
          lastErr = 'HTTP ' + res.status + ' ' + JSON.stringify(j && j.chart && j.chart.error).slice(0, 120);
        } catch (e) {
          lastErr = 'HTTP ' + res.status + ' non JSON: ' + text.slice(0, 80);
        }
      } else {
        lastErr = 'HTTP ' + res.status + ' Too Many Requests';
      }
    } catch (e) {
      lastErr = e.message;
    }
    await new Promise(r => setTimeout(r, 2000 * (i + 1)));
  }
  return { err: lastErr };
}
async function stvTrend(asset) {
  const sym = getYahooSymbol(asset);
  if (!sym) return null;
  const cached = stvTrendCache[sym];
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.v;
  // 1) barre 1h raggruppate a 4h (come il backtest)
  const h = await yahooChart(sym, 'interval=60m&range=1y');
  if (h.r) {
    const closes = hourlyTo4hCloses(h.r.timestamp || [], ((h.r.indicators.quote || [])[0] || {}).close || [], h.r.meta.gmtoffset);
    const e50 = emaLast(closes, 50), e200 = emaLast(closes, 200);
    if (e50 !== null && e200 !== null) {
      const v = e50 > e200 ? 1 : -1;
      stvTrendCache[sym] = { v, at: Date.now() };
      stvTrendStats.ok++;
      console.log('Trend STV', sym, '| 4h:', closes.length, '| EMA50', e50.toFixed(2), 'EMA200', e200.toFixed(2), '→', v);
      return v;
    }
  }
  // 2) ripiego: barre giornaliere, medie equivalenti (USA 2 barre 4h al
  //    giorno → EMA25/EMA100; Milano 3 barre → EMA17/EMA67)
  const d = await yahooChart(sym, 'interval=1d&range=2y');
  if (d.r) {
    const closes = (((d.r.indicators.quote || [])[0] || {}).close || []).filter(c => c !== null && isFinite(c));
    const mil = /\.MI$/.test(sym);
    const e50 = emaLast(closes, mil ? 17 : 25), e200 = emaLast(closes, mil ? 67 : 100);
    if (e50 !== null && e200 !== null) {
      const v = e50 > e200 ? 1 : -1;
      stvTrendCache[sym] = { v, at: Date.now() };
      stvTrendStats.okDaily++;
      console.log('Trend STV (giornaliero)', sym, '→', v);
      return v;
    }
  }
  stvTrendStats.fail++;
  stvTrendStats.lastErr = sym + ': ' + (h.err || '') + ' | ' + (d.err || '');
  stvTrendStats.lastAt = new Date().toISOString();
  console.warn('Trend STV non disponibile per', sym, stvTrendStats.lastErr);
  return null;
}

// Ultimo basis_ratio noto per asset: se Yahoo non risponde all'apertura di un
// segnale si usa quello (la base future-cash cambia lentamente, salvo il roll
// del contratto). Prima in memoria, poi l'ultimo salvato su Supabase (max 72h).
const lastBasisRatio = {};
async function getFallbackBasisRatio(asset) {
  const mem = lastBasisRatio[asset];
  if (mem && Date.now() - mem.at < 72 * 3600000) return { r: mem.r, src: 'memoria' };
  try {
    const since = new Date(Date.now() - 72 * 3600000).toISOString();
    const res = await fetch(SUPABASE_URL + '/rest/v1/trades?select=basis_ratio,opened_at' +
      '&asset=eq.' + encodeURIComponent(asset) + '&basis_ratio=not.is.null' +
      '&opened_at=gte.' + encodeURIComponent(since) + '&order=opened_at.desc&limit=1', {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
    });
    const rows = await res.json();
    if (Array.isArray(rows) && rows[0] && rows[0].basis_ratio) {
      return { r: parseFloat(rows[0].basis_ratio), src: 'Supabase ' + rows[0].opened_at };
    }
  } catch (e) {
    console.error('Errore lettura basis_ratio di riserva:', e.message);
  }
  return null;
}

// === Prezzi da TradingView (scanner pubblico), dal 04/12/2026 ===
// Yahoo blocca il server Render (429) e i controlli SL/TP ripiegavano su stime
// da ETF. Lo scanner di TradingView dà il prezzo CASH/CFD in tempo reale (gli
// stessi mercati degli alert), quindi niente conversione future→cash.
// NAS100/US500: nello scanner non c'è un CFD in tempo reale → restano sulla
// catena precedente (Yahoo future + basis, poi proxy ETF).
const TV_PRICE_MAP = {
  XAU: 'OANDA:XAUUSD', 'CMCMARKETS:GOLD': 'OANDA:XAUUSD', 'CMCMARKETS:GOLDQ2026': 'OANDA:XAUUSD',
  XAGUSD: 'TVC:SILVER', 'CMCMARKETS:SILVER': 'TVC:SILVER', 'CMCMARKETS:SILVERU2026': 'TVC:SILVER',
  SILVERN2026: 'TVC:SILVER', 'CMCMARKETS:SILVERN2026': 'TVC:SILVER',
  'CMCMARKETS:PLATINUM': 'TVC:PLATINUM',
  USOIL: 'FX:USOIL', 'EASYMARKETS:OILUSD': 'FX:USOIL',
  'FOREXCOM:GER40': 'OANDA:DE30EUR',
  BTC: 'COINBASE:BTCUSD', 'CMCMARKETS:BTCUSD': 'COINBASE:BTCUSD',
  ETH: 'COINBASE:ETHUSD', 'CMCMARKETS:ETHUSD': 'COINBASE:ETHUSD',
  XRP: 'BINANCE:XRPUSDT', 'CMCMARKETS:XRPUSD': 'BINANCE:XRPUSDT',
  SOL: 'COINBASE:SOLUSD'
};
const tvPriceStats = { ok: 0, fail: 0, lastErr: null, lastOkAt: null };
const tvStockSymbol = {};   // ticker USA → simbolo completo (NASDAQ:AAPL, NYSE:JPM…)
async function tvScan(market, body) {
  const res = await fetch('https://scanner.tradingview.com/' + market + '/scan', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'https://www.tradingview.com',
      'Referer': 'https://www.tradingview.com/',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) throw new Error('scanner HTTP ' + res.status + ' ' + text.slice(0, 60));
  return JSON.parse(text);
}
// Per i titoli USA gli alert usano BATS:, lo scanner vuole la borsa principale
async function resolveTvStocks(tickers) {
  const need = tickers.filter(t => !tvStockSymbol[t]);
  if (!need.length) return;
  const j = await tvScan('america', {
    filter: [{ left: 'name', operation: 'in_range', right: need }],
    columns: ['name', 'exchange'], range: [0, 500]
  });
  const pref = ['NASDAQ', 'NYSE', 'AMEX', 'NYSE ARCA', 'BATS'];
  const best = {};
  for (const d of (j.data || [])) {
    const [ex, tk] = d.s.split(':');
    const rank = pref.indexOf(ex) >= 0 ? pref.indexOf(ex) : 9;
    if (!best[tk] || rank < best[tk].rank) best[tk] = { s: d.s, rank };
  }
  for (const tk in best) tvStockSymbol[tk] = best[tk].s;
}
function tvSymbolFor(asset) {
  if (TV_PRICE_MAP[asset]) return TV_PRICE_MAP[asset];
  if (isStockAsset(asset)) {
    const [ex, tk] = asset.split(':');
    if (ex === 'MIL' || ex === 'MIL_LS') return 'MIL:' + tk;
    if (ex === 'XETR' || ex === 'EURONEXT') return ex + ':' + tk;
    return tvStockSymbol[tk] || (ex !== 'BATS' ? asset : null);
  }
  return null;
}
// Un'unica richiesta per tutti gli asset aperti (chiamata a ogni giro di controllo)
async function refreshTvPrices(assets) {
  try {
    const usTk = assets.filter(a => isStockAsset(a) && /^(NASDAQ|NYSE|AMEX|BATS):/.test(a)).map(a => a.split(':')[1]);
    if (usTk.length) await resolveTvStocks([...new Set(usTk)]);
    const syms = [...new Set(assets.map(tvSymbolFor).filter(Boolean))];
    if (!syms.length) return;
    const j = await tvScan('global', { symbols: { tickers: syms, query: { types: [] } }, columns: ['close'] });
    let n = 0;
    for (const d of (j.data || [])) {
      const p = d.d && d.d[0];
      if (p && p > 0) { priceCache['TV_' + d.s] = { price: p, at: Date.now() }; n++; }
    }
    tvPriceStats.ok += n;
    tvPriceStats.lastOkAt = new Date().toISOString();
    if (n < syms.length) { tvPriceStats.fail += syms.length - n; tvPriceStats.lastErr = 'mancanti ' + (syms.length - n) + ' su ' + syms.length; }
  } catch (e) {
    tvPriceStats.fail++;
    tvPriceStats.lastErr = e.message;
    console.warn('Prezzi TradingView non disponibili:', e.message);
  }
}
function getTvPrice(asset) {
  const sym = tvSymbolFor(asset);
  if (!sym) return null;
  const c = priceCache['TV_' + sym];
  return (c && Date.now() - c.at < 5 * 60 * 1000) ? c.price : null;
}
// Prezzo per il controllo di SL/TP: TradingView (già cash) se c'è, altrimenti
// la catena precedente con la conversione future→cash (basisRatio).
async function getCheckPrice(pos) {
  const tv = getTvPrice(pos.asset);
  if (tv !== null) return tv;
  const raw = await getPrice(pos.asset);
  if (raw === null) return null;
  return pos.basisRatio ? raw * pos.basisRatio : raw;
}

async function getPrice(asset) {
  try {

    const cryptoMap = {
      BTC: 'bitcoin', 'CMCMARKETS:BTCUSD': 'bitcoin',
      ETH: 'ethereum', 'CMCMARKETS:ETHUSD': 'ethereum',
      SOL: 'solana', BNB: 'binancecoin', XRP: 'ripple',
      'CMCMARKETS:XRPUSD': 'ripple'
    };
    if (cryptoMap[asset]) {
      const coinId = cryptoMap[asset];
      const cached = priceCache[coinId];
      if (cached && (Date.now() - cached.at) < 60000) {
        return cached.price;
      }
      const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=' + coinId + '&vs_currencies=usd');
      const data = await res.json();
      if (data && data[coinId] && data[coinId].usd) {
        const price = parseFloat(data[coinId].usd);
        priceCache[coinId] = { price, at: Date.now() };
        return price;
      }
      console.warn('CoinGecko risposta vuota per:', coinId, '- status:', res.status, '- body:', JSON.stringify(data));
      // Solo se recente (max 10 min): il 15/10 un prezzo ETH vecchio di ~14 ore
      // ha chiuso in stop dopo 21 secondi una LONG appena aperta.
      if (cached && (Date.now() - cached.at) < 600000) {
        console.log('Uso prezzo in cache per', coinId + ':', cached.price);
        return cached.price;
      }
      return null;
    }

    // Twelve Data — solo azioni USA (il piano free non copre commodity e indici)
    const twelveMap = {
      'NASDAQ:TSLA': 'TSLA', TSLA: 'TSLA',
      'NASDAQ:NVDA': 'NVDA', NVDA: 'NVDA'
    };

    if (twelveMap[asset]) {
      const symbol = twelveMap[asset];
      const cached = priceCache[symbol];
      if (cached && (Date.now() - cached.at) < 600000) {
        return cached.price;
      }

      try {
        const res = await fetch('https://api.twelvedata.com/price?symbol=' +
          encodeURIComponent(symbol) + '&apikey=' + TWELVE_KEY);
        const data = await res.json();
        if (data && data.price) {
          const price = parseFloat(data.price);
          priceCache[symbol] = { price, at: Date.now() };
          return price;
        }
        console.warn('Twelve Data per', symbol + ':', JSON.stringify(data), '— provo Yahoo');
      } catch(e) {
        console.warn('Twelve Data errore per:', symbol, e.message, '— provo Yahoo');
      }
    }

    // Yahoo Finance — prezzo reale di mercato: commodity, indici, futures, azioni.
    // Controllato PRIMA del proxy ETF: è la fonte più accurata quando disponibile.
    const yahooSym = getYahooSymbol(asset);
    if (yahooSym) {
      const symbol = yahooSym;
      const cached = priceCache[symbol];
      if (cached && (Date.now() - cached.at) < 170000) {
        return cached.price;
      }

      const fresh = await fetchYahooFresh(symbol);
      if (fresh !== null) return fresh;

      // Prezzo di riserva solo se recente: un prezzo vecchio può far scattare SL/TP finti
      if (cached && (Date.now() - cached.at) < 900000) {
        console.log('Uso prezzo in cache per', symbol + ':', cached.price);
        return cached.price;
      }

      // Yahoo ha fallito e la cache è scaduta (>1h) o assente: ultima spiaggia,
      // stima dal proxy ETF via Finnhub prima di arrenderci.
      if (proxyMap[asset] && FINNHUB_KEY) {
        const proxySymbol = proxyMap[asset];
        const proxyPrice = await getFinnhubPrice(proxySymbol);
        if (proxyPrice !== null) {
          const pos = positions.find(p => p.asset === asset) ||
                      shadowPositions.find(p => p.asset === asset);
          if (pos && pos.proxyRatio) {
            // La stima da ETF è già sul cash: la riportiamo in "scala future",
            // perché checkPositions() applicherà di nuovo basisRatio.
            const stimato = proxyPrice * pos.proxyRatio / (pos.basisRatio || 1);
            console.warn('Yahoo non disponibile da oltre 1h, uso stima da proxy ETF per', asset, ':', stimato);
            return roundPrice(stimato, asset);
          }
          console.warn('Proxy senza ratio per', asset, '— nessun prezzo disponibile');
        }
      }

      return null;
    }

    // Proxy ETF via Finnhub — solo per asset non coperti da nessuna fonte sopra
    if (proxyMap[asset] && FINNHUB_KEY) {
      const proxySymbol = proxyMap[asset];
      const proxyPrice = await getFinnhubPrice(proxySymbol);
      if (proxyPrice !== null) {
        const pos = positions.find(p => p.asset === asset) ||
                    shadowPositions.find(p => p.asset === asset);
        if (pos && pos.proxyRatio) {
          const stimato = proxyPrice * pos.proxyRatio;
          return roundPrice(stimato, asset);
        }
        console.warn('Proxy senza ratio per', asset);
      }
    }

    return null;
  } catch (e) {
    console.error('Errore getPrice:', asset, e.message);
    return null;
  }
}



// Menu comandi di Telegram (quello che si apre scrivendo "/"), come per Trend Pro BTC.
const BOT_COMMANDS = [
  { command: 'aperte', description: 'Posizioni aperte (reali, filtrate, in prova)' },
  { command: 'prova', description: 'Strategie in prova: aperte e risultati' },
  { command: 'stats', description: 'Statistiche complete e filtro EMA' },
  { command: 'giorno', description: 'Resoconto di oggi' },
  { command: 'settimana', description: 'Resoconto settimanale' },
  { command: 'mese', description: 'Resoconto mensile' },
  { command: 'anno', description: 'Resoconto annuale' },
  { command: 'filtrati', description: 'Segnali filtrati dal trend EMA e doppioni' },
  { command: 'filtro', description: 'Stato del filtro EMA' },
  { command: 'slmin', description: 'SL minimi per asset' },
  { command: 'prezzi', description: 'Fonti prezzi' },
  { command: 'help', description: 'Aiuto' }
];

async function setBotCommands() {
  try {
    const res = await fetch('https://api.telegram.org/bot' + TELEGRAM_TOKEN + '/setMyCommands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands: BOT_COMMANDS })
    });
    const data = await res.json();
    console.log('Menu comandi Telegram:', data.ok ? 'impostato' : JSON.stringify(data));
  } catch (e) {
    console.error('Errore setMyCommands:', e.message);
  }
}

// Chat private: il bot risponde solo agli amministratori del canale dei segnali.
const adminCache = new Map(); // userId -> { ok, at }
async function isChannelAdmin(userId) {
  const cached = adminCache.get(userId);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.ok;
  let ok = false;
  try {
    const res = await fetch('https://api.telegram.org/bot' + TELEGRAM_TOKEN +
      '/getChatMember?chat_id=' + encodeURIComponent(CHAT_ID) + '&user_id=' + userId);
    const data = await res.json();
    ok = !!(data.ok && data.result && ['creator', 'administrator'].includes(data.result.status));
  } catch (e) {
    console.error('Errore getChatMember:', e.message);
  }
  adminCache.set(userId, { ok, at: Date.now() });
  return ok;
}

async function sendTelegram(text, chatId) {
  try {
    const response = await fetch('https://api.telegram.org/bot' + TELEGRAM_TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId || CHAT_ID, text: text, parse_mode: 'HTML' })
    });
    const data = await response.json();
    console.log('Telegram:', JSON.stringify(data));
    return data;
  } catch (e) {
    console.error('Errore Telegram:', e.message);
  }
}

// Avviso breve per i segnali filtrati dal trend EMA (posizione ombra):
// conferma che l'alert è arrivato, senza aprire un trade reale.
function buildShadowMessage(asset, direction, entry, lv, trendValue, conflict, isTest) {
  const fmt = (n) => fmtAsset(n, asset);
  const shortName = asset.split(':').pop();
  const trendTxt = trendValue === 1 ? 'RIALZISTA' : trendValue === -1 ? 'RIBASSISTA' : 'n/d';
  if (isTest) {
    return '🧪 <b>Segnale in prova — ' + shortName + ' ' + direction + '</b>\n' +
      'Entry ' + fmt(entry) + ' | SL ' + fmt(lv.sl) + ' | TP ' + fmt(lv.tp) + '\n' +
      'EMA Trend: ' + trendTxt + ' ✅\n' +
      'Asset in prova: tracciato in ombra, nessun trade reale.';
  }
  if (conflict) {
    const ora = new Date(conflict.openedAt).toLocaleString('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
    const tipo = conflict.isShadow ? 'ombra' : 'reale';
    return '⏸ <b>Segnale ombra (doppione) — ' + shortName + ' ' + direction + '</b>\n' +
      'Già aperta: ' + tipo + ' ' + conflict.direction + ' @ ' + fmt(conflict.entry) + ' (' + ora + ')\n' +
      'Entry ' + fmt(entry) + ' | SL ' + fmt(lv.sl) + ' | TP ' + fmt(lv.tp) + '\n' +
      'EMA Trend: ' + trendTxt + '\n' +
      'Nessun trade reale: tracciato in ombra.';
  }
  return '🚫 <b>Segnale filtrato — ' + shortName + ' ' + direction + '</b>\n' +
    'Entry ' + fmt(entry) + ' | SL ' + fmt(lv.sl) + ' | TP ' + fmt(lv.tp) + '\n' +
    'EMA Trend: ' + trendTxt + ' (contro la direzione)\n' +
    'Nessun trade reale: tracciato in ombra.';
}

function buildEntryMessage(asset, direction, entry, lv, stats, trendValue) {
  const isLong = direction === 'LONG';
  const emoji = isLong ? '📈' : '📉';
  const arrow = isLong ? '▲' : '▼';
  const suffix = getAssetSuffix(asset);
  const fmt = (n) => fmtAsset(n, asset);
  const shortName = asset.split(':').pop();

  let statsBlock = '';
  if (stats) {
    statsBlock = '📊 <b>PERFORMANCE BOT</b>\n';
    statsBlock += '🌍 Globale: <b>' + stats.globalRate + '%</b> win (' + stats.globalCount + ' trade)\n';
    if (stats.assetRate !== null) {
      statsBlock += '🎯 ' + shortName + ': <b>' + stats.assetRate + '%</b> win (' + stats.assetCount + ' trade)\n';
    } else {
      statsBlock += '🎯 ' + shortName + ': primo trade su questo asset\n';
    }
    statsBlock += '━━━━━━━━━━━━━━━━━━\n';
  }

  const slNote = lv.slAdjusted ? '  ⚙️' : '';    
  
  const trendLine = (trendValue !== null && !isNaN(trendValue) && trendValue !== 0)
    ? '📐 EMA Trend: ' + (trendValue > 0 ? 'RIALZISTA ✅' : 'RIBASSISTA ✅') + '\n'
    : '';

  return statsBlock +
    '🤖 <b>SIGNAL BOT — ' + asset + '/' + suffix + '</b>\n' +
    '━━━━━━━━━━━━━━━━━━\n' +
    emoji + ' Direzione: ' + arrow + ' ' + direction + '\n' +
    '🕐 Orario: ' + nowIT() + '\n' +
    '💰 Ingresso:    $' + fmt(entry) + '\n' +
    '🛑 Stop Loss:   $' + fmt(lv.sl) + '  (-' + lv.slPct + '% / -€' + lv.slEur + ')' + slNote + '\n' +
    '🎯 Take Profit: $' + fmt(lv.tp) + '  (+' + lv.tpPct + '% / +€' + lv.tpEur + ')\n' +
    '⚖️ R:R → 3 : 1\n' +
    trendLine +
    '💼 Margine: €' + lv.margin.toLocaleString('it-IT') + ' | Ordine: €' + lv.order.toLocaleString('it-IT') + '\n' +
    (lv.slAdjusted ? '⚙️ SL allargato al minimo di sicurezza\n' : '') +
    '━━━━━━━━━━━━━━━━━━\n' +
    '⚠️ Non è consulenza finanziaria.';
}

function buildCloseMessage(pos, result, closePrice, pnlEur) {
  const emoji = result === 'WIN' ? '✅' : '❌';
  const pnlStr = pnlEur >= 0 ? '+€' + pnlEur.toFixed(2) : '-€' + Math.abs(pnlEur).toFixed(2);
  const suffix = getAssetSuffix(pos.asset);
  const fmt = (n) => fmtAsset(n, pos.asset);
  const duration = Math.round((new Date() - new Date(pos.openedAt)) / 60000);
  const hours = Math.floor(duration / 60);
  const mins = duration % 60;
  const durStr = hours > 0 ? hours + 'h ' + mins + 'min' : mins + 'min';
  return emoji + ' <b>POSIZIONE CHIUSA — ' + pos.asset + '/' + suffix + '</b>\n' +
    '━━━━━━━━━━━━━━━━━━\n' +
    '📊 Direzione: ' + pos.direction + '\n' +
    '💰 Ingresso:  $' + fmt(pos.entry) + '\n' +
    '🏁 Uscita:    $' + fmt(closePrice) + '\n' +
    '⏱ Durata:    ' + durStr + '\n' +
    (result === 'WIN' ? '🎯 Take Profit raggiunto' : '🛑 Stop Loss raggiunto') + '\n' +
    '💶 P&L: <b>' + pnlStr + '</b>\n' +
    '━━━━━━━━━━━━━━━━━━';
}

function buildReport(label, filtered) {
  if (filtered.length === 0) {
    return '📊 <b>RESOCONTO ' + label + '</b>\n━━━━━━━━━━━━━━━━━━\nNessuna posizione chiusa nel periodo.';
  }
  const wins = filtered.filter(p => p.result === 'WIN').length;
  const losses = filtered.filter(p => p.result === 'LOSS').length;
  const totalPnl = filtered.reduce((a, p) => a + parseFloat(p.pnl_eur || 0), 0);
  const grossWin = filtered.filter(p => p.result === 'WIN').reduce((a, p) => a + parseFloat(p.pnl_eur || 0), 0);
  const grossLoss = filtered.filter(p => p.result === 'LOSS').reduce((a, p) => a + parseFloat(p.pnl_eur || 0), 0);
  const winRate = ((wins / filtered.length) * 100).toFixed(1);
  const pf = grossLoss !== 0 ? (grossWin / Math.abs(grossLoss)).toFixed(2) : '∞';
  const pnlStr = totalPnl >= 0 ? '+€' + totalPnl.toFixed(2) : '-€' + Math.abs(totalPnl).toFixed(2);
  return '📊 <b>RESOCONTO ' + label + '</b>\n' +
    '━━━━━━━━━━━━━━━━━━\n' +
    '📈 Trade totali: ' + filtered.length + '\n' +
    '✅ Win: ' + wins + '  |  ❌ Loss: ' + losses + '\n' +
    '🎯 Win Rate: ' + winRate + '%\n' +
    '💶 P&L Totale: <b>' + pnlStr + '</b>\n' +
    '📈 Profitto lordo: +€' + grossWin.toFixed(2) + '\n' +
    '📉 Perdita lorda: -€' + Math.abs(grossLoss).toFixed(2) + '\n' +
    '⚖️ Profit Factor: ' + pf + '\n' +
    '━━━━━━━━━━━━━━━━━━';
}

function statBlock(list) {
  const wins = list.filter(t => t.result === 'WIN').length;
  const losses = list.filter(t => t.result === 'LOSS').length;
  const pnl = list.reduce((a, t) => a + parseFloat(t.pnl_eur || 0), 0);
  const rate = list.length > 0 ? ((wins / list.length) * 100).toFixed(1) : '0.0';
  return { wins, losses, pnl, rate, count: list.length };
}

async function buildStatsMessage(trades) {
  if (!Array.isArray(trades)) return '📊 Errore lettura database.';

  const real = trades.filter(t => t.result !== null && t.filtered !== true);
  const shadow = trades.filter(t => t.result !== null && t.filtered === true && t.shadow_type !== 'duplicate' && !NON_MAIN_SHADOW.has(t.shadow_type));
  const testShadow = trades.filter(t => t.result !== null && t.filtered === true && t.shadow_type === 'test');
  const dupShadow = trades.filter(t => t.result !== null && t.filtered === true && t.shadow_type === 'duplicate');

  if (real.length === 0 && shadow.length === 0 && dupShadow.length === 0 && testShadow.length === 0) {
    return '📊 <b>STATISTICHE</b>\n━━━━━━━━━━━━━━━━━━\nNessun trade chiuso nel database.';
  }

  const r = statBlock(real);
  let msg = '📊 <b>STATISTICHE — TRADE REALI</b>\n━━━━━━━━━━━━━━━━━━\n';
  msg += '📈 Trade totali: ' + r.count + '\n';
  msg += '✅ Win: ' + r.wins + ' | ❌ Loss: ' + r.losses + '\n';
  msg += '🎯 Win Rate: <b>' + r.rate + '%</b>\n';
  msg += '💶 P&L Totale: <b>' + (r.pnl >= 0 ? '+' : '') + '€' + r.pnl.toFixed(2) + '</b>\n';

  if (real.length > 0) {
    const byAsset = {};
    for (const t of real) {
      if (!byAsset[t.asset]) byAsset[t.asset] = { wins: 0, losses: 0, pnl: 0 };
      if (t.result === 'WIN') byAsset[t.asset].wins++;
      else byAsset[t.asset].losses++;
      byAsset[t.asset].pnl += parseFloat(t.pnl_eur || 0);
    }
    msg += '━━━━━━━━━━━━━━━━━━\n<b>Per asset:</b>\n';
    for (const [asset, s] of Object.entries(byAsset)) {
      const tot = s.wins + s.losses;
      const wr = ((s.wins / tot) * 100).toFixed(0);
      const pnlStr = s.pnl >= 0 ? '+€' + s.pnl.toFixed(2) : '-€' + Math.abs(s.pnl).toFixed(2);
      msg += '• <b>' + asset.split(':').pop() + '</b>: ' + tot + ' trade | ' + wr + '% | ' + pnlStr + '\n';
    }
  }

  // === CONFRONTO CON I SEGNALI FILTRATI ===
  msg += '━━━━━━━━━━━━━━━━━━\n';
  msg += '🚫 <b>SEGNALI FILTRATI (ombra)</b>\n';
    msg += 'Filtro EMA Trend: ' + (TREND_FILTER_ENABLED ? 'ATTIVO' : 'DISATTIVO') + '\n';

  if (shadow.length === 0) {
    msg += 'Nessun segnale filtrato ancora concluso.\n';
  } else {
    const s = statBlock(shadow);
    msg += '📈 Filtrati conclusi: ' + s.count + '\n';
    msg += '✅ Sarebbero stati Win: ' + s.wins + ' | ❌ Loss: ' + s.losses + '\n';
    msg += '🎯 Win Rate ombra: <b>' + s.rate + '%</b>\n';
    msg += '💶 P&L evitato: <b>' + (s.pnl >= 0 ? '+' : '') + '€' + s.pnl.toFixed(2) + '</b>\n';

    msg += '━━━━━━━━━━━━━━━━━━\n';
    msg += '⚖️ <b>VERDETTO FILTRO</b>\n';
    if (s.pnl < 0) {
      msg += '✅ Il filtro ha EVITATO una perdita di €' + Math.abs(s.pnl).toFixed(2) + '\n';
    } else if (s.pnl > 0) {
      msg += '⚠️ Il filtro ha SCARTATO un profitto di €' + s.pnl.toFixed(2) + '\n';
    } else {
      msg += 'Impatto neutro finora.\n';
    }

    const all = real.concat(shadow);
    const a = statBlock(all);
    msg += '📊 Senza filtro sarebbe: ' + a.rate + '% win su ' + a.count + ' trade\n';
    msg += '📊 Con filtro attuale:   ' + r.rate + '% win su ' + r.count + ' trade\n';
    const delta = (parseFloat(r.rate) - parseFloat(a.rate)).toFixed(1);
    msg += '📐 Differenza win rate: ' + (delta >= 0 ? '+' : '') + delta + ' punti\n';

    if (s.count < 10) {
      msg += '\n⏳ Solo ' + s.count + ' trade ombra: dati ancora non significativi.\n';
    }
  }

  // === DOPPIONI (segnali arrivati con una posizione già aperta) ===
  msg += '━━━━━━━━━━━━━━━━━━\n';
  msg += '⏸ <b>DOPPIONI (ombra)</b>\n';
  if (dupShadow.length === 0) {
    msg += 'Nessun doppione ancora concluso.\n';
  } else {
    const d = statBlock(dupShadow);
    msg += '📈 Conclusi: ' + d.count + ' | ✅ ' + d.wins + ' | ❌ ' + d.losses + '\n';
    msg += '🎯 Win Rate: <b>' + d.rate + '%</b>\n';
    msg += '💶 P&L simulato: <b>' + (d.pnl >= 0 ? '+' : '') + '€' + d.pnl.toFixed(2) + '</b>\n';
  }

  // === STRATEGIE E ASSET IN PROVA (separati dai filtrati) ===
  msg += '━━━━━━━━━━━━━━━━━━\n';
  msg += '🧪 <b>IN PROVA (simulati, fuori dal confronto del filtro)</b>\n';
  if (testShadow.length === 0) {
    msg += 'Nessun trade di prova ancora concluso.\n';
  } else {
    for (const [lbl, arr] of Object.entries(groupByTestStrategy(testShadow))) {
      const b = statBlock(arr);
      const eur = (x) => (x >= 0 ? '+€' : '-€') + Math.abs(x).toFixed(2);
      msg += '<b>' + lbl + '</b>: ' + b.count + ' trade | ' + b.rate + '% | ' + eur(b.pnl) + '\n';
      const byA = {};
      for (const t of arr) (byA[t.asset.split(':').pop()] = byA[t.asset.split(':').pop()] || []).push(t);
      for (const [k, a2] of Object.entries(byA)) {
        const b2 = statBlock(a2);
        msg += '  • ' + k + ': ' + b2.count + ' | ' + b2.rate + '% | ' + eur(b2.pnl) + '\n';
      }
    }
  }
  msg += 'Dettagli e posizioni aperte: /prova\n';

  msg += '━━━━━━━━━━━━━━━━━━';
  return msg;
}

function buildOpenPositions() {
  const totale = positions.length + shadowPositions.length;
  if (totale === 0) {
    return '📋 <b>POSIZIONI APERTE</b>\n━━━━━━━━━━━━━━━━━━\nNessuna posizione aperta.';
  }

  let msg = '📋 <b>POSIZIONI APERTE (' + positions.length + ')</b>\n━━━━━━━━━━━━━━━━━━\n';
  if (positions.length === 0) {
    msg += 'Nessuna posizione reale aperta.\n';
  } else {
    positions.forEach((pos, i) => {
      const suffix = getAssetSuffix(pos.asset);
      const fmt = (n) => fmtAsset(n, pos.asset);
      const duration = Math.round((new Date() - new Date(pos.openedAt)) / 60000);
      const hours = Math.floor(duration / 60);
      const mins = duration % 60;
      const durStr = hours > 0 ? hours + 'h ' + mins + 'min' : mins + 'min';
      msg += (i + 1) + '. <b>' + pos.asset + '/' + suffix + '</b> ' + pos.direction + '\n';
      msg += '   💰 Entry: $' + fmt(pos.entry) + '\n';
      msg += '   🛑 SL: $' + fmt(pos.sl) + ' | 🎯 TP: $' + fmt(pos.tp) + '\n';
      msg += '   ⏱ Aperta da: ' + durStr + '\n';
      if (i < positions.length - 1) msg += '─────────────────\n';
    });
  }

  // Filtrate dal trend EMA e doppioni (segnali della strategia principale)
  const filt = shadowPositions.filter(p => !NON_MAIN_SHADOW.has(p.shadowType));
  if (filt.length > 0) {
    msg += '━━━━━━━━━━━━━━━━━━\n';
    msg += '🚫 <b>FILTRATE DAL TREND EMA / DOPPIONI (' + filt.length + ')</b>\n';
    filt.forEach((pos) => {
      msg += '• ' + pos.asset.split(':').pop() + ' ' + pos.direction +
        ' @ $' + fmtAsset(pos.entry, pos.asset) + ' — ' + durText(pos.openedAt) +
        (pos.shadowType === 'duplicate' ? ' (doppione)' : '') + '\n';
    });
  }

  // Strategie e asset in prova: sezione separata
  const tp = shadowPositions.filter(p => p.shadowType === 'test');
  if (tp.length > 0) {
    msg += '━━━━━━━━━━━━━━━━━━\n';
    msg += '🧪 <b>IN PROVA (' + tp.length + ')</b> — dettagli con /prova\n';
    for (const [lbl, arr] of Object.entries(groupByTestStrategy(tp))) {
      msg += '<b>' + lbl + '</b> (' + arr.length + '): ' +
        arr.map(p => p.asset.split(':').pop()).join(', ') + '\n';
    }
  }
  const stvOut = shadowPositions.filter(p => p.shadowType === 'trend' || p.shadowType === 'cap');
  if (stvOut.length > 0) {
    msg += 'Supertrend V esclusi (ombra): ' + stvOut.filter(p => p.shadowType === 'trend').length + ' contro trend, ' +
      stvOut.filter(p => p.shadowType === 'cap').length + ' oltre il tetto\n';
  }

  msg += '━━━━━━━━━━━━━━━━━━';
  return msg;
}

function durText(openedAt) {
  const duration = Math.round((new Date() - new Date(openedAt)) / 60000);
  const days = Math.floor(duration / 1440);
  const hours = Math.floor((duration % 1440) / 60);
  const mins = duration % 60;
  if (days > 0) return days + 'g ' + hours + 'h';
  return hours > 0 ? hours + 'h ' + mins + 'min' : mins + 'min';
}

// Raggruppa posizioni/trade "in prova" per strategia
function testStrategyLabel(strategy) {
  return strategy && strategy !== 'TEMA' ? (STRATEGY_LABELS[strategy] || strategy) : 'TEMA (asset in prova)';
}
function groupByTestStrategy(list) {
  const g = {};
  for (const p of list) {
    const k = testStrategyLabel(p.strategy);
    (g[k] = g[k] || []).push(p);
  }
  return g;
}

// /prova — strategie in prova: posizioni aperte e risultati dei trade chiusi
function buildTestMessage(trades) {
  const eur = (x) => (x >= 0 ? '+€' : '-€') + Math.abs(x).toFixed(2);
  let msg = '🧪 <b>STRATEGIE IN PROVA</b>\n';
  msg += 'Trade simulati: nessun trade reale.\n';
  const open = shadowPositions.filter(p => p.shadowType === 'test');
  const closed = (Array.isArray(trades) ? trades : [])
    .filter(t => t.filtered === true && t.shadow_type === 'test' && t.result !== null);
  const gOpen = groupByTestStrategy(open);
  const gClosed = groupByTestStrategy(closed);
  const labels = [...new Set(Object.keys(gOpen).concat(Object.keys(gClosed)))];
  if (labels.length === 0) return msg + 'Nessuna posizione in prova.';
  for (const lbl of labels) {
    const o = gOpen[lbl] || [], c = gClosed[lbl] || [];
    msg += '━━━━━━━━━━━━━━━━━━\n<b>' + lbl + '</b>\n';
    if (c.length > 0) {
      const b = statBlock(c);
      msg += 'Chiusi: ' + b.count + ' | ✅ ' + b.wins + ' ❌ ' + b.losses + ' | ' + b.rate + '% | ' + eur(b.pnl) + '\n';
    } else {
      msg += 'Nessun trade chiuso.\n';
    }
    if (o.length > 0) {
      msg += 'Aperte (' + o.length + '):\n';
      o.forEach(p => {
        const tk = p.asset.split(':').pop();
        const r = p.strategy === 'STV' && STV_RATING[tk] ? ' ' + stvRatingLine(p.asset).replace(/^Voto: /, '').split(' (')[0] : '';
        msg += '• ' + tk + ' ' + p.direction + ' @ ' + fmtAsset(p.entry, p.asset) + ' — ' + durText(p.openedAt) + r + '\n';
      });
    }
  }
  // Supertrend V: confronto con i segnali esclusi dal filtro trend e dal tetto
  const allT = Array.isArray(trades) ? trades : [];
  for (const [typ, lbl] of [['trend', '🚫 STV contro trend (esclusi)'], ['cap', '⏸ STV oltre il tetto (esclusi)'], ['news', '📰 Segnali vicini a notizie USA (ombra)']]) {
    const c = allT.filter(t => t.filtered === true && t.shadow_type === typ && t.result !== null);
    const o = shadowPositions.filter(p => p.shadowType === typ).length;
    if (c.length === 0 && o === 0) continue;
    msg += '━━━━━━━━━━━━━━━━━━\n<b>' + lbl + '</b>\n';
    if (c.length > 0) {
      const b = statBlock(c);
      msg += 'Chiusi: ' + b.count + ' | ✅ ' + b.wins + ' ❌ ' + b.losses + ' | ' + b.rate + '% | ' + eur(b.pnl) + '\n';
    }
    msg += 'Aperti: ' + o + '\n';
  }
  msg += '━━━━━━━━━━━━━━━━━━';
  return msg;
}

function getFiltered(type, trades) {
  const now = new Date();
  const from = new Date();
  if (type === 'day') from.setHours(0, 0, 0, 0);
  else if (type === 'week') from.setDate(now.getDate() - 7);
  else if (type === 'month') from.setMonth(now.getMonth() - 1);
  else if (type === 'year') from.setFullYear(now.getFullYear() - 1);
  return trades.filter(p =>
    new Date(p.closed_at || p.closedAt) >= from &&
    p.result !== null &&
    p.filtered !== true
  );
}

// Valuta una singola posizione contro il prezzo corrente.
// Ritorna null se ancora aperta, altrimenti { result, closePrice, pnlEur }
function evaluatePosition(pos, price) {
  let result = null;
  let closePrice = price;

  if (pos.direction === 'LONG') {
    if (price >= pos.tp) { result = 'WIN'; closePrice = pos.tp; }
    else if (price <= pos.sl) { result = 'LOSS'; closePrice = pos.sl; }
  } else {
    if (price <= pos.tp) { result = 'WIN'; closePrice = pos.tp; }
    else if (price >= pos.sl) { result = 'LOSS'; closePrice = pos.sl; }
  }

  // Conferma a 2 cicli per lo SL sugli asset controllati via future Yahoo
  // (vedi FUTURES_SL_CONFIRM_ASSETS): se lo stop scatta ma non era già
  // "in osservazione" dal ciclo precedente, non chiudere subito — segna la
  // posizione e aspetta il prossimo controllo (3 min dopo). Se il prezzo
  // rientra prima della conferma, il flag si resetta e non succede nulla.
  // Esteso a tutti gli asset il 19/10 (anche crypto: vedi ETH 15/10).
  if (result === 'LOSS') {
    if (!pos._slPending) {
      pos._slPending = true;
      return null;
    }
  } else {
    pos._slPending = false;
  }

  const ageHours = (new Date() - new Date(pos.openedAt)) / 3600000;
  const { order } = getMarginOrder(pos.asset, pos.entry);

  // Timeout 7 giorni
  if (result === null && ageHours >= 168 && !SIGNAL_EXIT_STRATEGIES[pos.strategy]) {
    const priceDiff = pos.direction === 'LONG' ? price - pos.entry : pos.entry - price;
    const pnlEur = +(priceDiff / pos.entry * order).toFixed(2);
    return { result: pnlEur >= 0 ? 'WIN' : 'LOSS', closePrice: price, pnlEur, timeout: true };
  }

  if (result === null) return null;

  const priceDiff = result === 'WIN'
    ? (pos.direction === 'LONG' ? pos.tp - pos.entry : pos.entry - pos.tp)
    : (pos.direction === 'LONG' ? pos.sl - pos.entry : pos.entry - pos.sl);
  const pnlEur = +(priceDiff / pos.entry * order).toFixed(2);
  return { result, closePrice, pnlEur, timeout: false };
}

async function checkPositions() {
  // Prezzi TradingView per tutti gli asset aperti in un'unica richiesta
  await refreshTvPrices([...new Set(positions.concat(shadowPositions).map(p => p.asset))]);
  // --- Posizioni reali ---
  for (let i = positions.length - 1; i >= 0; i--) {
    const pos = positions[i];
    try {
      const price = await getCheckPrice(pos);
      if (price === null) continue;
      const out = evaluatePosition(pos, price);
      if (!out) continue;

      await dbCloseTrade(pos.dbId, out.closePrice, out.result, out.pnlEur);
      closedPositions.push(Object.assign({}, pos, {
        result: out.result, closePrice: out.closePrice,
        pnl_eur: out.pnlEur, closedAt: new Date()
      }));
      positions.splice(i, 1);

      if (out.timeout) {
        await sendTelegram(
          '⏰ <b>POSIZIONE CHIUSA — TIMEOUT 7 GIORNI</b>\n' +
          '━━━━━━━━━━━━━━━━━━\n' +
          '📊 Asset: <b>' + pos.asset + '</b>\n' +
          '📊 Direzione: ' + pos.direction + '\n' +
          '💰 Ingresso: $' + fmtAsset(pos.entry, pos.asset) + '\n' +
          '🏁 Uscita: $' + fmtAsset(out.closePrice, pos.asset) + '\n' +
          '💶 P&L: <b>' + (out.pnlEur >= 0 ? '+' : '') + '€' + out.pnlEur.toFixed(2) + '</b>\n' +
          '━━━━━━━━━━━━━━━━━━'
        );
      } else {
        await sendTelegram(buildCloseMessage(pos, out.result, out.closePrice, out.pnlEur));
      }
    } catch (e) {
      console.error('Errore check:', e.message);
    }
  }

  // --- Posizioni ombra: stesso monitoraggio, nessuna notifica Telegram ---
  for (let i = shadowPositions.length - 1; i >= 0; i--) {
    const pos = shadowPositions[i];
    try {
      const price = await getCheckPrice(pos);
      if (price === null) continue;
      const out = evaluatePosition(pos, price);
      if (!out) continue;

      await dbCloseTrade(pos.dbId, out.closePrice, out.result, out.pnlEur);
      shadowPositions.splice(i, 1);
      console.log('OMBRA chiusa:', pos.asset, pos.direction,
        '->', out.result, 'P&L simulato:', out.pnlEur);
      // Le posizioni "in prova" hanno avuto il messaggio di entrata: va
      // notificata anche la chiusura (stop, TP o timeout), altrimenti su
      // Telegram restano "aperte" senza spiegazione (NVDA STV, 25/11).
      if (pos.shadowType === 'test') {
        const lbl = STRATEGY_LABELS[pos.strategy] || 'PROVA';
        const motivo = out.timeout ? 'timeout 7 giorni'
          : out.result === 'LOSS' ? (SIGNAL_EXIT_STRATEGIES[pos.strategy] ? 'stop di emergenza' : 'stop loss')
          : 'take profit';
        const pct = ((pos.direction === 'LONG' ? out.closePrice - pos.entry : pos.entry - out.closePrice) / pos.entry * 100).toFixed(2);
        const ore = Math.round((Date.now() - new Date(pos.openedAt)) / 3600000);
        await sendTelegram('🧪 🔔 <b>' + lbl + ' — USCITA ' + pos.asset.split(':').pop() + '</b>\n' +
          'Ingresso ' + fmtAsset(pos.entry, pos.asset) + ' → uscita ' + fmtAsset(out.closePrice, pos.asset) + ' (' + (pct >= 0 ? '+' : '') + pct + '%)\n' +
          (out.result === 'WIN' ? '✅' : '❌') + ' P&L simulato: <b>' + (out.pnlEur >= 0 ? '+€' : '-€') + Math.abs(out.pnlEur).toFixed(2) + '</b> | durata ' + ore + 'h\n' +
          'Motivo: ' + motivo + '.');
      }
    } catch (e) {
      console.error('Errore check ombra:', e.message);
    }
  }
}

// === RESOCONTI AUTOMATICI ===
function checkScheduledReports() {
  const now = new Date();
  const itTime = new Date(now.toLocaleString('en-US', { timeZone: 'Europe/Rome' }));
  const h = itTime.getHours();
  const m = itTime.getMinutes();
  const d = itTime.getDate();
  const dow = itTime.getDay();
  const dayOfYear = Math.floor((itTime - new Date(itTime.getFullYear(), 0, 0)) / 86400000);

  if (h === 20 && m < 2 && lastReportDay !== dayOfYear) {
    lastReportDay = dayOfYear;
    dbGetStats().then(trades => {
      sendTelegram(buildReport('GIORNALIERO', getFiltered('day', trades)));
      console.log('Resoconto giornaliero inviato');
    });
  }

  if (dow === 1 && h === 9 && m < 2 && lastReportWeek !== dayOfYear) {
    lastReportWeek = dayOfYear;
    dbGetStats().then(trades => {
      sendTelegram(buildReport('SETTIMANALE', getFiltered('week', trades)));
      console.log('Resoconto settimanale inviato');
    });
  }

  if (d === 1 && h === 9 && m < 2 && lastReportMonth !== itTime.getMonth()) {
    lastReportMonth = itTime.getMonth();
    dbGetStats().then(trades => {
      sendTelegram(buildReport('MENSILE', getFiltered('month', trades)));
      console.log('Resoconto mensile inviato');
    });
  }
}

let pollingInFlight = false;

async function pollTelegram() {
  if (pollingInFlight) return; // evita richieste sovrapposte
  pollingInFlight = true;
  try {
    const res = await fetch('https://api.telegram.org/bot' + TELEGRAM_TOKEN +
      '/getUpdates?offset=' + (lastUpdateId + 1) + '&timeout=25' +
      '&allowed_updates=' + encodeURIComponent(JSON.stringify(['channel_post', 'message'])), {
        signal: AbortSignal.timeout(30000)
      });

    const data = await res.json();
    if (processedIds.size > 5000) processedIds.clear();
    if (!data.ok || !data.result.length) return;
    
    for (const update of data.result) {
      lastUpdateId = update.update_id;
      if (processedIds.has(update.update_id)) continue;
      processedIds.add(update.update_id);
      let message = update.channel_post;
      let replyChat = null; // null = canale dei segnali
      if (!message && update.message && update.message.chat && update.message.chat.type === 'private') {
        // Comando dalla chat privata col bot (dove compare il menu "/")
        message = update.message;
        if (!message.text || !message.from) continue;
        if (!(await isChannelAdmin(message.from.id))) {
          await sendTelegram('⛔ Bot privato.', message.chat.id);
          continue;
        }
        replyChat = message.chat.id;
      }
      if (!message || !message.text) continue;
      // "/stats@NomeBot" (scelto dal menu nei gruppi) → "/stats"
      let text = message.text.trim().toLowerCase().replace(/^(\/[a-z_]+)@\w+/, '$1');
      // Solo la prima parola del comando ("/aperte ora" → "/aperte"), tranne "/chiudi tutto"
      if (text.startsWith('/') && text !== '/chiudi tutto') text = text.split(/\s+/)[0];
      let reply = null;
      const helpText = '🤖 <b>COMANDI</b>\n━━━━━━━━━━━━━━━━━━\n' +
        BOT_COMMANDS.filter(c => c.command !== 'help')
          .map(c => '/' + c.command + ' — ' + c.description).join('\n') +
        '\n━━━━━━━━━━━━━━━━━━\nTocca il pulsante Menu o scrivi / per aprire il menu.';

      if (text === '/help' || text === '/start') {
        reply = helpText;

      } else if (text === '/giorno' || text === '/settimana' || text === '/mese' || text === '/anno') {
        const trades = await dbGetStats();
        const type = text === '/giorno' ? 'day' : text === '/settimana' ? 'week' : text === '/mese' ? 'month' : 'year';
        const label = text === '/giorno' ? 'GIORNALIERO' : text === '/settimana' ? 'SETTIMANALE' : text === '/mese' ? 'MENSILE' : 'ANNUALE';
        reply = buildReport(label, getFiltered(type, trades));

      } else if (text === '/aperte') {
        reply = buildOpenPositions();

      } else if (text === '/chiudi tutto') {
        positions = [];
        shadowPositions = [];
        reply = '🗑 <b>Posizioni cancellate dalla memoria (reali e ombra).</b>\nNota: i trade restano registrati su Supabase.';

      } else if (text === '/slmin') {
        let msg = '⚙️ <b>SL MINIMI CONFIGURATI</b>\n━━━━━━━━━━━━━━━━━━\n';
        const shown = new Set();
        for (const [k, v] of Object.entries(minSlMap)) {
          if (k === 'DEFAULT') continue;
          const short = k.split(':').pop();
          if (shown.has(short)) continue;
          shown.add(short);
          msg += '• ' + short + ': <b>' + (v * 100).toFixed(2) + '%</b>\n';
        }
        msg += '━━━━━━━━━━━━━━━━━━';
        reply = msg;

      } else if (text === '/prezzi') {
        let msg = '💹 <b>FONTI PREZZI</b>\n━━━━━━━━━━━━━━━━━━\n';
        msg += 'Finnhub: ' + (FINNHUB_KEY ? 'ATTIVO ✅' : 'NON configurato ❌') + '\n';
        msg += '━━━━━━━━━━━━━━━━━━\n';
        const shown = new Set();
        for (const [k, v] of Object.entries(proxyMap)) {
          const short = k.split(':').pop();
          if (shown.has(v)) continue;
          shown.add(v);
          const p = await getFinnhubPrice(v);
          msg += '• ' + v + ': ' + (p !== null ? '$' + p : 'non disponibile') + '\n';
        }
        msg += '━━━━━━━━━━━━━━━━━━\nProxy ETF per futures e indici.';
        reply = msg;

       } else if (text === '/filtro') {
        reply = '📐 <b>FILTRO EMA TREND 150/250</b>\n' +
          '━━━━━━━━━━━━━━━━━━\n' +
          'Stato: <b>' + (TREND_FILTER_ENABLED ? 'ATTIVO ✅' : 'DISATTIVO ❌') + '</b>\n' +
          'Regola: LONG solo se EMA150 > EMA250\n' +
          '        SHORT solo se EMA150 < EMA250\n' +
          'Filtrate aperte ora: ' + shadowPositions.filter(p => !NON_MAIN_SHADOW.has(p.shadowType)).length + '\n' +
          '━━━━━━━━━━━━━━━━━━\n' +
          'I segnali filtrati vengono tracciati in silenzio.\n' +
          'Usa /stats per il confronto con e senza filtro.';

      } else if (text === '/filtrati') {
        const trades = await dbGetStats();
        // Solo filtrati dal trend EMA e doppioni: le strategie in prova sono in /prova
        const shadow = Array.isArray(trades) ? trades.filter(t => t.filtered === true && !NON_MAIN_SHADOW.has(t.shadow_type)) : [];
        const chiusi = shadow.filter(t => t.result !== null);
        if (shadow.length === 0) {
          reply = '🚫 <b>SEGNALI FILTRATI</b>\n━━━━━━━━━━━━━━━━━━\nNessun segnale filtrato finora.';
        } else {
          let msg = '🚫 <b>SEGNALI FILTRATI (' + shadow.length + ')</b>\n';
          msg += 'Conclusi: ' + chiusi.length + ' | Aperti: ' + (shadow.length - chiusi.length) + '\n';
          msg += '━━━━━━━━━━━━━━━━━━\n';
          shadow.slice(0, 12).forEach(t => {
            const esito = t.result === 'WIN' ? '✅ WIN' : t.result === 'LOSS' ? '❌ LOSS' : '⏳ aperto';
            const pnl = t.result !== null
              ? ' (' + (parseFloat(t.pnl_eur) >= 0 ? '+' : '') + '€' + parseFloat(t.pnl_eur).toFixed(2) + ')'
              : '';
            const ora = new Date(t.opened_at).toLocaleString('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
            msg += '• ' + t.asset.split(':').pop() + ' ' + t.direction + ' — ' + esito + pnl + ' — ' + ora + (t.shadow_type === 'duplicate' ? ' ⏸' : '') + '\n';
          });
          if (shadow.length > 12) msg += '... e altri ' + (shadow.length - 12) + '\n';
          msg += '━━━━━━━━━━━━━━━━━━\nUsa /stats per il verdetto sul filtro.';
          reply = msg;
        }

      } else if (text === '/testreport') {
        const now2 = new Date();
        const itTime = new Date(now2.toLocaleString('en-US', { timeZone: 'Europe/Rome' }));
        reply = '🔧 <b>TEST SCHEDULER</b>\n' +
          '━━━━━━━━━━━━━━━━━━\n' +
          'Ora server UTC: ' + now2.toISOString() + '\n' +
          'Ora italiana: ' + itTime.toLocaleString('it-IT') + '\n' +
          'Ore: ' + itTime.getHours() + ' | Minuti: ' + itTime.getMinutes() + '\n' +
          'Giorno settimana: ' + itTime.getDay() + '\n' +
          'lastReportDay: ' + lastReportDay + '\n' +
          'Posizioni reali: ' + positions.length + ' | Ombra: ' + shadowPositions.length + '\n' +
          '━━━━━━━━━━━━━━━━━━';

      } else if (text === '/prova') {
        reply = buildTestMessage(await dbGetStats());

      } else if (text === '/riordina_stv') {
        reply = (await cleanupStvOpen(true)) || 'Nessuna posizione STV da riordinare.';

      } else if (text === '/stats') {
        const trades = await dbGetStats();
        reply = await buildStatsMessage(trades);

      } else if (text.startsWith('/')) {
        // Comando non riconosciuto → elenco comandi
        reply = helpText;
      }

      if (reply) {
        console.log('Invio risposta a:', text, 'update_id:', update.update_id);
        await sendTelegram(reply, replyChat);
      }
    }
  } catch (e) {
    console.error('Errore polling:', e.message, e.cause ? JSON.stringify(e.cause) : '');
  } finally {
    pollingInFlight = false;
  }
}
// Logica di un segnale (entrata o uscita). Ritorna { status, json }.
async function handleSignal(body, rawText, ctx = {}) {
  const reply = (status, json) => ({ status, json });
    const { asset, direction, entry, sl, tp, trend } = body;
    const strategy = (body.strategy || 'TEMA').toString().toUpperCase();
    console.log('Webhook ricevuto:', JSON.stringify(body),
      '| content-type:', ctx.contentType || '-');

    if (!asset || !direction || !entry) {
      console.log('Payload vuoto o incompleto — ignorato');
      logSignal({
        asset: asset || 'SCONOSCIUTO',
        // per i payload illeggibili salviamo l'inizio del testo grezzo, per capire da quale alert arrivano
        raw_direction: direction || (rawText ? 'RAW: ' + rawText.slice(0, 200) : null),
        entry: entry ? parseFloat(entry) : null,
        outcome: 'rejected_invalid_payload'
      });
      return reply(400, { error: 'Parametri mancanti' });
    }

    let assetUp = asset.toUpperCase().replace(/_DLY$/, '');
    if (assetUp === 'US500') assetUp = 'PEPPERSTONE:US500';
    if (assetUp === 'US100') assetUp = 'FOREXCOM:NAS100';

    const dir = direction.toUpperCase();
    const entryNum = roundPrice(parseFloat(entry), assetUp);
    if (!isFinite(entryNum) || entryNum <= 0) {
      logSignal({ asset: assetUp, raw_direction: dir, entry: null, outcome: 'rejected_entry_non_valido' });
      return reply(400, { error: 'Prezzo di entrata non valido: ' + entry });
    }
    const trendRaw = (trend !== undefined && trend !== null) ? parseFloat(trend) : null;

    // === Strategia RSI2 (Connors): uscita su segnale ===
    const sxs = SIGNAL_EXIT_STRATEGIES[strategy];
    const stratLabel = STRATEGY_LABELS[strategy] || strategy;
    if (sxs && dir === 'EXIT') {
      const toClose = positions.concat(shadowPositions)
        .filter(p => p.strategy === strategy &&
          (p.asset === assetUp || (isStockAsset(assetUp) && stockKey(p.asset) === stockKey(assetUp))));
      const sl_ = strategy.toLowerCase();
      logSignal({ asset: assetUp, raw_direction: 'EXIT ' + strategy, entry: entryNum, trend_raw: trendRaw,
        outcome: toClose.length ? 'exit_' + sl_ : 'exit_' + sl_ + '_nessuna_posizione' });
      for (const pos of toClose) {
        const { order } = getMarginOrder(pos.asset, pos.entry);
        const diff = pos.direction === 'LONG' ? entryNum - pos.entry : pos.entry - entryNum;
        const pnlEur = +(diff / pos.entry * order).toFixed(2);
        const result = pnlEur >= 0 ? 'WIN' : 'LOSS';
        await dbCloseTrade(pos.dbId, entryNum, result, pnlEur);
        const ri = positions.indexOf(pos); if (ri >= 0) positions.splice(ri, 1);
        const si = shadowPositions.indexOf(pos); if (si >= 0) shadowPositions.splice(si, 1);
        const ore = Math.round((Date.now() - new Date(pos.openedAt)) / 3600000);
        const pct = (diff / pos.entry * 100).toFixed(2);
        // Le ombre STV escluse (trend/tetto) si chiudono in silenzio
        if (pos.shadowType === 'trend' || pos.shadowType === 'cap') continue;
        await sendTelegram((pos.shadowType ? '🧪 ' : '') + '🔔 <b>' + stratLabel + ' — USCITA ' + assetUp.split(':').pop() + '</b>\n' +
          'Ingresso ' + fmtAsset(pos.entry, assetUp) + ' → uscita ' + fmtAsset(entryNum, assetUp) + ' (' + (diff >= 0 ? '+' : '') + pct + '%)\n' +
          (result === 'WIN' ? '✅' : '❌') + ' P&L' + (pos.shadowType ? ' simulato' : '') + ': <b>' + (pnlEur >= 0 ? '+€' : '-€') + Math.abs(pnlEur).toFixed(2) + '</b> | durata ' + ore + 'h\n' +
          'Motivo: ' + sxs.exitReason);
      }
      return reply(200, { ok: true, exit: true, closed: toClose.length });
    }

    if (dir === 'EXIT') {
      logSignal({ asset: assetUp, raw_direction: 'EXIT ' + strategy, entry: entryNum, outcome: 'rejected_exit_strategia_sconosciuta' });
      return reply(400, { error: 'EXIT non gestito per la strategia ' + strategy });
    }

    // Doppione solo se c'è già una posizione REALE sull'asset (della stessa
    // strategia): le ombra servono solo per le statistiche.
    const conflictingPos = positions.find(p => p.asset === assetUp && (p.strategy || 'TEMA') === strategy) ||
      (SHADOW_ONLY_STRATEGIES.has(strategy)
        ? shadowPositions.find(p => p.asset === assetUp && p.strategy === strategy && p.shadowType === 'test')
        : undefined);
    if (conflictingPos) {
      console.log('Doppione → tracciato in ombra (posizione già aperta su:', assetUp + ')');
      logSignal({
        asset: assetUp, raw_direction: dir, entry: entryNum,
        sl_raw: sl !== undefined ? parseFloat(sl) : null,
        tp_raw: tp !== undefined ? parseFloat(tp) : null,
        trend_raw: trendRaw,
        outcome: 'ignored_duplicate',
        conflicting_direction: conflictingPos.direction,
        conflicting_entry: conflictingPos.entry,
        conflicting_sl: conflictingPos.sl,
        conflicting_tp: conflictingPos.tp,
        conflicting_opened_at: conflictingPos.openedAt,
        conflicting_trade_id: conflictingPos.dbId || null
      });
    }
    const isDuplicate = !!conflictingPos;
    const conflictInfo = isDuplicate ? {
      direction: conflictingPos.direction, entry: conflictingPos.entry,
      openedAt: conflictingPos.openedAt,
      isShadow: shadowPositions.includes(conflictingPos)
    } : null;

    const lv = sxs
      ? calcLevels(entryNum, dir, assetUp,
          dir === 'LONG' ? entryNum * (1 - sxs.sl) : entryNum * (1 + sxs.sl),
          dir === 'LONG' ? entryNum * 10 : entryNum / 10)
      : calcLevels(entryNum, dir, assetUp, sl, tp);
    const finalDir = lv.correctedDirection;

    const slRatio = lv.sl / entryNum;
    if (slRatio < 0.5 || slRatio > 1.5) {
      console.log('Segnale rifiutato — SL anomalo:', lv.sl, 'entry:', entryNum, 'asset:', assetUp);
      logSignal({
        asset: assetUp, raw_direction: dir, entry: entryNum,
        sl_raw: sl !== undefined ? parseFloat(sl) : null,
        tp_raw: tp !== undefined ? parseFloat(tp) : null,
        trend_raw: trendRaw,
        outcome: 'rejected_sl_anomalo'
      });
      return reply(200, { ok: false, skipped: true, reason: 'SL anomalo: ' + lv.sl });
    }

    const trendValue = trendRaw;
    let isFiltered = false;

    if (!sxs && TREND_FILTER_ENABLED && trendValue !== null && !isNaN(trendValue) && trendValue !== 0) {
      const trendRialzista = trendValue > 0;
      const controTrend = (finalDir === 'LONG' && !trendRialzista) ||
                          (finalDir === 'SHORT' && trendRialzista);
      if (controTrend) {
        isFiltered = true;
        console.log('Segnale FILTRATO da EMA Trend:', assetUp, finalDir,
          '| trend:', trendRialzista ? 'RIALZISTA' : 'RIBASSISTA');
      }
    }

    if (isDuplicate) isFiltered = true;  // doppione → sempre ombra

    // Supertrend V: filtro trend EMA50/EMA200 sul 4h e tetto di posizioni
    let stvExcluded = null;  // 'trend' | 'cap'
    let stvTrendUsed = null;
    if (strategy === 'STV' && finalDir === 'LONG' && !isDuplicate) {
      if (STV_TREND_FILTER) {
        // Dal 04/12 gli alert mandano "t50": 1/-1 (EMA50 vs EMA200 sul 4h,
        // calcolato da TradingView). Yahoo resta solo come ripiego.
        const t50 = parseFloat(body.t50);
        stvTrendUsed = (t50 === 1 || t50 === -1) ? t50
          : (trendValue !== null && !isNaN(trendValue) && trendValue < 0) ? -1
          : await stvTrend(assetUp);
        if (stvTrendUsed === -1) stvExcluded = 'trend';
      }
      if (!stvExcluded) {
        const openStv = positions.concat(shadowPositions)
          .filter(p => p.strategy === 'STV' && (!p.shadowType || p.shadowType === 'test')).length;
        if (openStv >= STV_MAX_OPEN) stvExcluded = 'cap';
      }
      if (stvExcluded) {
        isFiltered = true;
        console.log('STV escluso (' + stvExcluded + '):', assetUp);
      }
    }

    // Notizie USA ad alto impatto vicine → ombra 'news' (solo strategia TEMA)
    let newsHit = null;
    if (!sxs && !isFiltered && NEWS_FILTER_ENABLED) {
      newsHit = newsNear(Date.now());
      if (newsHit) {
        isFiltered = true;
        console.log('Segnale vicino a notizia USA → ombra news:', assetUp, finalDir, newsHit.titles.join(', '));
      }
    }

    // TEMA 1h di confronto: tiene solo i segnali che sarebbero trade reali.
    // Contro trend, doppioni e vicini a notizie vengono ignorati (niente ombra),
    // così non sporcano le statistiche del filtro EMA e dei doppioni del 2h.
    if (SHADOW_ONLY_STRATEGIES.has(strategy) && isFiltered) {
      const why = isDuplicate ? 'prova già aperta' : newsHit ? 'notizia USA' : 'contro-trend EMA';
      console.log(strategy + ' ignorato (' + why + '):', assetUp, finalDir);
      logSignal({ asset: assetUp, raw_direction: finalDir, entry: entryNum, outcome: 'ignored_' + strategy.toLowerCase() });
      return reply(200, { ok: true, skipped: true, ignored: true, reason: why });
    }

    // Asset in prova: il segnale sarebbe un trade reale → ombra 'test'
    const isTest = !isFiltered && (SHADOW_ONLY_ASSETS.has(assetUp) || !!(sxs && sxs.shadowOnly) || SHADOW_ONLY_STRATEGIES.has(strategy));
    if (isTest) {
      isFiltered = true;
      console.log('Asset in prova (solo ombra):', assetUp, finalDir);
    }

    let proxyRatio = null;
    if (proxyMap[assetUp] && FINNHUB_KEY) {
      const proxyPrice = await getFinnhubPrice(proxyMap[assetUp]);
      if (proxyPrice && proxyPrice > 0) {
        proxyRatio = entryNum / proxyPrice;
        console.log('Proxy calibrato:', assetUp, '=', proxyMap[assetUp],
          'x', proxyRatio.toFixed(4), '| entry:', entryNum, '| ETF:', proxyPrice);
      }
    }

    // Calibrazione base future-cash: per gli asset controllati su un future
    // Yahoo (GC=F, CL=F, ...) salviamo il rapporto entry/prezzo future al
    // momento dell'apertura. Nei controlli SL/TP il prezzo del future viene
    // moltiplicato per questo rapporto, così si confronta il CASH stimato con
    // livelli calcolati sul cash, invece di un future che può stare stabilmente
    // decine di punti sopra/sotto (contango/backwardation).
    let basisRatio = null;
    if (FUTURES_SL_CONFIRM_ASSETS.has(assetUp)) {
      const futPrice = await fetchYahooFresh(getYahooSymbol(assetUp));
      if (futPrice && futPrice > 0) {
        const r = entryNum / futPrice;
        if (r > 0.9 && r < 1.1) {
          basisRatio = r;
          lastBasisRatio[assetUp] = { r, at: Date.now() };
          console.log('Base future calibrata:', assetUp, '| entry:', entryNum,
            '| future:', futPrice, '| ratio:', r.toFixed(5));
        } else {
          console.warn('Ratio base anomalo, ignorato:', assetUp, r);
        }
      }
      if (basisRatio === null) {
        const fb = await getFallbackBasisRatio(assetUp);
        if (fb) {
          basisRatio = fb.r;
          console.warn('Yahoo non disponibile: uso basis_ratio di riserva per', assetUp,
            fb.r.toFixed(5), '(' + fb.src + ')');
        } else {
          console.warn('ATTENZIONE: nessun basis_ratio per', assetUp, '— SL/TP confrontati sul future grezzo');
        }
      }
    }

    const pos = {
      asset: assetUp, direction: finalDir, entry: entryNum,
      sl: lv.sl, tp: lv.tp, openedAt: new Date(), trend: stvTrendUsed !== null ? stvTrendUsed : trendValue,
      proxyRatio: proxyRatio, basisRatio: basisRatio,
      shadowType: isDuplicate ? 'duplicate' : stvExcluded ? stvExcluded : newsHit ? 'news' : isTest ? 'test' : (isFiltered ? 'ema' : null),
      strategy: KNOWN_STRATEGIES.has(strategy) ? strategy : 'TEMA'
    };

    const dbId = await dbInsertTrade(pos, lv, isFiltered);
    pos.dbId = dbId;

    if (!isDuplicate) logSignal({
      asset: assetUp, raw_direction: dir, entry: entryNum,
      sl_raw: sl !== undefined ? parseFloat(sl) : null,
      tp_raw: tp !== undefined ? parseFloat(tp) : null,
      trend_raw: trendRaw,
      outcome: stvExcluded ? 'shadow_stv_' + stvExcluded : newsHit ? 'shadow_news' : isTest ? 'shadow_test' : isFiltered ? 'filtered_ema' : 'executed'
    });

    if (isFiltered) {
      shadowPositions.push(pos);
      // Gli STV esclusi (trend/tetto) finiscono nel riepilogo del gruppo di segnali
      if (stvExcluded) return reply(200, { ok: true, skipped: true, shadow: true, stvExcluded });
      if (newsHit) {
        const fmt = (n) => fmtAsset(n, assetUp);
        const ora = new Date(newsHit.t).toLocaleString('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
        await sendTelegram('📰 <b>Segnale in ombra (notizia USA) — ' + assetUp.split(':').pop() + ' ' + finalDir + '</b>\n' +
          'Notizia: ' + newsHit.titles.join(', ') + ' — ' + ora + '\n' +
          'Entry ' + fmt(entryNum) + ' | SL ' + fmt(lv.sl) + ' | TP ' + fmt(lv.tp) + '\n' +
          (SHADOW_ONLY_ASSETS.has(assetUp) ? 'Asset in prova. ' : '') +
          'Filtro notizie in prova: nessun trade, tracciato per vedere se conviene.');
        return reply(200, { ok: true, skipped: true, shadow: true, reason: 'notizia USA' });
      }
      await sendTelegram(strategy === 'TREND'
        ? buildTrendEntryMessage(assetUp, finalDir, entryNum, lv, isTest)
        : strategy === 'STV'
        ? buildStvEntryMessage(assetUp, finalDir, entryNum, lv, isTest, ctx.note)
        : strategy === 'RSI2'
        ? buildRsi2EntryMessage(assetUp, finalDir, entryNum, lv, isTest)
        : (strategy === 'D3' || strategy === 'CTREND')
        ? buildSignalExitEntryMessage(strategy, assetUp, finalDir, entryNum, lv, isTest)
        : (strategy === 'TEMA1H' ? '⏱ <b>TEMA 1h (confronto con il 2h)</b>\n' : '') +
          buildShadowMessage(assetUp, finalDir, entryNum, lv, trendValue, conflictInfo, isTest));
      return reply(200, { ok: true, skipped: true, shadow: true,
        reason: isDuplicate ? 'posizione già aperta' : isTest ? 'asset in prova' : 'contro-trend EMA' });
    }

    const stats = await getWinRates(assetUp);
    positions.push(pos);
    await sendTelegram(strategy === 'TREND'
      ? buildTrendEntryMessage(assetUp, finalDir, entryNum, lv, false)
      : strategy === 'STV'
      ? buildStvEntryMessage(assetUp, finalDir, entryNum, lv, false, ctx.note)
      : strategy === 'RSI2'
      ? buildRsi2EntryMessage(assetUp, finalDir, entryNum, lv, false)
      : (strategy === 'D3' || strategy === 'CTREND')
      ? buildSignalExitEntryMessage(strategy, assetUp, finalDir, entryNum, lv, false)
      : buildEntryMessage(assetUp, finalDir, entryNum, lv, stats, trendValue));
    return reply(200, { ok: true });

}

// === Riordino una tantum delle posizioni STV aperte (03/12/2026) ===
// Prima del filtro trend e del tetto la prova aveva 45 posizioni STV aperte.
// Applica le regole nuove a quelle già aperte: contro trend (EMA50 < EMA200
// adesso) → ombra 'trend'; delle restanti tiene le 10 con più stelle, le
// altre → ombra 'cap'. Parte da sola all'avvio solo se le posizioni STV in
// prova sono più del tetto; si può lanciare a mano con /riordina_stv.
async function dbSetShadowType(dbId, shadowType) {
  if (!dbId) return false;
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/trades?id=eq.' + dbId, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY
      },
      body: JSON.stringify({ shadow_type: shadowType })
    });
    return res.ok !== false;
  } catch (e) {
    console.error('Errore Supabase shadow_type:', e.message);
    return false;
  }
}
let stvCleanupRunning = false;
// Riordino completo una tantum: oltre a quella data parte solo se le
// posizioni STV in prova superano il tetto (o a mano con /riordina_stv).
const STV_FULL_REORDER_DATE = 'fatto il 2026-12-04';
async function cleanupStvOpen(force) {
  if (stvCleanupRunning) return 'Riordino già in corso.';
  const realStv = positions.filter(p => p.strategy === 'STV').length;
  const slots = Math.max(0, STV_MAX_OPEN - realStv);
  const testOpen = shadowPositions.filter(p => p.strategy === 'STV' && p.shadowType === 'test');
  if (!force && testOpen.length <= slots) return null;
  // Candidate: in prova e "oltre il tetto" (un posto può liberarsi se una in
  // prova risulta contro trend). Le 'trend' restano dove sono.
  const open = shadowPositions.filter(p => p.strategy === 'STV' && (p.shadowType === 'test' || p.shadowType === 'cap'));
  stvCleanupRunning = true;
  try {
    const toTrend = [], keep = [];
    let unknown = 0;
    for (const p of open) {
      let tv = STV_TREND_FILTER ? stvTrendSnapshot(p.asset) : null;
      if (STV_TREND_FILTER && tv === null) tv = await stvTrend(p.asset);
      if (tv === null) unknown++;
      if (tv === -1) toTrend.push(p); else keep.push(p);
      if (STV_TREND_FILTER && !stvTrendSnapshot(p.asset)) await new Promise(r => setTimeout(r, 800));
    }
    keep.sort((a, b) => {
      const sa = stvScore(a.asset), sb = stvScore(b.asset);
      return (sb.stars - sa.stars) || (sb.minPf - sa.minPf);
    });
    const kept = keep.slice(0, slots), toCap = keep.slice(slots);
    const before = {};
    for (const p of open) before[p.dbId] = p.shadowType;
    for (const [list, typ] of [[toTrend, 'trend'], [toCap, 'cap'], [kept, 'test']]) {
      for (const p of list) {
        if (p.shadowType === typ) continue;
        p.shadowType = typ;
        await dbSetShadowType(p.dbId, typ);
      }
    }
    const tk = (p) => p.asset.split(':').pop() + ' ' + stvStarsText(p.asset);
    const changed = open.filter(p => before[p.dbId] !== p.shadowType).length;
    const msg = '🧹 <b>SUPERTREND V — riordino posizioni aperte</b>\n' +
      'Controllate: ' + open.length + ' (in prova + oltre il tetto) | cambiate: ' + changed + '\n' +
      '✅ In prova (' + kept.length + '/' + STV_MAX_OPEN + '): ' + (kept.map(tk).join(', ') || '—') + '\n' +
      (toTrend.length ? '🚫 Contro trend (EMA50 &lt; EMA200): ' + toTrend.map(p => p.asset.split(':').pop()).join(', ') + '\n' : '') +
      (toCap.length ? '⏸ Oltre il tetto: ' + toCap.length + '\n' : '') +
      (unknown ? '⚠️ Trend non disponibile (Yahoo) per ' + unknown + ' titoli: trattati come a favore.\n' : '') +
      'Le escluse restano tracciate in ombra (blocchi a parte in /prova).';
    console.log('Riordino STV: in prova', kept.length, '| trend', toTrend.length, '| tetto', toCap.length, '| trend n.d.', unknown);
    return msg;
  } finally {
    stvCleanupRunning = false;
  }
}

// === Coda Supertrend V ===
// Alla chiusura di ogni candela 4h arrivano molti segnali insieme: li si
// raccoglie per STV_BATCH_MS e si processano dal voto più alto, così i posti
// del tetto (STV_MAX_OPEN) vanno ai titoli con più stelle.
let stvQueue = [];
let stvTimer = null;
function stvStarsText(asset) {
  const s = stvScore(asset).stars;
  return s ? '★'.repeat(s) : 'n.d.';
}
async function flushStvQueue() {
  const batch = stvQueue;
  stvQueue = [];
  stvTimer = null;
  const seen = new Set();
  const items = [];
  for (const it of batch) {
    const k = stockKey(String(it.body.asset).toUpperCase().replace(/_DLY$/, ''));
    if (seen.has(k)) continue;
    seen.add(k);
    items.push(it);
  }
  items.sort((a, b) => {
    const sa = stvScore(a.body.asset), sb = stvScore(b.body.asset);
    return (sb.stars - sa.stars) || (sb.minPf - sa.minPf);
  });
  const rep = { ok: [], trend: [], cap: [] };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const tk = String(it.body.asset).split(':').pop().replace(/_DLY$/, '');
    try {
      const r = await handleSignal(it.body, it.rawText, {
        contentType: it.contentType,
        note: items.length > 1 ? 'Priorità: ' + (i + 1) + '° su ' + items.length + ' segnali arrivati insieme.' : null
      });
      const ex = r.json && r.json.stvExcluded;
      if (ex === 'trend') rep.trend.push(tk);
      else if (ex === 'cap') rep.cap.push(tk + ' ' + stvStarsText(it.body.asset));
      else if (r.json && r.json.ok) rep.ok.push(tk);
    } catch (e) {
      console.error('Errore segnale STV in coda:', tk, e.message);
    }
  }
  console.log('Coda STV processata:', items.length, 'segnali | entrati:', rep.ok.length,
    '| contro trend:', rep.trend.length, '| oltre tetto:', rep.cap.length);
  if (rep.trend.length || rep.cap.length) {
    const openStv = positions.concat(shadowPositions)
      .filter(p => p.strategy === 'STV' && (!p.shadowType || p.shadowType === 'test')).length;
    let msg = '📋 <b>SUPERTREND V — riepilogo segnali</b>\n' +
      'Arrivati: ' + items.length + ' | entrati: ' + rep.ok.length +
      ' | posizioni aperte: ' + openStv + '/' + STV_MAX_OPEN + '\n';
    if (rep.trend.length) msg += '🚫 Contro trend (EMA50 &lt; EMA200): ' + rep.trend.join(', ') + '\n';
    if (rep.cap.length) msg += '⏸ Oltre il tetto di ' + STV_MAX_OPEN + ' posizioni: ' + rep.cap.join(', ') + '\n';
    msg += 'Gli esclusi sono tracciati in ombra, fuori dalle statistiche della prova.';
    await sendTelegram(msg);
  }
}

app.post('/webhook', async (req, res) => {
  try {
    let body = req.body;
    let rawText = null;
    if (typeof body === 'string') {
      rawText = body;
      try {
        // Ripara i placeholder TradingView non numerici più comuni
        const fixed = body
          .replace(/:\s*NaN\b/g, ':null')
          .replace(/:\s*(?=[,}])/g, ':null');
        body = JSON.parse(fixed);
        console.log('Webhook text/plain riparato:', rawText);
      } catch (e) {
        console.warn('Webhook text/plain NON interpretabile:', rawText);
        body = {};
      }
    }
    body = body || {};
    const strategyName = (body.strategy || 'TEMA').toString().toUpperCase();
    const dirName = (body.direction || '').toString().toUpperCase();
    if (strategyName === 'STV' && dirName && dirName !== 'EXIT' && body.asset && body.entry) {
      console.log('Webhook STV in coda:', JSON.stringify(body));
      stvQueue.push({ body, rawText, contentType: req.headers['content-type'] });
      if (!stvTimer) stvTimer = setTimeout(() => { flushStvQueue().catch(e => console.error('Errore coda STV:', e.message)); }, STV_BATCH_MS);
      return res.json({ ok: true, queued: true });
    }
    const r = await handleSignal(body, rawText, { contentType: req.headers['content-type'] });
    return res.status(r.status || 200).json(r.json);
  } catch (e) {
    console.error('Errore webhook:', e.message);
    res.status(500).json({ error: e.message });
  }
});


app.get('/', (req, res) => res.send('Bot attivo ✅'));
// Stato sintetico per controlli esterni (nessun dato sensibile): versione
// del codice e conteggio delle posizioni aperte per tipo.
const BOT_VERSION = '2026-12-10 GOLD 1h in prova (TEMA1H)';
app.get('/health', (req, res) => {
  const count = (arr, f) => arr.filter(f).length;
  const stv = shadowPositions.concat(positions).filter(p => p.strategy === 'STV');
  res.json({
    version: BOT_VERSION,
    startedAt: BOT_STARTED_AT,
    real: positions.length,
    shadow: shadowPositions.length,
    stv: {
      real: count(positions, p => p.strategy === 'STV'),
      test: count(stv, p => p.shadowType === 'test'),
      trend: count(stv, p => p.shadowType === 'trend'),
      cap: count(stv, p => p.shadowType === 'cap')
    },
    stvQueue: stvQueue.length,
    stvCleanupRunning,
    stvTrendStats,
    tvPriceStats,
    tvPricesCached: Object.keys(priceCache).filter(k => k.startsWith('TV_')).length,
    news: { events: newsEvents.length, fetchedAt: newsFetchedAt ? new Date(newsFetchedAt).toISOString() : null, lastErr: newsLastErr, next: newsEvents.filter(e => e.t > Date.now()).slice(0, 3).map(e => new Date(e.t).toISOString() + ' ' + e.title) }
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log('Server avviato porta ' + PORT);
  
    console.log('Filtro EMA Trend:', TREND_FILTER_ENABLED ? 'ATTIVO' : 'DISATTIVO');
  console.log('Finnhub:', FINNHUB_KEY ? 'configurato' : 'NON configurato');
  await fetch('https://api.telegram.org/bot' + TELEGRAM_TOKEN + '/deleteWebhook');
  console.log('Webhook rimosso, polling attivo');
  await setBotCommands();
  setInterval(checkPositions, 3 * 60 * 1000);
  setInterval(pollTelegram, 3000);
  setInterval(checkScheduledReports, 60 * 1000);
  setInterval(pingSupabase, 60 * 60 * 1000);
  pingSupabase();
  await reloadOpenPositions();
  refreshNewsCalendar();
  // ogni 3 ore; se il calendario è vuoto (errore), riprova ogni 20 minuti
  setInterval(() => {
    if (!newsFetchedAt || Date.now() - newsFetchedAt > 3 * 60 * 60 * 1000) refreshNewsCalendar();
  }, 20 * 60 * 1000);
  // Applica tetto e filtro trend alle posizioni STV aperte prima del 03/12
  cleanupStvOpen(new Date().toISOString().slice(0, 10) === STV_FULL_REORDER_DATE).then(m => m && sendTelegram(m)).catch(e => console.error('Errore riordino STV:', e.message));
});
