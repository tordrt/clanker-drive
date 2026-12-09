package sync

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"clanker-drive/internal/client"
)

func remoteMeta(path, content string) client.FileMeta {
	return client.FileMeta{Path: path, Hash: SHA256Hex([]byte(content)), Size: int64(len(content))}
}

func TestCompareWithRemoteGroups(t *testing.T) {
	dir := t.TempDir()
	write := func(rel, content string) {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		_ = os.MkdirAll(filepath.Dir(full), 0o755)
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("same.md", "same\n")
	write("notes/only-here.md", "local only\n")
	write("differ-size.md", "local longer content\n")
	write("differ-hash.md", "aaaa\n")
	write(".obsidian/workspace.json", "ignored\n")
	write("CLANKER-DRIVE-MOVED.md", "moved note\n")
	_ = os.Symlink("/etc/hosts", filepath.Join(dir, "link.md"))

	remote := []client.FileMeta{
		remoteMeta("same.md", "same\n"),
		remoteMeta("cloud-only.md", "cloud\n"),
		remoteMeta("differ-size.md", "short\n"),
		remoteMeta("differ-hash.md", "bbbb\n"),
		{Path: "deleted.md", Deleted: true},
	}

	res, err := CompareWithRemote(dir, remote, CompareOptions{Exclude: map[string]bool{"CLANKER-DRIVE-MOVED.md": true}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(res.Identical, []string{"same.md"}) {
		t.Errorf("identical = %v", res.Identical)
	}
	if !reflect.DeepEqual(res.LocalOnly, []string{"notes/only-here.md"}) {
		t.Errorf("local only = %v", res.LocalOnly)
	}
	if !reflect.DeepEqual(res.RemoteOnly, []string{"cloud-only.md"}) {
		t.Errorf("remote only = %v", res.RemoteOnly)
	}
	if !reflect.DeepEqual(res.Differ, []string{"differ-hash.md", "differ-size.md"}) {
		t.Errorf("differ = %v", res.Differ)
	}
	if res.LocalFiles != 4 || res.RemoteFiles != 4 {
		t.Errorf("local/remote files = %d/%d, want 4/4", res.LocalFiles, res.RemoteFiles)
	}
	wantUpload := int64(len("local only\n") + len("local longer content\n") + len("aaaa\n"))
	if res.UploadBytes != wantUpload {
		t.Errorf("upload bytes = %d, want %d", res.UploadBytes, wantUpload)
	}
	if res.LocalSizes["notes/only-here.md"] != int64(len("local only\n")) {
		t.Errorf("local sizes = %v", res.LocalSizes)
	}
	if _, ok := res.LocalSizes["same.md"]; ok {
		t.Errorf("identical file must not be counted for upload")
	}
}

func TestCompareWithRemoteMissingDir(t *testing.T) {
	res, err := CompareWithRemote(filepath.Join(t.TempDir(), "nope"), []client.FileMeta{remoteMeta("a.md", "a")}, CompareOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !res.LocalEmpty() || res.RemoteEmpty() || !reflect.DeepEqual(res.RemoteOnly, []string{"a.md"}) {
		t.Fatalf("unexpected result: %+v", res)
	}
}
