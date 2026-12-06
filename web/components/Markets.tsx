"use client";

import { useState } from "react";
import { touchProbability, yesPrice } from "@/lib/pricing";
import type { T } from "@/lib/i18n";

export type Market = {
  key: string;
  direction: 0 | 1; // 0 = price falls to strike, 1 = price rises to strike
  movePct: number;
  strike: number;
  durationSecs: number;
};

const MOVES = [5, 10, 15];
const DURATIONS = [
  { secs: 3_600, label: "1h" },
  { secs: 86_400, label: "24h" },
  { secs: 604_800, label: "7d" },
];

const usd = (n: number, d = 2) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

export function standardMarkets(spot: number, durationSecs: number): Market[] {
  if (!(spot > 0)) return [];
  const out: Market[] = [];
  for (const m of MOVES) {
    out.push({ key: `d${m}-${durationSecs}`, direction: 0, movePct: m, strike: +(spot * (1 - m / 100)).toFixed(2), durationSecs });
  }
  for (const m of MOVES) {
    out.push({ key: `u${m}-${durationSecs}`, direction: 1, movePct: m, strike: +(spot * (1 + m / 100)).toFixed(2), durationSecs });
  }
  return out;
}

type Props = {
  t: (typeof T)["en"];
  spot: number;
  sigma: number;
  util: number;
  capacity: number;
  usdcBalance: number;
  connected: boolean;
  disabledReason: string;
  busy: string | null;
  onBetYes: (m: Market, stake: number, coverage: number, premium: number) => void;
  onBetNo: (stake: number) => void;
};

export function Markets({ t, spot, sigma, util, capacity, usdcBalance, connected, disabledReason, busy, onBetYes, onBetNo }: Props) {
  const [duration, setDuration] = useState(86_400);
  const [stakeInput, setStakeInput] = useState("10");
  const stake = Number(stakeInput) || 0;
  const markets = standardMarkets(spot, duration);
  const dLabel = DURATIONS.find((d) => d.secs === duration)?.label ?? "";

  const stakeError = !connected
    ? t.eConnect
    : disabledReason
      ? disabledReason
      : !(stake >= 1)
        ? t.mkMinStake
        : stake > usdcBalance
          ? t.eBalance
          : "";

  return (
    <div className="card">
      <h2>{t.mkTitle}</h2>
      <div className="muted" style={{ marginBottom: 12 }}>{t.mkDesc}</div>

      <div className="mk-controls">
        <div className="chips" style={{ marginTop: 0, maxWidth: 260 }}>
          {DURATIONS.map((d) => (
            <button key={d.secs} className={duration === d.secs ? "on" : ""} onClick={() => setDuration(d.secs)}>
              {d.label}
            </button>
          ))}
        </div>
        <label className="mk-stake">
          <span className="muted">{t.mkStake}</span>
          <div className="inp" style={{ marginTop: 0 }}>
            <input type="number" min="1" value={stakeInput} onChange={(e) => setStakeInput(e.target.value)} />
            <span className="muted">USDC</span>
          </div>
        </label>
      </div>
      <div className="err">{stakeError}</div>

      <div className="tw">
        <table>
          <thead>
            <tr>
              <th>{t.mkQuestion}</th>
              <th>{t.mkChance}</th>
              <th>YES</th>
              <th>NO</th>
              <th>{t.mkYesPays}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {markets.map((m) => {
              const days = m.durationSecs / 86_400;
              const prob = touchProbability(spot, m.strike, days, sigma);
              const q = yesPrice(spot, m.strike, days, sigma, util);
              const coverage = Math.floor((stake / q) * 100) / 100;
              const premium = coverage * q;
              const tooBig = coverage > capacity;
              const label = m.direction === 0 ? t.mkFalls(m.movePct, usd(m.strike), dLabel) : t.mkRises(m.movePct, usd(m.strike), dLabel);
              return (
                <tr key={m.key}>
                  <td>
                    <span className={m.direction === 0 ? "short" : "long"}>{m.direction === 0 ? "↓" : "↑"}</span> {label}
                  </td>
                  <td className="num">{(prob * 100).toFixed(1)}%</td>
                  <td className="num short">${q.toFixed(3)}</td>
                  <td className="num long">${(1 - q).toFixed(3)}</td>
                  <td className="num">{stake >= 1 ? usd(coverage) : "—"}</td>
                  <td>
                    <div className="mk-actions">
                      <button
                        className="mk-yes"
                        disabled={!!stakeError || tooBig || !!busy}
                        title={tooBig ? t.eCapacity(usd(Math.max(0, capacity), 0)) : ""}
                        onClick={() => onBetYes(m, stake, coverage, premium)}
                      >
                        {busy === "yes-" + m.key ? t.sending : t.mkBetYes}
                      </button>
                      <button className="mk-no" disabled={!!stakeError || !!busy} onClick={() => onBetNo(stake)}>
                        {busy === "deposit" ? t.sending : t.mkBetNo}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="hint" style={{ marginTop: 10 }}>{t.mkNote}</div>
    </div>
  );
}
