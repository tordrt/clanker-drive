package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sync/atomic"
	"time"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
	kbsync "clanker-drive/internal/sync"
	"clanker-drive/internal/watch"
)

type Options struct {
	Debounce    time.Duration
	SweepPeriod time.Duration
	LogFile     string
	Logger      *slog.Logger
}

func acquireDaemonLockWithRetry(ctx context.Context, stateDir string, timeout time.Duration) (*kbsync.FileLock, error) {
	deadline := time.Now().Add(timeout)
	for {
		lock, err := kbsync.AcquireNamedLock(stateDir, "daemon.lock", true)
		if err == nil {
			return lock, nil
		}
		if time.Now().After(deadline) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func Run(ctx context.Context, cfg config.Config, opts Options) error {
	if cfg.URL == "" || cfg.Token == "" {
		return errors.New("CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN must be configured (run 'clanker-drive init' or install script)")
	}
	if err := client.ValidateBaseURL(cfg.URL); err != nil {
		return err
	}
	if opts.Debounce <= 0 {
		opts.Debounce = 250 * time.Millisecond
	}
	if opts.SweepPeriod <= 0 {
		opts.SweepPeriod = 5 * time.Minute
	}

	var logWriter io.Writer = os.Stderr
	if opts.LogFile != "" {
		if rw, err := OpenRotatingLog(opts.LogFile, MaxLogBytes); err == nil {
			defer rw.Close()
			logWriter = rw
		}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(logWriter, &slog.HandlerOptions{Level: slog.LevelInfo}))
	}

	bumpNofileLimit(logger)

	if err := os.MkdirAll(cfg.Dir, 0o755); err != nil {
		return err
	}

	// Hold daemon.lock (separate from per-pass sync.lock) so only one daemon runs per
	// stateDir while allowing one-shot `clanker-drive sync` invocations to run without deadlocking.
	daemonLock, err := acquireDaemonLockWithRetry(ctx, cfg.StateDir, 3*time.Second)
	if err != nil {
		return fmt.Errorf("another clanker-drive daemon is already running: %w", err)
	}
	defer daemonLock.Close()

	api := client.New(cfg.URL, cfg.Token)
	engine, err := kbsync.NewEngine(api, cfg.Dir, cfg.StateDir, cfg.Device)
	if err != nil {
		return err
	}
	engine.MaxSyncFileBytes = cfg.EffectiveMaxSyncFileBytes()

	// Acquire sync.lock around each sync pass and reload manifest so concurrent `kb sync`
	// calls never race or clobber manifest.json.
	withSyncLock := func(fn func() error) error {
		lock, err := kbsync.AcquireLock(cfg.StateDir, false)
		if err != nil {
			return err
		}
		defer lock.Close()
		m, err := kbsync.LoadManifest(cfg.StateDir)
		if err != nil {
			return err
		}
		engine.Manifest = m
		return fn()
	}

	status := Status{
		PID:       os.Getpid(),
		State:     "starting",
		URL:       cfg.URL,
		Dir:       cfg.Dir,
		LastSeq:   engine.LastSeq(),
		UpdatedAt: time.Now().UTC().Format(time.RFC3339),
	}
	writeStatus := func() {
		status.LastSeq = engine.LastSeq()
		status.Conflicts = engine.ListConflicts()
		if len(engine.Skipped) > 0 {
			cp := make(map[string]string, len(engine.Skipped))
			for k, v := range engine.Skipped {
				cp[k] = v
			}
			status.SkippedFiles = cp
		} else {
			status.SkippedFiles = nil
		}
		status.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		WriteStatus(cfg.StateDir, status)
	}
	writeStatus()
	defer func() {
		status.State = "stopped"
		writeStatus()
	}()

	watcher, err := watch.New(cfg.Dir, opts.Debounce, logger)
	if err != nil {
		return fmt.Errorf("start file watcher: %w", err)
	}
	defer watcher.Close()

	watchCtx, cancelWatch := context.WithCancel(ctx)
	defer cancelWatch()
	go watcher.Run(watchCtx)

	wsConnected := make(chan struct{}, 1)
	wsWake := make(chan struct{}, 1)
	wsDisconnected := make(chan error, 4)
	wsAuthErr := make(chan error, 4)
	var maxNotifiedSeq atomic.Int64
	var authPaused atomic.Bool
	const authRetryInterval = 15 * time.Minute

	// Reconnecting notify-only WebSocket goroutine.
	go func() {
		backoff := 1 * time.Second
		const maxBackoff = 30 * time.Second
		for {
			if ctx.Err() != nil {
				return
			}
			connectedAt := time.Time{}
			err := api.WatchWS(
				ctx,
				func() {
					connectedAt = time.Now()
					backoff = 1 * time.Second
					authPaused.Store(false)
					select {
					case wsConnected <- struct{}{}:
					default:
					}
				},
				func(evt client.ChangeNotify) {
					for {
						cur := maxNotifiedSeq.Load()
						if evt.Seq <= cur {
							break
						}
						if maxNotifiedSeq.CompareAndSwap(cur, evt.Seq) {
							break
						}
					}
					select {
					case wsWake <- struct{}{}:
					default:
					}
				},
			)
			if ctx.Err() != nil {
				return
			}
			if client.IsAuthError(err) {
				authPaused.Store(true)
				select {
				case wsAuthErr <- err:
				default:
				}
				logger.Warn("authentication revoked or expired; pausing reconnects", "retry_in", authRetryInterval, "err", err)
				timer := time.NewTimer(authRetryInterval)
				select {
				case <-ctx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
				continue
			}
			if !connectedAt.IsZero() && time.Since(connectedAt) > 10*time.Second {
				backoff = 1 * time.Second
			}
			select {
			case wsDisconnected <- err:
			default:
			}
			logger.Warn("websocket disconnected; reconnecting", "backoff", backoff, "err", err)
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			backoff *= 2
			if backoff > maxBackoff {
				backoff = maxBackoff
			}
		}
	}()

	const authErrMessage = "Token revoked or expired; run 'clanker-drive login'"
	var lastAuthProbe time.Time
	enterAuthError := func(err error) {
		authPaused.Store(true)
		lastAuthProbe = time.Now()
		status.State = "auth_error"
		status.LastError = authErrMessage
		writeStatus()
		logger.Warn("daemon paused due to auth error", "err", err)
	}

	runFullSync := func(reason string) {
		var sum kbsync.Summary
		err := withSyncLock(func() error {
			var syncErr error
			sum, syncErr = engine.SyncAll(ctx)
			return syncErr
		})
		if err != nil {
			if ctx.Err() == nil {
				if client.IsAuthError(err) {
					enterAuthError(err)
					return
				}
				logger.Warn("sync failed", "reason", reason, "err", err)
				status.LastError = err.Error()
				writeStatus()
			}
			return
		}
		if authPaused.Swap(false) && status.State == "auth_error" {
			status.State = "reconnecting"
		}
		status.LastError = ""
		status.LastSyncAt = time.Now().UTC().Format(time.RFC3339)
		writeStatus()
		if sum.Pulled > 0 || sum.Pushed > 0 || sum.Deleted > 0 || sum.Merged > 0 || len(sum.Conflicts) > 0 {
			logger.Info("synced",
				"reason", reason,
				"pulled", sum.Pulled,
				"pushed", sum.Pushed,
				"deleted", sum.Deleted,
				"merged", sum.Merged,
				"conflicts", len(sum.Conflicts),
				"seq", sum.LastSeq,
			)
		}
	}

	// Initial sync before waiting on events.
	runFullSync("startup")

	sweepTicker := time.NewTicker(opts.SweepPeriod)
	defer sweepTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			logger.Info("daemon shutting down")
			return nil

		case <-wsConnected:
			logger.Info("websocket connected", "url", cfg.URL, "dir", cfg.Dir)
			status.State = "connected"
			writeStatus()
			runFullSync("ws-connect")

		case err := <-wsAuthErr:
			enterAuthError(err)

		case err := <-wsDisconnected:
			if authPaused.Load() {
				continue
			}
			status.State = "reconnecting"
			if err != nil {
				status.LastError = err.Error()
			}
			writeStatus()

		case <-wsWake:
			if authPaused.Load() || maxNotifiedSeq.Load() <= engine.LastSeq() {
				continue
			}
			var pullRes kbsync.PullResult
			err := withSyncLock(func() error {
				if maxNotifiedSeq.Load() <= engine.LastSeq() {
					return nil
				}
				var pullErr error
				pullRes, pullErr = engine.PullRemoteDetailed(ctx)
				if pullErr != nil {
					return pullErr
				}
				toPush := make([]string, 0, len(pullRes.Conflicts)+len(pullRes.Merged))
				toPush = append(toPush, pullRes.Conflicts...)
				toPush = append(toPush, pullRes.Merged...)
				if len(toPush) > 0 {
					if _, pushErr := engine.PushPaths(ctx, toPush); pushErr != nil && ctx.Err() == nil {
						if client.IsAuthError(pushErr) {
							return pushErr
						}
						logger.Warn("push conflict/merged files failed", "err", pushErr)
					}
				}
				return nil
			})
			if err != nil {
				if ctx.Err() == nil {
					if client.IsAuthError(err) {
						enterAuthError(err)
						continue
					}
					logger.Warn("pull on notify failed", "err", err)
					status.LastError = err.Error()
					writeStatus()
				}
				continue
			}
			status.LastError = ""
			status.LastSyncAt = time.Now().UTC().Format(time.RFC3339)
			writeStatus()
			if pullRes.Pulled > 0 || pullRes.Deleted > 0 || len(pullRes.Merged) > 0 || len(pullRes.Conflicts) > 0 {
				logger.Info("pulled live change",
					"pulled", pullRes.Pulled,
					"deleted", pullRes.Deleted,
					"merged", len(pullRes.Merged),
					"conflicts", len(pullRes.Conflicts),
					"seq", engine.LastSeq(),
				)
			}

		case batch, ok := <-watcher.Events():
			if !ok {
				return nil
			}
			if authPaused.Load() {
				continue
			}
			if batch.FullRescan {
				runFullSync("watch-rescan")
				continue
			}
			var sum kbsync.Summary
			err := withSyncLock(func() error {
				var pushErr error
				sum, pushErr = engine.PushPaths(ctx, batch.Paths)
				return pushErr
			})
			if err != nil {
				if ctx.Err() == nil {
					if client.IsAuthError(err) {
						enterAuthError(err)
						continue
					}
					logger.Warn("push failed", "paths", len(batch.Paths), "err", err)
					status.LastError = err.Error()
					writeStatus()
				}
				continue
			}
			status.LastError = ""
			status.LastSyncAt = time.Now().UTC().Format(time.RFC3339)
			writeStatus()
			if sum.Pushed > 0 || sum.Deleted > 0 || sum.Pulled > 0 || sum.Merged > 0 || len(sum.Conflicts) > 0 {
				logger.Info("pushed local change",
					"pushed", sum.Pushed,
					"deleted", sum.Deleted,
					"pulled", sum.Pulled,
					"merged", sum.Merged,
					"conflicts", len(sum.Conflicts),
					"seq", sum.LastSeq,
				)
			}

		case <-sweepTicker.C:
			if authPaused.Load() && time.Since(lastAuthProbe) < authRetryInterval {
				continue
			}
			runFullSync("safety-sweep")
		}
	}
}
