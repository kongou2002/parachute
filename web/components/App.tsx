"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton, useWalletModal } from "@solana/wallet-adapter-react-ui";
import { Transaction, type TransactionInstruction } from "@solana/web3.js";
import { api, type Activity, type ActivityEvent, type CoverRow, type PriceStatus, type VenuePosition } from "@/lib/api";
import {
  ADDR,
  DIRECTION_ABOVE,
  DIRECTION_BELOW,
  MAX_PRICE_AGE_SECS,
  USDC,
  ata,
  buyCoverIx,
  depositIx,
  explainError,
  faucetIx,
  loadVault,
  tokenBalance,
  withdrawIx,
  feeBpsForVolume,
  traderVolume,
  FEE_TIER_1,
  FEE_TIER_2,
  type VaultState,
} from "@/lib/program";
import { liquidationPrice, touchProbability, yesPrice } from "@/lib/pricing";
import { T, type Lang } from "@/lib/i18n";
import { Markets, type Market } from "./Markets";
import { Monogram } from "./Monogram";
import { ImportPosition } from "./ImportPosition";

type Tab = "protect" | "markets" | "covers" | "earn";
const TABS: Tab[] = ["protect", "markets", "covers", "earn"];
type Toast = { id: number; title: string; body: string; kind?: "g" | "b"; sig?: string };

const DURATIONS = [
  { secs: 3_600, label: "1h" },
  { secs: 86_400, label: "24h" },
  { secs: 604_800, label: "7d" },
];

