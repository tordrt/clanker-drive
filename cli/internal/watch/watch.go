package watch

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	kbsync "clanker-drive/internal/sync"
	"github.com/fsnotify/fsnotify"
)

type Batch struct {
	Paths      []string
	FullRescan bool
}

type Watcher struct {
	root        string
	debounce    time.Duration
	fsw         *fsnotify.Watcher
	watchedDirs map[string]struct{}
	ignore      *kbsync.IgnoreMatcher
	out         chan Batch
	logger      *slog.Logger
}

func New(root string, debounce time.Duration, logger *slog.Logger) (*Watcher, error) {
	if debounce <= 0 {
		debounce = 250 * time.Millisecond
	}
	if logger == nil {
		logger = slog.Default()
	}
	fsw, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, err
	}
	cleanRoot := filepath.Clean(root)
	w := &Watcher{
		root:        cleanRoot,
		debounce:    debounce,
		fsw:         fsw,
		watchedDirs: make(map[string]struct{}),
		ignore:      kbsync.LoadIgnoreFile(cleanRoot),
		out:         make(chan Batch, 16),
		logger:      logger,
	}
	if err := w.addDirRecursive(w.root, nil); err != nil {
		_ = fsw.Close()
		return nil, err
	}
	return w, nil
}

func (w *Watcher) Events() <-chan Batch {
	return w.out
}

func (w *Watcher) Close() error {
	return w.fsw.Close()
}

func (w *Watcher) relPath(abs string, isDir bool) (string, bool) {
	rel, err := filepath.Rel(w.root, abs)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
		return "", false
	}
	if w.ignore.Match(rel, isDir) {
		return "", false
	}
	return rel, true
}

// addDirRecursive adds fsnotify watches to dir and its subdirectories.
// Importantly, it calls fsw.Add(dir) BEFORE scanning dir's children so files
// written immediately after mkdir are never missed.
func (w *Watcher) addDirRecursive(dir string, discoveredFiles *[]string) error {
	dir = filepath.Clean(dir)
	if dir != w.root {
		if _, ok := w.relPath(dir, true); !ok {
			return nil
		}
	}
	info, err := os.Lstat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil
	}

	if _, exists := w.watchedDirs[dir]; !exists {
		if err := w.fsw.Add(dir); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		w.watchedDirs[dir] = struct{}{}
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		child := filepath.Join(dir, name)
		rel, ok := w.relPath(child, entry.IsDir())
		if !ok {
			continue
		}
		if entry.IsDir() {
			if err := w.addDirRecursive(child, discoveredFiles); err != nil {
				w.logger.Warn("watch add subdir failed", "dir", child, "err", err)
			}
		} else if discoveredFiles != nil {
			*discoveredFiles = append(*discoveredFiles, rel)
		}
	}
	return nil
}

func (w *Watcher) removeDirPrefix(dir string) bool {
	dir = filepath.Clean(dir)
	prefix := dir + string(filepath.Separator)
	removed := false
	for watched := range w.watchedDirs {
		if watched == dir || strings.HasPrefix(watched, prefix) {
			_ = w.fsw.Remove(watched)
			delete(w.watchedDirs, watched)
			removed = true
		}
	}
	return removed
}

func (w *Watcher) rewalkWatches() {
	// Prune watches on directories that are now ignored or no longer exist.
	for watched := range w.watchedDirs {
		if watched == w.root {
			continue
		}
		if _, ok := w.relPath(watched, true); !ok {
			_ = w.fsw.Remove(watched)
			delete(w.watchedDirs, watched)
			continue
		}
		if info, statErr := os.Lstat(watched); statErr != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			_ = w.fsw.Remove(watched)
			delete(w.watchedDirs, watched)
		}
	}

	_ = filepath.WalkDir(w.root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || p == w.root {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if _, ok := w.relPath(p, d.IsDir()); !ok {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if _, ok := w.watchedDirs[p]; !ok {
				if addErr := w.fsw.Add(p); addErr == nil {
					w.watchedDirs[p] = struct{}{}
				}
			}
		}
		return nil
	})
}

func (w *Watcher) Run(ctx context.Context) {
	defer close(w.out)

	pending := make(map[string]struct{})
	fullRescan := false
	ignoreDirty := false
	var timer *time.Timer
	var timerCh <-chan time.Time

	armTimer := func() {
		if timer == nil {
			timer = time.NewTimer(w.debounce)
		} else {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(w.debounce)
		}
		timerCh = timer.C
	}

	flush := func() {
		if ignoreDirty {
			w.ignore = kbsync.LoadIgnoreFile(w.root)
			w.rewalkWatches()
			ignoreDirty = false
		}
		if !fullRescan && len(pending) == 0 {
			return
		}
		batch := Batch{FullRescan: fullRescan}
		if !fullRescan {
			batch.Paths = make([]string, 0, len(pending))
			for p := range pending {
				batch.Paths = append(batch.Paths, p)
			}
		}
		pending = make(map[string]struct{})
		fullRescan = false
		timerCh = nil
		select {
		case w.out <- batch:
		case <-ctx.Done():
		}
	}

	for {
		select {
		case <-ctx.Done():
			if timer != nil {
				timer.Stop()
			}
			return

		case <-timerCh:
			flush()

		case err, ok := <-w.fsw.Errors:
			if !ok {
				return
			}
			w.logger.Warn("fsnotify error", "err", err)
			if errors.Is(err, fsnotify.ErrEventOverflow) {
				w.rewalkWatches()
				fullRescan = true
				armTimer()
			}

		case ev, ok := <-w.fsw.Events:
			if !ok {
				return
			}
			abs := filepath.Clean(ev.Name)
			if abs == w.root {
				continue
			}

			// Handle directory remove/rename (fixes Linux inotify stale-prefix watches).
			if ev.Has(fsnotify.Remove) || ev.Has(fsnotify.Rename) {
				if w.removeDirPrefix(abs) {
					w.rewalkWatches()
					fullRescan = true
					armTimer()
					continue
				}
			}

			// Reload `.clankerignore` (debounced) when edited, created, or removed.
			if rawRel, relErr := filepath.Rel(w.root, abs); relErr == nil &&
				strings.EqualFold(filepath.ToSlash(rawRel), kbsync.IgnoreFileName) {
				ignoreDirty = true
				fullRescan = true
				armTimer()
				continue
			}

			// Handle newly created or renamed-in directories.
			if ev.Has(fsnotify.Create) {
				if info, statErr := os.Lstat(abs); statErr == nil {
					if info.Mode()&os.ModeSymlink != 0 {
						continue
					}
					if info.IsDir() {
						if _, ok := w.relPath(abs, true); !ok {
							continue
						}
						var found []string
						if err := w.addDirRecursive(abs, &found); err != nil {
							w.logger.Warn("watch add dir failed", "dir", abs, "err", err)
						}
						for _, f := range found {
							pending[f] = struct{}{}
						}
						if len(found) > 0 {
							armTimer()
						}
						continue
					}
				}
			}

			rel, ok := w.relPath(abs, false)
			if !ok {
				continue
			}

			if ev.Has(fsnotify.Create) || ev.Has(fsnotify.Write) || ev.Has(fsnotify.Remove) || ev.Has(fsnotify.Rename) {
				pending[rel] = struct{}{}
				armTimer()
			}
		}
	}
}
