// Package keeper pushes the oracle price on-chain and cranks settlements.
//
// Every tick it:
//  1. reads SOL/USD from Pyth (times the demo shock multiplier, if any),
//  2. sends update_price,
//  3. settles every active cover whose strike the new price has touched,
//  4. expires every active cover past its expiry.
package keeper

import (
	"context"
	"encoding/binary"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/rpc"

	"parachute/backend/internal/program"
	"parachute/backend/internal/pyth"
)

type Point struct {
	T     int64  `json:"t"`
	Price uint64 `json:"price"`
}

type Shock struct {
	Pct   float64   `json:"pct"`
	Until time.Time `json:"until"`
}

type Keeper struct {
	RPC      *rpc.Client
	Pyth     *pyth.Client
	Addr     program.Addresses
	Signer   solana.PrivateKey
	Interval time.Duration
	Log      *slog.Logger

	mu      sync.RWMutex
	history []Point
	shock   Shock
	last    pyth.Price
	lastErr string
}

func (k *Keeper) Run(ctx context.Context) {
	t := time.NewTicker(k.Interval)
	defer t.Stop()
	for {
		if err := k.tick(ctx); err != nil {
			k.Log.Warn("keeper tick", "err", err)
			k.mu.Lock()
			k.lastErr = err.Error()
			k.mu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (k *Keeper) tick(ctx context.Context) error {
	p, err := k.Pyth.SolUsd(ctx)
	if err != nil {
		return err
	}
	price := k.applyShock(p.Micro)
	if err := k.send(ctx, program.UpdatePrice(k.Addr, k.Signer.PublicKey(), price)); err != nil {
		return fmt.Errorf("update_price: %w", err)
	}
	k.record(p, price)

	covers, err := k.Covers(ctx, nil)
	if err != nil {
		return fmt.Errorf("load covers: %w", err)
	}
	now := time.Now().Unix()
	for _, c := range covers {
		if c.Status != program.StatusActive {
			continue
		}
		switch {
		case c.ExpiresAt < now:
			if err := k.send(ctx, program.ExpireCover(k.Addr, k.Signer.PublicKey(), c)); err != nil {
				k.Log.Warn("expire_cover", "id", c.ID, "err", err)
			} else {
				k.Log.Info("cover expired", "id", c.ID)
			}
		case c.Touched(price):
			ix, err := program.SettleCover(k.Addr, k.Signer.PublicKey(), c)
			if err == nil {
				err = k.send(ctx, ix)
			}
			if err != nil {
				k.Log.Warn("settle_cover", "id", c.ID, "err", err)
			} else {
				k.Log.Info("cover paid", "id", c.ID, "owner", c.Owner, "payout", c.Coverage)
			}
		}
	}
	k.mu.Lock()
	k.lastErr = ""
	k.mu.Unlock()
	return nil
}

func (k *Keeper) applyShock(price uint64) uint64 {
	k.mu.RLock()
	s := k.shock
	k.mu.RUnlock()
	if s.Pct == 0 || time.Now().After(s.Until) {
		return price
	}
	return uint64(float64(price) * (1 + s.Pct/100))
}

func (k *Keeper) record(p pyth.Price, onchain uint64) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.last = p
	k.history = append(k.history, Point{T: time.Now().Unix(), Price: onchain})
	if len(k.history) > 600 {
		k.history = k.history[len(k.history)-600:]
	}
}

// SetShock moves the pushed price by pct percent for the given duration.
// Demo only: it lets you show a liquidation and payout on devnet without
// waiting for the real market to move.
func (k *Keeper) SetShock(pct float64, d time.Duration) Shock {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.shock = Shock{Pct: pct, Until: time.Now().Add(d)}
	return k.shock
}

type Status struct {
	PythPrice   uint64  `json:"pythPrice"`
	PythTime    int64   `json:"pythTime"`
	Shock       Shock   `json:"shock"`
	ShockActive bool    `json:"shockActive"`
	History     []Point `json:"history"`
	LastError   string  `json:"lastError,omitempty"`
}

func (k *Keeper) Status() Status {
	k.mu.RLock()
	defer k.mu.RUnlock()
	h := make([]Point, len(k.history))
	copy(h, k.history)
	return Status{
		PythPrice:   k.last.Micro,
		PythTime:    k.last.PublishTime.Unix(),
		Shock:       k.shock,
		ShockActive: k.shock.Pct != 0 && time.Now().Before(k.shock.Until),
		History:     h,
		LastError:   k.lastErr,
	}
}

func (k *Keeper) Config(ctx context.Context) (program.Config, error) {
	info, err := k.RPC.GetAccountInfoWithOpts(ctx, k.Addr.Config, &rpc.GetAccountInfoOpts{Commitment: rpc.CommitmentConfirmed})
	if err != nil {
		return program.Config{}, err
	}
	return program.DecodeConfig(info.Value.Data.GetBinary())
}

// Covers lists cover accounts, optionally only those owned by owner.
func (k *Keeper) Covers(ctx context.Context, owner *solana.PublicKey) ([]program.Cover, error) {
	filters := []rpc.RPCFilter{
		{DataSize: program.CoverSize},
		{Memcmp: &rpc.RPCFilterMemcmp{Offset: 0, Bytes: program.CoverDiscriminator}},
	}
	if owner != nil {
		filters = append(filters, rpc.RPCFilter{Memcmp: &rpc.RPCFilterMemcmp{Offset: 16, Bytes: owner.Bytes()}})
	}
	accs, err := k.RPC.GetProgramAccountsWithOpts(ctx, k.Addr.Program, &rpc.GetProgramAccountsOpts{
		Commitment: rpc.CommitmentConfirmed,
		Filters:    filters,
	})
	if err != nil {
		return nil, err
	}
	out := make([]program.Cover, 0, len(accs))
	for _, a := range accs {
		c, err := program.DecodeCover(a.Pubkey, a.Account.Data.GetBinary())
		if err != nil {
			continue
		}
		out = append(out, c)
	}
	return out, nil
}

// Send signs a single instruction with the keeper's key, sends it and waits
// for confirmation.
func (k *Keeper) Send(ctx context.Context, ix solana.Instruction) error { return k.send(ctx, ix) }

// PushPrice reads Pyth once and writes the price on-chain.
func (k *Keeper) PushPrice(ctx context.Context) (uint64, error) {
	p, err := k.Pyth.SolUsd(ctx)
	if err != nil {
		return 0, err
	}
	return p.Micro, k.send(ctx, program.UpdatePrice(k.Addr, k.Signer.PublicKey(), p.Micro))
}

var computeBudgetProgram = solana.MustPublicKeyFromBase58("ComputeBudget111111111111111111111111111111")

// priorityFee asks for a small priority fee (micro-lamports per CU) so the
// transaction is not dropped when devnet is busy.
func priorityFee(microLamports uint64) solana.Instruction {
	data := make([]byte, 9)
	data[0] = 3 // SetComputeUnitPrice
	binary.LittleEndian.PutUint64(data[1:], microLamports)
	return solana.NewInstruction(computeBudgetProgram, solana.AccountMetaSlice{}, data)
}

// send signs ix, sends it, and keeps re-sending the same signed transaction
// every 2s until it is confirmed or its blockhash expires (~60s).
func (k *Keeper) send(ctx context.Context, ix solana.Instruction) error {
	bh, err := k.RPC.GetLatestBlockhash(ctx, rpc.CommitmentConfirmed)
	if err != nil {
		return err
	}
	payer := k.Signer.PublicKey()
	tx, err := solana.NewTransaction([]solana.Instruction{priorityFee(20_000), ix}, bh.Value.Blockhash, solana.TransactionPayer(payer))
	if err != nil {
		return err
	}
	if _, err := tx.Sign(func(key solana.PublicKey) *solana.PrivateKey {
		if key.Equals(payer) {
			return &k.Signer
		}
		return nil
	}); err != nil {
		return err
	}
	// First send with preflight so program errors surface immediately.
	sig, err := k.RPC.SendTransactionWithOpts(ctx, tx, rpc.TransactionOpts{PreflightCommitment: rpc.CommitmentConfirmed})
	if err != nil {
		return err
	}
	deadline := time.Now().Add(60 * time.Second)
	lastSend := time.Now()
	for time.Now().Before(deadline) {
		st, err := k.RPC.GetSignatureStatuses(ctx, true, sig)
		if err == nil && len(st.Value) == 1 && st.Value[0] != nil {
			s := st.Value[0]
			if s.Err != nil {
				return fmt.Errorf("tx %s failed: %v", sig, s.Err)
			}
			if s.ConfirmationStatus == rpc.ConfirmationStatusConfirmed || s.ConfirmationStatus == rpc.ConfirmationStatusFinalized {
				return nil
			}
		}
		if time.Since(lastSend) > 2*time.Second {
			_, _ = k.RPC.SendTransactionWithOpts(ctx, tx, rpc.TransactionOpts{SkipPreflight: true, MaxRetries: ptr(uint(0))})
			lastSend = time.Now()
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(700 * time.Millisecond):
		}
	}
	return fmt.Errorf("tx %s not confirmed in 60s", sig)
}

func ptr[T any](v T) *T { return &v }