const usd = (n: number, d = 2) =>
  (n < 0 ? "−$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const fromMicro = (v: bigint | number) => Number(v) / USDC;
const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL ?? "https://api.devnet.solana.com";
const CLUSTER = /127\.0\.0\.1|localhost/.test(RPC_URL) ? "Localnet" : /devnet/.test(RPC_URL) ? "Devnet" : "Mainnet";
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

export function App() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const { setVisible: openWallet } = useWalletModal();
  const [lang, setLang] = useState<Lang>("en");
  const t = T[lang];
  const [tab, setTab] = useState<Tab>("protect");
  const [now, setNow] = useState(0);
  const [vault, setVault] = useState<VaultState | null>(null);
  const [vaultMissing, setVaultMissing] = useState(false);
  const [priceStatus, setPriceStatus] = useState<PriceStatus | null>(null);
  const [apiDown, setApiDown] = useState(false);
  const [covers, setCovers] = useState<CoverRow[]>([]);
  const [usdcBal, setUsdcBal] = useState(0n);
  const [shareBal, setShareBal] = useState(0n);
  const [volume, setVolume] = useState(0);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  // Position form.
  const [side, setSide] = useState<"long" | "short">("long");
  const [entryInput, setEntryInput] = useState("");
  const [lev, setLev] = useState(10);
  const [margin, setMargin] = useState("1000");
  const [liqInput, setLiqInput] = useState("");
  const [covPct, setCovPct] = useState(100);
  const [duration, setDuration] = useState(86_400);
  const [depositAmt, setDepositAmt] = useState("1000");
  const [demoMode, setDemoMode] = useState(false);

  const toast = useCallback((x: Omit<Toast, "id">) => {
    const id = Math.random();
    setToasts((ts) => [...ts, { ...x, id }]);
    setTimeout(() => setToasts((ts) => ts.filter((y) => y.id !== id)), 7000);
  }, []);

  const seenPaid = useRef<{ owner: string; ids: Set<number> }>({ owner: "?", ids: new Set() });
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    const first = setTimeout(() => {
      try {
        const saved = localStorage.getItem("parachute-lang");
        if (saved === "en" || saved === "vi") setLang(saved);
      } catch {}
      const h = window.location.hash.slice(1);
      if (TABS.includes(h as Tab)) setTab(h as Tab);
      tick();
    }, 0);
    const i = setInterval(tick, 1000);
    // Back/forward between tabs: each tab switch is a history entry.
    const onPop = () => {
      const h = window.location.hash.slice(1);
      setTab(TABS.includes(h as Tab) ? (h as Tab) : "protect");
    };
    window.addEventListener("popstate", onPop);
    api.health().then((h) => setDemoMode(h.demoMode), () => setDemoMode(false));
    return () => {
      clearTimeout(first);
      clearInterval(i);
      window.removeEventListener("popstate", onPop);
    };
  }, []);

  const refresh = useCallback(async () => {
    const [v, p, c] = await Promise.allSettled([
      loadVault(connection),
      api.price(),
      wallet.publicKey ? api.covers(wallet.publicKey.toBase58()) : Promise.resolve([] as CoverRow[]),
    ]);
    if (v.status === "fulfilled") {
      setVault(v.value);
      setVaultMissing(v.value === null);
    }
    if (p.status === "fulfilled") {
      setPriceStatus(p.value);
      setApiDown(false);
    } else setApiDown(true);
    if (c.status === "fulfilled") {
      // Payout notifications: when one of my covers flips to paid, say so.
      const paid = new Set(c.value.filter((x) => x.status === 1).map((x) => x.id));
      const owner = wallet.publicKey?.toBase58() ?? "";
      if (seenPaid.current.owner === owner) {
        for (const x of c.value) {
          if (x.status === 1 && !seenPaid.current.ids.has(x.id)) {
            toast({ title: tRef.current.tPaid, body: tRef.current.tPaidBody(usd(fromMicro(x.coverage), 0)), kind: "g" });
          }
        }
      }
      seenPaid.current = { owner, ids: paid };
      setCovers([...c.value].sort((a, b) => b.id - a.id));
    }
    if (wallet.publicKey) {
      const [u, s, vol, act] = await Promise.all([
        tokenBalance(connection, ata(wallet.publicKey, ADDR.usdcMint)),
        tokenBalance(connection, ata(wallet.publicKey, ADDR.shareMint)),
        traderVolume(connection, wallet.publicKey).catch(() => 0),
        api.activity(wallet.publicKey.toBase58()).catch(() => null),
      ]);
      setUsdcBal(u);
      setShareBal(s);
      setVolume(vol);
      if (act) setActivity(act);
    } else {
      setUsdcBal(0n);
      setShareBal(0n);
      setVolume(0);
      setActivity(null);
    }
  }, [connection, wallet.publicKey, toast]);

  useEffect(() => {
    const first = setTimeout(refresh, 0);
    const i = setInterval(refresh, 3000);
    return () => {
      clearTimeout(first);
      clearInterval(i);
    };
  }, [refresh]);

  // ------------------------------------------------------------- derived
  const spot = vault ? fromMicro(vault.config.price) : 0;
  const priceAge = vault && now ? now - vault.config.priceUpdatedAt : 0;
  const oracleStale = !!vault && (vault.config.price === 0n || priceAge > MAX_PRICE_AGE_SECS);
  const entry = entryInput === "" ? spot : Number(entryInput);
  const computedLiq = entry > 0 ? liquidationPrice(side, entry, lev) : 0;
  const liq = liqInput === "" ? computedLiq : Number(liqInput);
  const marginNum = Number(margin) || 0;
  const coverage = Math.floor(marginNum * covPct) / 100;
  const nav = vault ? fromMicro(vault.nav) : 0;
  const locked = vault ? fromMicro(vault.config.totalLocked) : 0;
  const util = nav > 0 ? locked / nav : 1;
  const sigma = vault ? vault.config.sigmaBps / 10_000 : 0.045;
  const capacity = vault ? (nav * vault.config.maxUtilBps) / 10_000 - locked : 0;
  const q = spot > 0 && liq > 0 ? yesPrice(spot, liq, duration / 86_400, sigma, util) : 0;
  const premium = coverage * q;
  const prob = spot > 0 && liq > 0 ? touchProbability(spot, liq, duration / 86_400, sigma) : 0;
  const strikeOk = side === "long" ? liq < spot && liq >= spot / 2 : liq > spot && liq <= spot * 2;
  const maxFeeBps = vault ? vault.config.feeBps : 1_000;
  const feeBps = feeBpsForVolume(maxFeeBps, volume);
  const nextTier =
    volume < FEE_TIER_1
      ? { at: FEE_TIER_1, bps: feeBpsForVolume(maxFeeBps, FEE_TIER_1) }
      : volume < FEE_TIER_2
        ? { at: FEE_TIER_2, bps: feeBpsForVolume(maxFeeBps, FEE_TIER_2) }
        : null;

  let formError = "";
  if (!wallet.publicKey) formError = t.eConnect;
  else if (vaultMissing) formError = t.eNotDeployed;
  else if (oracleStale) formError = t.eOracle;
  else if (!(coverage >= 1)) formError = t.eMinCover;
  else if (!strikeOk) formError = side === "long" ? t.eStrikeLong : t.eStrikeShort;
  else if (coverage > capacity) formError = t.eCapacity(usd(Math.max(0, capacity), 0));
  else if (premium * USDC > Number(usdcBal)) formError = t.eBalance;

  // ------------------------------------------------------------- actions
  async function send(label: string, ixs: TransactionInstruction[]): Promise<string | null> {
    if (!wallet.publicKey) return null;
    setBusy(label);
    try {
      const tx = new Transaction().add(...ixs);
      const bh = await connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = bh.blockhash;
      tx.feePayer = wallet.publicKey;
      const sig = await wallet.sendTransaction(tx, connection);
      const res = await connection.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      if (res.value.err) throw new Error(JSON.stringify(res.value.err));
      await refresh();
      return sig;
    } catch (e) {
      toast({ title: t.tFailed, body: explainError(e), kind: "b" });
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function buy() {
    if (!wallet.publicKey || !vault) return;
    const fresh = await loadVault(connection);
    if (!fresh) return;
    const coverageMicro = BigInt(Math.round(coverage * USDC));
    const maxPremium = BigInt(Math.ceil(premium * 1.05 * USDC)) + 10_000n;
    const sig = await send("buy", [
      buyCoverIx(wallet.publicKey, fresh.config.coverCount, {
        strike: BigInt(Math.round(liq * USDC)),
        direction: side === "long" ? DIRECTION_BELOW : DIRECTION_ABOVE,
        coverage: coverageMicro,
        durationSecs: duration,
        maxPremium,
      }),
    ]);
    if (sig) toast({ title: t.tBought, body: t.tBoughtBody(usd(coverage, 0), usd(liq)), kind: "g", sig });
  }

  async function faucet() {
    if (!wallet.publicKey) return;
    const sig = await send("faucet", [faucetIx(wallet.publicKey, 1_000n * BigInt(USDC))]);
    if (sig) toast({ title: t.tFaucet, body: "+1,000 USDC", kind: "g", sig });
  }

  async function betYes(m: Market, stake: number, coverage: number, premium: number) {
    if (!wallet.publicKey) return;
    const fresh = await loadVault(connection);
    if (!fresh) return;
    const sig = await send("yes-" + m.key, [
      buyCoverIx(wallet.publicKey, fresh.config.coverCount, {
        strike: BigInt(Math.round(m.strike * USDC)),
        direction: m.direction,
        coverage: BigInt(Math.round(coverage * USDC)),
        durationSecs: m.durationSecs,
        maxPremium: BigInt(Math.ceil(Math.max(premium, stake) * 1.05 * USDC)) + 10_000n,
      }),
    ]);
    if (sig) toast({ title: t.tBetYes, body: t.tBetYesBody(usd(premium), usd(coverage)), kind: "g", sig });
  }

  async function betNo(stake: number) {
    if (!wallet.publicKey) return;
    const sig = await send("deposit", [depositIx(wallet.publicKey, BigInt(Math.round(stake * USDC)))]);
    if (sig) toast({ title: t.tBetNo, body: t.tBetNoBody(usd(stake)), kind: "g", sig });
  }

  async function deposit() {
    if (!wallet.publicKey) return;
    const amt = Number(depositAmt);
    if (!(amt > 0) || amt * USDC > Number(usdcBal)) return toast({ title: t.tFailed, body: t.eBalance, kind: "b" });
    const sig = await send("deposit", [depositIx(wallet.publicKey, BigInt(Math.round(amt * USDC)))]);
    if (sig) toast({ title: t.tDeposit, body: usd(amt, 0), kind: "g", sig });
  }

  async function withdraw() {
    if (!wallet.publicKey || shareBal === 0n || !vault || vault.nav === 0n) return;
    const amt = Number(depositAmt);
    if (!(amt > 0)) return toast({ title: t.tFailed, body: t.eAmount, kind: "b" });
    // Shares to burn for `amt` USDC, rounded up; withdrawing (almost) all burns every share.
    const want = BigInt(Math.round(amt * USDC));
    let shares = (want * vault.shareSupply + vault.nav - 1n) / vault.nav;
    if (shares >= shareBal || amt >= shareValue - 0.01) shares = shareBal;
    const value = (Number(shares) * Number(vault.nav)) / Number(vault.shareSupply) / USDC;
    const sig = await send("withdraw", [withdrawIx(wallet.publicKey, shares)]);
    if (sig) toast({ title: t.tWithdraw, body: usd(value, 2), kind: "g", sig });
  }

  async function shock(pct: number) {
    try {
      await api.shock(pct, pct === 0 ? 0 : 90);
      toast({ title: t.tShock, body: pct === 0 ? t.shockReset : t.shockBody(pct) });
    } catch (e) {
      toast({ title: t.tFailed, body: explainError(e), kind: "b" });
    }
  }

  function pickPosition(p: VenuePosition) {
    setSide(p.side);
    setEntryInput(p.entry > 0 ? p.entry.toFixed(2) : "");
    if (p.collateralUsd > 0) setMargin(String(Math.round(p.collateralUsd * 100) / 100));
    if (p.leverage > 0) setLev(Math.min(50, Math.max(2, Math.round(p.leverage))));
    setLiqInput(p.liquidation > 0 ? p.liquidation.toFixed(2) : "");
  }

  function go(k: Tab) {
    if (k === tab) return;
    setTab(k);
    history.pushState(null, "", k === "protect" ? window.location.pathname : "#" + k);
  }

  function switchLang() {
    const next = lang === "en" ? "vi" : "en";
    setLang(next);
    try {
      localStorage.setItem("parachute-lang", next);
    } catch {}
  }

  const shareValue = vault && vault.shareSupply > 0n ? (Number(shareBal) * Number(vault.nav)) / Number(vault.shareSupply) / USDC : 0;
  const activeCovers = covers.filter((c) => c.status === 0);
  // LP profit = what the shares are worth now + what was taken out − what was put in.
  const lpPnl = activity && activity.summary.deposited > 0
    ? shareValue + fromMicro(activity.summary.withdrawn) - fromMicro(activity.summary.deposited)
    : null;
  const capTotal = vault ? (nav * vault.config.maxUtilBps) / 10_000 : 0;
  const durLabel = DURATIONS.find((d) => d.secs === duration)?.label ?? "";
  const ctaAction = !wallet.publicKey ? () => openWallet(true) : buy;
  const ctaLabel = !wallet.publicKey ? t.connect : busy === "buy" ? t.sending : t.buy(usd(premium));
  const ctaDisabled = wallet.publicKey ? !!formError || !!busy : false;
  const banner = vaultMissing
    ? { kind: "bad", text: t.bannerNotDeployed }
    : apiDown
      ? { kind: "warn", text: t.bannerApi }
      : oracleStale
        ? { kind: "warn", text: t.bannerOracle }
        : priceStatus?.shockActive
          ? { kind: "warn", text: t.bannerShock(priceStatus.shock.pct) }
          : null;

  return (
    <>
      <header className="nav">
        <div className="logo">
          <Monogram size={26} />
          Parachute
        </div>
        <nav className="tabs">
          {TABS.map((k) => (
            <button key={k} className={tab === k ? "on" : ""} onClick={() => go(k)}>
              {t.tabs[k]}
              {k === "covers" && activeCovers.length > 0 && <span className="badge num">{activeCovers.length}</span>}
            </button>
          ))}
        </nav>
        <div className="right">
          <span className="pill" data-tip={RPC_URL.replace(/\?.*/, "")}>{CLUSTER}</span>
          {wallet.publicKey && (
            <button className="ghost bal" onClick={faucet} disabled={!!busy} data-tip={t.faucetTip}>
              <span className="num">{usd(fromMicro(usdcBal), 0)}</span>
              <span className="plus">{busy === "faucet" ? "…" : "+"}</span>
            </button>
          )}
          <button className="ghost sq" onClick={switchLang} aria-label="Language">{lang === "vi" ? "EN" : "VI"}</button>
          <WalletMultiButton />
        </div>
      </header>
      {banner && <div className={"banner " + banner.kind}><span className="dot" />{banner.text}</div>}

      <main key={tab} className="fade">
        {tab === "protect" && (
          <div className="grid">
            <div className="stack">
              <div className="card">
                <div className="mhead">
                  <div>
                    <div className="sym">SOL<span className="muted">/USD</span></div>
                    <div className="px num">{spot ? usd(spot) : "—"}</div>
                  </div>
                  <div className="mmeta">
                    <span className={"live" + (oracleStale ? " stale" : "")} data-tip="Pyth → on-chain">
                      Pyth · <span className="num">{vault && now ? t.ago(Math.max(0, priceAge)) : "—"}</span>
                    </span>
                    <span className="util" data-tip={t.capLeft(usd(Math.max(0, capacity), 0))}>
                      {t.vaultUsed} <b className="num">{(util * 100).toFixed(0)}%</b>
                      <span className="meter sm"><i style={{ width: `${Math.min(100, util * 100)}%` }} /></span>
                    </span>
                  </div>
                </div>
                <PriceChart history={priceStatus?.history ?? []} covers={activeCovers} liqPreview={strikeOk ? liq : 0} label={t.liqPx} coverLabel={t.coverLine} waiting={t.waiting} />
                {demoMode && <div className="demo">
                  <span className="demo-lbl" data-tip={t.demoTip}>{t.demoLbl} ⓘ</span>
                  <button onClick={() => shock(-11)}>↓ 11%</button>
                  <button onClick={() => shock(11)}>↑ 11%</button>
                  <button onClick={() => shock(0)}>{t.demoReset}</button>
                </div>}
              </div>
              <div className="card">
                <h2>{t.myActive}</h2>
                <CoverTable covers={activeCovers} now={now} t={t} empty={wallet.publicKey ? t.noCovers : t.eConnect} />
              </div>
            </div>

            <div className="card form">
              <ImportPosition t={t} connected={wallet.publicKey?.toBase58()} onPick={pickPosition} />
              <div className="seg">
                <button className={"l" + (side === "long" ? " on" : "")} onClick={() => { setSide("long"); setLiqInput(""); }}>Long</button>
                <button className={"s" + (side === "short" ? " on" : "")} onClick={() => { setSide("short"); setLiqInput(""); }}>Short</button>
              </div>
              <div className="pair">
                <label className="f">{t.entry}
                  <div className="inp">
                    <input type="number" value={entryInput === "" ? (spot ? spot.toFixed(2) : "") : entryInput} onChange={(e) => { setEntryInput(e.target.value); setLiqInput(""); }} />
                    {entryInput !== "" && <button onClick={() => setEntryInput("")}>{t.useMarket}</button>}
                  </div>
                </label>
                <label className="f">{t.margin}
                  <div className="inp"><input type="number" min="1" value={margin} onChange={(e) => setMargin(e.target.value)} /><span className="unit">USDC</span></div>
                </label>
              </div>
              <label className="f">
                <span className="lrow">{t.leverage}<b className="num">{lev}x</b></span>
                <input type="range" min="2" max="50" value={lev} style={{ "--p": `${((lev - 2) / 48) * 100}%` } as React.CSSProperties} onChange={(e) => { setLev(+e.target.value); setLiqInput(""); }} />
              </label>
              <label className="f">
                <span className="lrow"><span data-tip={t.liqHint}>{t.liqPx} ⓘ</span>{liqInput !== "" && <button className="link" onClick={() => setLiqInput("")}>{t.recompute}</button>}</span>
                <div className="inp">
                  <input type="number" value={liqInput === "" ? (computedLiq ? computedLiq.toFixed(2) : "") : liqInput} onChange={(e) => setLiqInput(e.target.value)} />
                  {spot > 0 && liq > 0 && <span className="unit num">{(((liq - spot) / spot) * 100).toFixed(1)}%</span>}
                </div>
              </label>

              <div className="cover">
                <div className="top">
                  <span>{t.coverTitle}</span>
                  <span className="chance num" data-tip={t.chance}>{(prob * 100).toFixed(1)}%</span>
                </div>
                <div className="cond">{t.coverIf(side === "long" ? "≤" : "≥", usd(liq), durLabel)}</div>
                <div className="payoff">
                  <div><span>{t.youPay}</span><b className="num">{usd(premium)}</b></div>
                  <i aria-hidden>→</i>
                  <div className="get"><span>{t.youGet}</span><b className="num">{usd(coverage, 0)}</b></div>
                </div>
                <div className="opts">
                  <span className="olbl">{t.covAmt}</span>
                  <div className="chips">
                    {[25, 50, 75, 100].map((p) => (
                      <button key={p} className={covPct === p ? "on" : ""} onClick={() => setCovPct(p)}>{p}%</button>
                    ))}
                  </div>
                  <span className="olbl">{t.duration}</span>
                  <div className="chips">
                    {DURATIONS.map((d) => (
                      <button key={d.secs} className={duration === d.secs ? "on" : ""} onClick={() => setDuration(d.secs)}>{d.label}</button>
                    ))}
                  </div>
                </div>
                <details className="more">
                  <summary>{t.details}</summary>
                  <div className="kv"><span>{t.yesPx}</span><b className="num">${q.toFixed(3)}</b></div>
                  <div className="kv"><span>{t.yourVolume}</span><b className="num">{usd(volume, 0)}</b></div>
                  <div className="kv"><span>{t.feeSplit}</span><b className="num">{feeBps / 100}% · LP {100 - feeBps / 100}%</b></div>
                  <div className="hint">{nextTier ? t.nextTier(usd(nextTier.at - volume, 0), nextTier.bps / 100) : t.topTier}</div>
                </details>
              </div>
              <button className="cta" onClick={ctaAction} disabled={ctaDisabled}>{ctaLabel}</button>
              {wallet.publicKey && formError && (
                <div className="err">
                  {formError}
                  {formError === t.eBalance && <button className="link" onClick={faucet}>{t.faucet} +1,000</button>}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "markets" && (
          <Markets
            t={t}
            spot={spot}
            sigma={sigma}
            util={util}
            capacity={capacity}
            usdcBalance={fromMicro(usdcBal)}
            connected={!!wallet.publicKey}
            disabledReason={vaultMissing ? t.eNotDeployed : oracleStale ? t.eOracle : ""}
            busy={busy}
            onBetYes={betYes}
            onBetNo={betNo}
          />
        )}

        {tab === "covers" && (
          <div className="card">
            <h2>{t.allMine}</h2>
            <CoverTable covers={covers} now={now} t={t} empty={wallet.publicKey ? t.noCovers : t.eConnect} action={wallet.publicKey ? { label: t.goProtect, onClick: () => go("protect") } : { label: t.connect, onClick: () => openWallet(true) }} />
          </div>
        )}
        {tab === "covers" && wallet.publicKey && (
          <div className="card" style={{ marginTop: 12 }}>
            <h2>{t.actTitle}</h2>
            <ActivityTable events={activity?.events ?? []} t={t} />
          </div>
        )}

        {tab === "earn" && (
          <>
            <div className="stats">
              <div className="card stat-card"><span className="lbl">{t.tvl}</span><div className="big num">{usd(nav, 0)}</div></div>
              <div className="card stat-card">
                <span className="lbl">{t.locked}</span>
                <div className="big num">{usd(locked, 0)}</div>
                <div className="meter"><i style={{ width: `${capTotal > 0 ? Math.min(100, (locked / capTotal) * 100) : 0}%` }} /></div>
                <span className="sub num">{t.capLeft(usd(Math.max(0, capacity), 0))}</span>
              </div>
              <div className="card stat-card"><span className="lbl">{t.fees}</span><div className="big num">{usd(vault ? fromMicro(vault.config.platformFees) : 0)}</div></div>
              <div className="card stat-card hl">
                <span className="lbl">{t.yourDep}</span>
                <div className="big num">{usd(shareValue)}</div>
                {lpPnl !== null && <span className={"sub num " + (lpPnl >= 0 ? "long" : "short")} data-tip={t.pnlTip}>{t.pnl} {lpPnl >= 0 ? "+" : ""}{usd(lpPnl)}</span>}
              </div>
            </div>
            <div className="two">
              <div className="card">
                <h2>{t.depTitle}</h2>
                <div className="muted">{t.depDesc}</div>
                <div className="inp" style={{ marginTop: 14 }}>
                  <input type="number" min="1" value={depositAmt} onChange={(e) => setDepositAmt(e.target.value)} />
                  <button onClick={() => setDepositAmt(String(Math.floor(fromMicro(usdcBal))))} disabled={!wallet.publicKey}>MAX</button>
                  <span className="unit">USDC</span>
                </div>
                <div className="row">
                  {wallet.publicKey ? (
                    <>
                      <button className="btn2" onClick={deposit} disabled={!!busy}>{busy === "deposit" ? t.sending : t.deposit}</button>
                      <button className="btn3" onClick={withdraw} disabled={shareBal === 0n || !!busy}>{busy === "withdraw" ? t.sending : t.withdraw}</button>
                    </>
                  ) : (
                    <button className="btn2" onClick={() => openWallet(true)}>{t.connect}</button>
                  )}
                </div>
                {wallet.publicKey && shareBal > 0n && (
                  <div className="hint">
                    {t.canWithdraw}{" "}
                    <button className="link num" onClick={() => setDepositAmt((Math.floor(shareValue * 100) / 100).toFixed(2))}>{usd(shareValue)}</button>
                  </div>
                )}
              </div>
              <div className="card">
                <h2>{t.riskTitle}</h2>
                <div className="kv"><span>{t.rCap}</span><b className="num">{vault ? vault.config.maxUtilBps / 100 : 30}%</b></div>
                <div className="kv"><span>{t.rSigma}</span><b className="num">{(sigma * 100).toFixed(1)}%</b></div>
                <div className="kv"><span>{t.rFee}</span><b className="num">{maxFeeBps / 200}–{maxFeeBps / 100}%</b></div>
                <div className="hint">{t.riskNote}</div>
              </div>
            </div>
          </>
        )}
      </main>

      <footer className="foot">
        <Monogram size={14} color="var(--muted)" />
        <span>Parachute · {CLUSTER}</span>
      </footer>

      <div className="toasts">
        {toasts.map((x) => (
          <div key={x.id} className={"toast " + (x.kind ?? "")}>
            <b>{x.title}</b>
            <span className="muted">{x.body}</span>
            {x.sig && <a href={explorer(x.sig)} target="_blank" rel="noreferrer">{t.viewTx}</a>}
          </div>
        ))}
      </div>
    </>
  );
}

function ActivityTable({ events, t }: { events: ActivityEvent[]; t: (typeof T)["vi"] }) {
  if (!events.length) return <div className="empty"><span>{t.actNone}</span></div>;
  const label: Record<string, string> = { deposit: t.actDeposit, withdraw: t.actWithdraw, buy: t.actBuy, payout: t.actPayout };
  const sign: Record<string, string> = { deposit: "−", withdraw: "+", buy: "−", payout: "+" };
  return (
    <div className="tw">
      <table>
        <thead>
          <tr><th>{t.actWhen}</th><th>{t.actWhat}</th><th>{t.actDetail}</th><th>{t.actAmount}</th><th></th></tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.sig + e.kind}>
              <td className="num muted">{e.time ? new Date(e.time * 1000).toLocaleString() : "—"}</td>
              <td><span className={"tag " + (e.kind === "payout" || e.kind === "withdraw" ? "tg-l" : e.kind === "buy" ? "tg-a" : "tg-m")}>{label[e.kind] ?? e.kind}</span></td>
              <td className="num muted">
                {e.kind === "buy" && <>#{e.coverId} · SOL {e.direction === 0 ? "≤" : "≥"} {usd(fromMicro(e.strike ?? 0))} · {usd(fromMicro(e.coverage ?? 0), 0)}{e.feeBps ? ` · ${t.feeShort} ${e.feeBps / 100}%` : ""}</>}
                {e.kind === "payout" && <>#{e.coverId} · SOL {usd(fromMicro(e.price ?? 0))}</>}
                {(e.kind === "deposit" || e.kind === "withdraw") && <>{(Number(e.shares ?? 0) / USDC).toLocaleString("en-US", { maximumFractionDigits: 2 })} {t.actShares}</>}
              </td>
              <td className={"num " + (sign[e.kind] === "+" ? "long" : "")}>{sign[e.kind]}{usd(fromMicro(e.usdc))}</td>
              <td><a href={explorer(e.sig)} target="_blank" rel="noreferrer">↗</a></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CoverTable({ covers, now, t, empty, action }: {
  covers: CoverRow[];
  now: number;
  t: (typeof T)["vi"];
  empty: string;
  action?: { label: string; onClick: () => void };
}) {
  if (!covers.length) {
    return (
      <div className="empty">
        <Monogram size={28} color="var(--line)" />
        <span>{empty}</span>
        {action && <button className="btn3 sm" onClick={action.onClick}>{action.label}</button>}
      </div>
    );
  }
  const left = (s: number) => {
    if (!now) return "—";
    const d = Math.max(0, s - now);
    const h = Math.floor(d / 3600), mm = Math.floor((d % 3600) / 60);
    return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h}h ${String(mm).padStart(2, "0")}m`;
  };
  return (
    <div className="tw">
      <table>
        <thead>
          <tr><th>#</th><th>{t.thCond}</th><th>{t.thCov}</th><th>{t.thPrem}</th><th>{t.thSpot}</th><th>{t.thLeft}</th><th>{t.thStatus}</th></tr>
        </thead>
        <tbody>
          {covers.map((c) => (
            <tr key={c.id}>
              <td className="muted num">{c.id}</td>
              <td><span className={c.direction === 0 ? "short" : "long"}>{c.direction === 0 ? "↓" : "↑"}</span> SOL {c.direction === 0 ? "≤" : "≥"} <span className="num">{usd(fromMicro(c.strike))}</span></td>
              <td className="num">{usd(fromMicro(c.coverage), 0)}</td>
              <td className="num">{usd(fromMicro(c.premium))}</td>
              <td className="num muted">{usd(fromMicro(c.spotAtPurchase))}</td>
              <td className="num">{c.status === 0 ? left(c.expiresAt) : "—"}</td>
              <td>
                <span className={"tag " + (c.status === 1 ? "tg-l" : c.status === 0 ? "tg-a" : "tg-m")}>
                  {c.status === 1 ? t.stPaid : c.status === 0 ? t.stActive : t.stExpired}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PriceChart({ history, covers, liqPreview, label, coverLabel, waiting }: {
  history: { t: number; price: number }[];
  covers: CoverRow[];
  liqPreview: number;
  label: string;
  coverLabel: string;
  waiting: string;
}) {
  const W = 800, H = 280;
  const pts = useMemo(() => history.map((p) => p.price / USDC), [history]);
  if (pts.length < 2) {
    return <svg className="chart" viewBox={`0 0 ${W} ${H}`}><text x={W / 2} y={H / 2} fill="var(--muted)" textAnchor="middle" fontSize="14">{waiting}</text></svg>;
  }
  const strikes = covers.map((c) => c.strike / USDC);
  const lines = [...strikes, ...(liqPreview ? [liqPreview] : [])];
  let lo = Math.min(...pts, ...lines), hi = Math.max(...pts, ...lines);
  const pad = Math.max(0.5, (hi - lo) * 0.12);
  lo -= pad; hi += pad;
  const x = (i: number) => (i / (pts.length - 1)) * (W - 70);
  const y = (p: number) => H - ((p - lo) / (hi - lo)) * H;
  const path = pts.map((p, i) => `${x(i).toFixed(1)},${y(p).toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`}>
      <defs>
        <linearGradient id="gr" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--brand)" stopOpacity=".22" />
          <stop offset="1" stopColor="var(--brand)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0, 1, 2, 3, 4].map((k) => {
        const v = lo + ((hi - lo) * k) / 4;
        return (
          <g key={k}>
            <line x1="0" x2={W} y1={y(v)} y2={y(v)} stroke="var(--line)" />
            <text x={W - 4} y={y(v) - 4} textAnchor="end" fontSize="11" fill="var(--muted)" fontFamily="var(--font-mono)">{v.toFixed(2)}</text>
          </g>
        );
      })}
      <polygon points={`0,${H} ${path} ${x(pts.length - 1)},${H}`} fill="url(#gr)" />
      <polyline points={path} fill="none" stroke="var(--text)" strokeWidth="1.8" strokeLinejoin="round" />
      {strikes.map((s, i) => (
        <g key={i}>
          <line x1="0" x2={W - 70} y1={y(s)} y2={y(s)} stroke="var(--brand-hi)" strokeDasharray="6 4" strokeWidth="1.4" />
          <text x="6" y={y(s) - 5} fontSize="11" fill="var(--brand-hi)" fontFamily="var(--font-mono)">{coverLabel} {s.toFixed(2)}</text>
        </g>
      ))}
      {liqPreview > 0 && (
        <g>
          <line x1="0" x2={W - 70} y1={y(liqPreview)} y2={y(liqPreview)} stroke="var(--warn)" strokeDasharray="2 4" strokeWidth="1.2" />
          <text x="6" y={y(liqPreview) + 14} fontSize="11" fill="var(--warn)" fontFamily="var(--font-mono)">{label} {liqPreview.toFixed(2)}</text>
        </g>
      )}
      <circle cx={x(pts.length - 1)} cy={y(last)} r="9" fill="var(--brand)" opacity=".25" />
      <circle cx={x(pts.length - 1)} cy={y(last)} r="4" fill="var(--brand-hi)" />
    </svg>
  );
}
