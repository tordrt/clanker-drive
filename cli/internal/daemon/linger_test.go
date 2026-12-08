package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestLingerStatusReadsLogindDir(t *testing.T) {
	if runtime.GOOS != "linux" {
		if _, known := LingerStatus(); known {
			t.Fatal("lingering must be unknown off Linux")
		}
		return
	}
	name := currentUsername()
	if name == "" {
		t.Skip("no current user")
	}
	dir := t.TempDir()
	old := lingerDir
	lingerDir = dir
	t.Cleanup(func() { lingerDir = old })

	if enabled, known := LingerStatus(); !known || enabled {
		t.Fatalf("empty dir: enabled=%v known=%v", enabled, known)
	}
	if err := os.WriteFile(filepath.Join(dir, name), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if enabled, known := LingerStatus(); !known || !enabled {
		t.Fatalf("marker present: enabled=%v known=%v", enabled, known)
	}

	if os.Geteuid() != 0 {
		if err := os.Chmod(dir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
		if enabled, known := LingerStatus(); known || enabled {
			t.Fatalf("unreadable dir must be unknown: enabled=%v known=%v", enabled, known)
		}
	}
}
