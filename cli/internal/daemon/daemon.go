package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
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

func mountKey(m config.DriveMount) string {
	return config.SanitizeDriveKey(m.ID, m.Slug)
}

func mountFingerprint(cfg config.Config, m config.DriveMount) string {
	return fmt.Sprintf("%s|%s|%s|%s|%s|%t|%d",
		m.URL,
		cfg.EffectiveToken(m),
		m.Dir,
		strings.ToLower(strings.TrimSpace(m.Scope)),
		strings.ToLower(strings.TrimSpace(m.Role)),
		m.IsReadOnly(),
		cfg.EffectiveMaxSyncFileBytesFor(m),
	)
}

func isForbiddenDriveError(err error) bool {
	var apiErr *client.APIError
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden && apiErr.Code == "forbidden_drive"
}

func Run(ctx context.Context, cfg config.Config, opts Options) error {
	initialMounts := activeMounts(cfg)
	if len(initialMounts) == 0 {
		return errors.New("CLANKER_DRIVE_URL and CLANKER_DRIVE_TOKEN must be configured (run 'clanker-drive login' or 'clanker-drive init')")
	}
	if err := config.ValidateMountDirs(initialMounts); err != nil {
		return err
	}
	for _, m := range initialMounts {
		if m.URL == "" || m.Token == "" {
			return fmt.Errorf("drive %q is missing url or token", m.DisplayName())
		}
		if err := client.ValidateBaseURL(m.URL); err != nil {
			return fmt.Errorf("drive %q: %w", m.DisplayName(), err)
		}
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

	// Hold daemon.lock (separate from per-drive sync.lock) so only one daemon runs per
	// stateDir while allowing one-shot `clanker-drive sync` invocations to run without deadlocking.
	daemonLock, err := acquireDaemonLockWithRetry(ctx, cfg.StateDir, 3*time.Second)
	if err != nil {
		return fmt.Errorf("another clanker-drive daemon is already running: %w", err)
	}
	defer daemonLock.Close()

	var statusMu sync.Mutex
	driveStatuses := make(map[string]DriveStatus)
	isMulti := cfg.IsMultiDrive()

	flushStatusLocked := func(finalStopped bool) {
		nowStr := time.Now().UTC().Format(time.RFC3339)
		st := Status{
			PID:       os.Getpid(),
			State:     "starting",
			UpdatedAt: nowStr,
		}
		if finalStopped {
			st.State = "stopped"
			for k, ds := range driveStatuses {
				ds.State = "stopped"
				ds.UpdatedAt = nowStr
				driveStatuses[k] = ds
			}
		}
		if !isMulti && len(driveStatuses) == 1 {
			for _, ds := range driveStatuses {
				st.State = ds.State
				st.URL = ds.URL
				st.Dir = ds.Dir
				st.LastSyncAt = ds.LastSyncAt
				st.LastSeq = ds.LastSeq
				st.Conflicts = ds.Conflicts
				st.SkippedFiles = ds.SkippedFiles
				st.LastError = ds.LastError
			}
		} else if len(driveStatuses) > 0 {
			st.Drives = make(map[string]DriveStatus, len(driveStatuses))
			allConnected := true
			anyAuthErr := false
			anyReconnecting := false
			var allConflicts []string
			for k, ds := range driveStatuses {
				st.Drives[k] = ds
				if ds.State != "connected" {
					allConnected = false
				}
				if ds.State == "auth_error" || ds.State == "access_revoked" {
					anyAuthErr = true
				}
				if ds.State == "reconnecting" {
					anyReconnecting = true
				}
				for _, c := range ds.Conflicts {
					allConflicts = append(allConflicts, ds.DisplayPrefix()+c)
				}
			}
			if !finalStopped {
				switch {
				case allConnected:
					st.State = "connected"
				case anyAuthErr:
					st.State = "auth_error"
				case anyReconnecting:
					st.State = "reconnecting"
				default:
					st.State = "starting"
				}
			}
			if len(allConflicts) > 0 {
				st.Conflicts = allConflicts
			}
		}
		WriteStatus(cfg.StateDir, st)
	}

	updateDriveStatus := func(key string, ds DriveStatus) {
		statusMu.Lock()
		driveStatuses[key] = ds
		flushStatusLocked(false)
		statusMu.Unlock()
	}

	defer func() {
		statusMu.Lock()
		flushStatusLocked(true)
		statusMu.Unlock()
	}()

	type runningWorker struct {
		fingerprint string
		cancel      context.CancelFunc
		done        chan struct{}
	}
	workers := make(map[string]*runningWorker)
	var workersWg sync.WaitGroup

	startWorker := func(curCfg config.Config, m config.DriveMount) {
		key := mountKey(m)
		wCtx, wCancel := context.WithCancel(ctx)
		done := make(chan struct{})
		w := &runningWorker{
			fingerprint: mountFingerprint(curCfg, m),
			cancel:      wCancel,
			done:        done,
		}
		workers[key] = w
		workersWg.Add(1)
		driveLogger := logger.With("drive", m.DisplayName(), "dir", m.Dir)
		go func() {
			defer workersWg.Done()
			defer close(done)
			if err := runDriveWorker(wCtx, curCfg, m, opts, driveLogger, func(ds DriveStatus) {
				updateDriveStatus(key, ds)
			}); err != nil && wCtx.Err() == nil {
				driveLogger.Error("drive worker exited with error", "err", err)
				statusMu.Lock()
				cur := driveStatuses[key]
				cur.State = "error"
				cur.LastError = err.Error()
				driveStatuses[key] = cur
				flushStatusLocked(false)
				statusMu.Unlock()
			}
		}()
	}

	stopWorker := func(key string) {
		w, ok := workers[key]
		if !ok {
			return
		}
		w.cancel()
		<-w.done
		delete(workers, key)
		statusMu.Lock()
		delete(driveStatuses, key)
		flushStatusLocked(false)
		statusMu.Unlock()
	}

	reconcile := func(nextCfg config.Config) {
		nextMounts := activeMounts(nextCfg)
		if err := config.ValidateMountDirs(nextMounts); err != nil {
			logger.Warn("ignoring invalid config reload", "err", err)
			return
		}
		statusMu.Lock()
		isMulti = nextCfg.IsMultiDrive()
		statusMu.Unlock()

		desired := make(map[string]config.DriveMount, len(nextMounts))
		for _, m := range nextMounts {
			if m.URL == "" || m.Token == "" {
				logger.Warn("skipping drive with missing url/token", "drive", m.DisplayName())
				continue
			}
			if err := client.ValidateBaseURL(m.URL); err != nil {
				logger.Warn("skipping drive with invalid url", "drive", m.DisplayName(), "err", err)
				continue
			}
			desired[mountKey(m)] = m
		}

		// Stop removed, changed, or already-exited workers first so locks/watchers are released before restart.
		for key, w := range workers {
			m, ok := desired[key]
			exited := false
			select {
			case <-w.done:
				exited = true
			default:
			}
			if !ok || exited || w.fingerprint != mountFingerprint(nextCfg, m) {
				logger.Info("stopping drive worker", "drive_key", key, "exited", exited)
				stopWorker(key)
			}
		}
		for key, m := range desired {
			if _, ok := workers[key]; !ok {
				logger.Info("starting drive worker", "drive", m.DisplayName(), "dir", m.Dir, "scope", m.Scope)
				startWorker(nextCfg, m)
			}
		}
	}

	for _, m := range initialMounts {
		startWorker(cfg, m)
	}

	reloadCh, stopReload := notifyReloadSignals()
	defer stopReload()

	for {
		select {
		case <-ctx.Done():
			logger.Info("daemon shutting down")
			for _, w := range workers {
				w.cancel()
			}
			workersWg.Wait()
			return nil

		case <-reloadCh:
			logger.Info("received SIGHUP; reloading config")
			nextCfg, err := config.Load()
			if err != nil {
				logger.Warn("failed to reload config", "err", err)
				continue
			}
			nextCfg.StateDir = cfg.StateDir
			reconcile(nextCfg)
		}
	}
}

func (ds DriveStatus) DisplayPrefix() string {
	if ds.Slug != "" {
		if ds.IsShared {
			return "shared/" + ds.Slug + ":"
		}
		return ds.Slug + ":"
	}
	return ""
}

func activeMounts(cfg config.Config) []config.DriveMount {
	all := cfg.EffectiveMounts()
	var out []config.DriveMount
	for _, m := range all {
		if m.Paused {
			continue
		}
		out = append(out, m)
	}
	return out
}

func runDriveWorker(
	ctx context.Context,
	cfg config.Config,
	mount config.DriveMount,
	opts Options,
	logger *slog.Logger,
	onStatus func(DriveStatus),
) error {
	if err := os.MkdirAll(mount.Dir, 0o755); err != nil {
		return err
	}

	driveStateDir := cfg.DriveStateDir(mount)
	api := client.New(mount.URL, mount.Token)
	engine, err := kbsync.NewEngine(api, mount.Dir, driveStateDir, cfg.Device)
	if err != nil {
		return err
	}
	engine.MaxSyncFileBytes = cfg.EffectiveMaxSyncFileBytesFor(mount)
	engine.ReadOnly = mount.IsReadOnly()

	// Acquire per-drive sync.lock around each sync pass and reload manifest so concurrent
	// `clanker-drive sync` calls never race or clobber manifest.json.
	withSyncLock := func(fn func() error) error {
		lock, err := kbsync.AcquireLock(driveStateDir, false)
		if err != nil {
			return err
		}
		defer lock.Close()
		// The worker may have been stopped (SIGHUP reload) while it waited for the lock, e.g. by
		// `login` switching this drive to the cloud: don't run a pass on a mount that's gone.
		if err := ctx.Err(); err != nil {
			return err
		}
		m, err := kbsync.LoadManifest(driveStateDir)
		if err != nil {
			return err
		}
		engine.Manifest = m
		return fn()
	}

	initialScope := mount.Scope
	if initialScope == "" {
		if engine.ReadOnly {
			initialScope = "ro"
		} else {
			initialScope = "rw"
		}
	}

	status := DriveStatus{
		ID:        mount.ID,
		Slug:      mount.Slug,
		Name:      mount.Name,
		Role:      mount.Role,
		Scope:     initialScope,
		IsShared:  mount.IsShared,
		State:     "starting",
		URL:       mount.URL,
		Dir:       mount.Dir,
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
		onStatus(status)
	}
	writeStatus()

	var (
		watcher     *watch.Watcher
		cancelWatch context.CancelFunc
		watchCh     <-chan watch.Batch
	)
	stopWatcher := func() {
		if cancelWatch != nil {
			cancelWatch()
			cancelWatch = nil
		}
		if watcher != nil {
			_ = watcher.Close()
			watcher = nil
		}
		watchCh = nil
	}
	defer stopWatcher()

	ensureWatcher := func(readOnly bool) error {
		if readOnly {
			stopWatcher()
			return nil
		}
		if watcher != nil {
			return nil
		}
		w, err := watch.New(mount.Dir, opts.Debounce, logger)
		if err != nil {
			return fmt.Errorf("start file watcher: %w", err)
		}
		wCtx, wCancel := context.WithCancel(ctx)
		watcher = w
		cancelWatch = wCancel
		watchCh = w.Events()
		go w.Run(wCtx)
		return nil
	}

	configReadOnly := mount.IsReadOnly()
	applyScope := func(scope string) {
		scope = strings.ToLower(strings.TrimSpace(scope))
		if scope != "ro" && scope != "rw" {
			return
		}
		ro := configReadOnly || scope == "ro"
		effectiveScope := scope
		if ro {
			effectiveScope = "ro"
		}
		if ro != engine.ReadOnly || status.Scope != effectiveScope {
			logger.Info("drive access scope updated", "scope", effectiveScope)
		}
		engine.ReadOnly = ro
		status.Scope = effectiveScope
		if err := ensureWatcher(ro); err != nil {
			logger.Warn("failed to update file watcher for scope", "scope", effectiveScope, "err", err)
		}
	}

	// Best-effort startup health check to discover server-side ro/rw scope before starting watcher.
	{
		hCtx, hCancel := context.WithTimeout(ctx, 5*time.Second)
		if h, hErr := api.Health(hCtx); hErr == nil && h.Scope != "" {
			applyScope(h.Scope)
		}
		hCancel()
	}
	if err := ensureWatcher(engine.ReadOnly); err != nil {
		return err
	}

	wsConnected := make(chan struct{}, 1)
	wsWake := make(chan struct{}, 1)
	wsDisconnected := make(chan error, 4)
	wsAuthErr := make(chan error, 4)
	wsScopeUpdate := make(chan string, 4)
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
			if client.IsAuthError(err) || isForbiddenDriveError(err) {
				// Probe /v1/health once: if the server closed our WS with 4001 because our role
				// changed (e.g., editor -> viewer) while our device token is still valid, /v1/health
				// succeeds with the new scope and we can reconnect immediately instead of pausing 15m.
				probeCtx, probeCancel := context.WithTimeout(ctx, 5*time.Second)
				h, probeErr := api.Health(probeCtx)
				probeCancel()
				if probeErr == nil {
					if h.Scope != "" {
						select {
						case wsScopeUpdate <- h.Scope:
						default:
						}
					}
					logger.Info("websocket closed by server but token remains valid; reconnecting", "scope", h.Scope)
					timer := time.NewTimer(1 * time.Second)
					select {
					case <-ctx.Done():
						timer.Stop()
						return
					case <-timer.C:
					}
					continue
				}
				authPaused.Store(true)
				select {
				case wsAuthErr <- probeErr:
				default:
				}
				logger.Warn("authentication revoked or expired; pausing reconnects", "retry_in", authRetryInterval, "err", probeErr)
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
	const accessRevokedMessage = "Access to this drive was revoked; run 'clanker-drive drives unmount'"
	var lastAuthProbe time.Time
	enterAuthError := func(err error) {
		authPaused.Store(true)
		lastAuthProbe = time.Now()
		if isForbiddenDriveError(err) {
			status.State = "access_revoked"
			status.LastError = accessRevokedMessage
		} else {
			status.State = "auth_error"
			status.LastError = authErrMessage
		}
		writeStatus()
		logger.Warn("drive paused due to auth/access error", "state", status.State, "err", err)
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
				if client.IsWriteForbiddenError(err) {
					applyScope("ro")
					status.LastError = ""
					writeStatus()
					return
				}
				if client.IsAuthError(err) || isForbiddenDriveError(err) {
					enterAuthError(err)
					return
				}
				logger.Warn("sync failed", "reason", reason, "err", err)
				status.LastError = err.Error()
				writeStatus()
			}
			return
		}
		if authPaused.Swap(false) && (status.State == "auth_error" || status.State == "access_revoked") {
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
			return nil

		case newScope := <-wsScopeUpdate:
			applyScope(newScope)
			writeStatus()

		case <-wsConnected:
			logger.Info("websocket connected", "url", mount.URL, "dir", mount.Dir, "scope", status.Scope)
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
				if engine.ReadOnly {
					return nil
				}
				toPush := make([]string, 0, len(pullRes.Conflicts)+len(pullRes.Merged))
				toPush = append(toPush, pullRes.Conflicts...)
				toPush = append(toPush, pullRes.Merged...)
				if len(toPush) > 0 {
					if _, pushErr := engine.PushPaths(ctx, toPush); pushErr != nil && ctx.Err() == nil {
						if client.IsWriteForbiddenError(pushErr) {
							return pushErr
						}
						if client.IsAuthError(pushErr) || isForbiddenDriveError(pushErr) {
							return pushErr
						}
						logger.Warn("push conflict/merged files failed", "err", pushErr)
					}
				}
				return nil
			})
			if err != nil {
				if ctx.Err() == nil {
					if client.IsWriteForbiddenError(err) {
						applyScope("ro")
						status.LastError = ""
						writeStatus()
						continue
					}
					if client.IsAuthError(err) || isForbiddenDriveError(err) {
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

		case batch, ok := <-watchCh:
			if !ok {
				watchCh = nil
				continue
			}
			if authPaused.Load() || engine.ReadOnly {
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
					if client.IsWriteForbiddenError(err) {
						applyScope("ro")
						status.LastError = ""
						writeStatus()
						continue
					}
					if client.IsAuthError(err) || isForbiddenDriveError(err) {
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
