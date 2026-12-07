package watch

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestWatcherNestedMkdirAndRename(t *testing.T) {
	dir := t.TempDir()
	w, err := New(dir, 60*time.Millisecond, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go w.Run(ctx)

	// 1. Write ignored temp file — should NOT trigger an event.
	_ = os.WriteFile(filepath.Join(dir, ".cd-tmp-123"), []byte("tmp"), 0o644)

	// 2. Create nested directory + file immediately (mkdir+write race check).
	nested := filepath.Join(dir, "projects", "acme")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "notes.md"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}

	select {
	case batch := <-w.Events():
		want := filepath.Join("projects", "acme", "notes.md")
		if !batch.FullRescan && !slices.Contains(batch.Paths, want) {
			t.Fatalf("expected %q in batch %+v", want, batch)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for nested file event")
	}

	// 3. Rename directory -> must trigger FullRescan to fix Linux inotify prefix.
	if err := os.Rename(nested, filepath.Join(dir, "projects", "beta")); err != nil {
		t.Fatal(err)
	}
	select {
	case batch := <-w.Events():
		if !batch.FullRescan {
			t.Fatalf("expected FullRescan on directory rename, got %+v", batch)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for rename rescan")
	}
}

func TestWatcherReloadsClankerIgnoreAndPrunesWatches(t *testing.T) {
	dir := t.TempDir()
	// Start with an initially watched dir `scratch/sub/` and an initially ignored dir `.obsidian/`.
	scratchDir := filepath.Join(dir, "scratch")
	scratchSub := filepath.Join(scratchDir, "sub")
	obsDir := filepath.Join(dir, ".obsidian")
	if err := os.MkdirAll(scratchSub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(obsDir, 0o755); err != nil {
		t.Fatal(err)
	}

	w, err := New(dir, 50*time.Millisecond, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go w.Run(ctx)

	// Write `.clankerignore` that ignores `scratch/` and un-ignores `.obsidian/`.
	if err := os.WriteFile(filepath.Join(dir, ".clankerignore"), []byte("scratch/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case batch := <-w.Events():
		if !batch.FullRescan {
			t.Fatalf("expected FullRescan when .clankerignore changes, got %+v", batch)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for .clankerignore reload")
	}

	// Newly un-ignored `.obsidian/` should now emit events.
	if err := os.WriteFile(filepath.Join(obsDir, "app.json"), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case batch := <-w.Events():
		want := filepath.Join(".obsidian", "app.json")
		if !batch.FullRescan && !slices.Contains(batch.Paths, want) {
			t.Fatalf("expected %q in batch %+v", want, batch)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for un-ignored .obsidian/app.json event")
	}

	// Newly ignored `scratch/` and `scratch/sub` should have been pruned from watchedDirs so
	// mutating or removing `scratch/sub` emits no events and triggers no FullRescan.
	if err := os.RemoveAll(scratchSub); err != nil {
		t.Fatal(err)
	}
	select {
	case batch := <-w.Events():
		t.Fatalf("unexpected event after removing newly ignored subdir: %+v", batch)
	case <-time.After(250 * time.Millisecond):
	}
}
