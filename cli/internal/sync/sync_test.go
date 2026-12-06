package sync

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	gosync "sync"
	"testing"
	"time"

	"clanker-drive/internal/client"
)

type mockServer struct {
	mu       gosync.Mutex
	seq      int64
	files    map[string]client.FileRecord
	putHits  int
	moveHits int
	ops      []string
}

func newMockServer() (*mockServer, *httptest.Server) {
	ms := &mockServer{
		files: make(map[string]client.FileRecord),
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ms.mu.Lock()
		defer ms.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/changes":
			var since int64
			if v := r.URL.Query().Get("since"); v != "" {
				_ = json.Unmarshal([]byte(v), &since)
			}
			var out []client.FileRecord
			for _, rec := range ms.files {
				if rec.Seq > since {
					out = append(out, rec)
				}
			}
			_ = json.NewEncoder(w).Encode(client.ChangesResponse{
				Changes:   out,
				LatestSeq: ms.seq,
				HasMore:   false,
			})

		case r.Method == http.MethodPut && r.URL.Path == "/v1/file":
			ms.putHits++
			var body struct {
				Path    string `json:"path"`
				Content string `json:"content"`
				BaseSeq *int64 `json:"base_seq"`
				Force   bool   `json:"force"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			ms.ops = append(ms.ops, "PUT:"+body.Path)
			h := SHA256Hex([]byte(body.Content))
			existing, exists := ms.files[body.Path]
			if !body.Force && body.BaseSeq != nil {
				bs := *body.BaseSeq
				if bs == 0 {
					if exists && !existing.Deleted {
						if existing.Hash == h {
							existing.Unchanged = true
							_ = json.NewEncoder(w).Encode(existing)
							return
						}
						w.WriteHeader(409)
						_ = json.NewEncoder(w).Encode(map[string]any{
							"error": map[string]any{
								"code":    "conflict",
								"message": "already exists",
								"details": map[string]any{"current": existing},
							},
						})
						return
					}
				} else {
					if !exists || existing.Deleted || existing.Seq != bs {
						if exists && !existing.Deleted && existing.Hash == h {
							existing.Unchanged = true
							_ = json.NewEncoder(w).Encode(existing)
							return
						}
						w.WriteHeader(409)
						var cur any = existing
						if !exists {
							cur = nil
						}
						_ = json.NewEncoder(w).Encode(map[string]any{
							"error": map[string]any{
								"code":    "conflict",
								"message": "seq mismatch",
								"details": map[string]any{"current": cur},
							},
						})
						return
					}
				}
			}
			ms.seq++
			rec := client.FileRecord{
				FileMeta: client.FileMeta{
					Path:      body.Path,
					Hash:      h,
					Size:      len(body.Content),
					Seq:       ms.seq,
					Deleted:   false,
					UpdatedAt: time.Now().UTC().Format(time.RFC3339),
					UpdatedBy: "test",
				},
				Content: body.Content,
			}
			ms.files[body.Path] = rec
			_ = json.NewEncoder(w).Encode(rec)

		case r.Method == http.MethodDelete && r.URL.Path == "/v1/file":
			p := r.URL.Query().Get("path")
			ms.ops = append(ms.ops, "DEL:"+p)
			ms.seq++
			rec := client.FileRecord{
				FileMeta: client.FileMeta{
					Path:      p,
					Seq:       ms.seq,
					Deleted:   true,
					UpdatedAt: time.Now().UTC().Format(time.RFC3339),
					UpdatedBy: "test",
				},
			}
			ms.files[p] = rec
			_ = json.NewEncoder(w).Encode(client.DeleteResponse{Path: p, Seq: ms.seq, Deleted: true})

		case r.Method == http.MethodPost && r.URL.Path == "/v1/move":
			ms.moveHits++
			var body struct {
				From    string `json:"from"`
				To      string `json:"to"`
				BaseSeq *int64 `json:"base_seq"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			ms.ops = append(ms.ops, "MOV:"+body.From+"->"+body.To)
			src, ok := ms.files[body.From]
			if !ok || src.Deleted {
				w.WriteHeader(404)
				return
			}
			if body.BaseSeq != nil && src.Seq != *body.BaseSeq {
				w.WriteHeader(409)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "conflict",
						"message": "source changed",
						"details": map[string]any{"current": src},
					},
				})
				return
			}
			ms.seq++
			ms.files[body.From] = client.FileRecord{FileMeta: client.FileMeta{Path: body.From, Seq: ms.seq, Deleted: true}}
			ms.seq++
			dst := src
			dst.Path = body.To
			dst.Seq = ms.seq
			dst.Deleted = false
			ms.files[body.To] = dst
			_ = json.NewEncoder(w).Encode(client.MoveResponse{From: body.From, To: body.To, File: dst})

		default:
			w.WriteHeader(404)
		}
	}))
	return ms, srv
}

func TestInboundChangeDoesNotBlindlyOverwriteDirtyLocalFile(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}
	eng.Now = func() time.Time { return time.Date(2026, 12, 6, 17, 0, 0, 0, time.UTC) }

	// Seed initial synced file.
	if err := os.WriteFile(filepath.Join(dir, "doc.md"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Simulate remote change AND dirty unsynced local edit simultaneously.
	ms.mu.Lock()
	ms.seq++
	ms.files["doc.md"] = client.FileRecord{
		FileMeta: client.FileMeta{
			Path: "doc.md",
			Hash: SHA256Hex([]byte("remote-v2\n")),
			Size: len("remote-v2\n"),
			Seq:  ms.seq,
		},
		Content: "remote-v2\n",
	}
	ms.mu.Unlock()

	if err := os.WriteFile(filepath.Join(dir, "doc.md"), []byte("local-dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Conflicts) != 1 {
		t.Fatalf("expected 1 conflict, got %v", sum.Conflicts)
	}

	// doc.md should now have remote-v2, and conflict file should preserve local-dirty.
	gotDoc, _ := os.ReadFile(filepath.Join(dir, "doc.md"))
	if string(gotDoc) != "remote-v2\n" {
		t.Fatalf("expected doc.md to have remote-v2, got %q", string(gotDoc))
	}
	gotConflict, _ := os.ReadFile(filepath.Join(dir, sum.Conflicts[0]))
	if string(gotConflict) != "local-dirty\n" {
		t.Fatalf("expected conflict file to preserve local-dirty, got %q", string(gotConflict))
	}

	// Conflict file must also have been pushed to server!
	ms.mu.Lock()
	_, pushedConflict := ms.files[sum.Conflicts[0]]
	ms.mu.Unlock()
	if !pushedConflict {
		t.Fatalf("expected conflict file %q to be pushed to server", sum.Conflicts[0])
	}
}

func TestRemoteDeletePreservesDirtyLocalEdit(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "note.md"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Remote tombstones note.md while local edits it.
	ms.mu.Lock()
	ms.seq++
	ms.files["note.md"] = client.FileRecord{
		FileMeta: client.FileMeta{Path: "note.md", Seq: ms.seq, Deleted: true},
	}
	ms.mu.Unlock()

	if err := os.WriteFile(filepath.Join(dir, "note.md"), []byte("important local edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Local edit must survive and resurrect on server!
	got, err := os.ReadFile(filepath.Join(dir, "note.md"))
	if err != nil {
		t.Fatalf("local edit was deleted: %v", err)
	}
	if string(got) != "important local edit\n" {
		t.Fatalf("unexpected content: %q", string(got))
	}
	ms.mu.Lock()
	srvRec := ms.files["note.md"]
	ms.mu.Unlock()
	if srvRec.Deleted || srvRec.Content != "important local edit\n" {
		t.Fatalf("expected server to resurrect local edit, got %+v", srvRec)
	}
}

func TestSkipsSymlinksNonUTF8AndNoEchoLoop(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	// Valid file, non-UTF8 binary, and symlink.
	_ = os.WriteFile(filepath.Join(dir, "ok.md"), []byte("hello\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "bin.dat"), []byte{0xff, 0xfe, 0x00, 0x01}, 0o644)
	_ = os.Symlink("/etc/hosts", filepath.Join(dir, "link.md"))

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum.Pushed != 1 {
		t.Fatalf("expected 1 push, got %d", sum.Pushed)
	}
	if !strings.Contains(sum.Skipped["bin.dat"], "non-utf8") {
		t.Fatalf("expected bin.dat skipped as non-utf8, got %v", sum.Skipped)
	}
	if sum.Skipped["link.md"] != "symlink" {
		t.Fatalf("expected link.md skipped as symlink, got %v", sum.Skipped)
	}

	// Second sync with no changes must issue ZERO PUTs (no echo loop).
	ms.mu.Lock()
	hitsBefore := ms.putHits
	ms.mu.Unlock()

	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	hitsAfter := ms.putHits
	ms.mu.Unlock()
	if hitsAfter != hitsBefore {
		t.Fatalf("echo loop detected: putHits grew from %d to %d", hitsBefore, hitsAfter)
	}
}

func TestBlocksRemotePathTraversalAndIntermediateSymlinkEscape(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	parent := t.TempDir()
	dir := filepath.Join(parent, "kb")
	outside := filepath.Join(parent, "outside")
	stateDir := t.TempDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("top-secret"), 0o600)
	_ = os.Symlink(outside, filepath.Join(dir, "ref"))

	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	// Malicious server returns traversal path + path inside symlinked dir + valid file.
	ms.mu.Lock()
	ms.seq++
	ms.files["../outside/pwn.txt"] = client.FileRecord{
		FileMeta: client.FileMeta{Path: "../outside/pwn.txt", Hash: SHA256Hex([]byte("pwned")), Size: 5, Seq: ms.seq},
		Content:  "pwned",
	}
	ms.seq++
	ms.files["ref/pwn2.txt"] = client.FileRecord{
		FileMeta: client.FileMeta{Path: "ref/pwn2.txt", Hash: SHA256Hex([]byte("pwned2")), Size: 6, Seq: ms.seq},
		Content:  "pwned2",
	}
	ms.seq++
	ms.files["good.md"] = client.FileRecord{
		FileMeta: client.FileMeta{Path: "good.md", Hash: SHA256Hex([]byte("ok\n")), Size: 3, Seq: ms.seq},
		Content:  "ok\n",
	}
	ms.mu.Unlock()

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(sum.Skipped["../outside/pwn.txt"], "invalid-remote-path:") {
		t.Fatalf("expected invalid-remote-path preserved in Summary.Skipped, got %v", sum.Skipped)
	}

	if _, err := os.Stat(filepath.Join(outside, "pwn.txt")); !os.IsNotExist(err) {
		t.Fatalf("path traversal escaped SyncDir!")
	}
	if _, err := os.Stat(filepath.Join(outside, "pwn2.txt")); !os.IsNotExist(err) {
		t.Fatalf("intermediate symlink allowed write outside SyncDir!")
	}
	gotGood, err := os.ReadFile(filepath.Join(dir, "good.md"))
	if err != nil || string(gotGood) != "ok\n" {
		t.Fatalf("valid file should still sync after skipping invalid remote paths: %v %q", err, string(gotGood))
	}

	// PushPaths on a path inside a symlinked directory must NOT exfiltrate outside files.
	if _, err := eng.PushPaths(context.Background(), []string{"ref/secret.txt"}); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	_, leaked := ms.files["ref/secret.txt"]
	ms.mu.Unlock()
	if leaked {
		t.Fatalf("intermediate symlink allowed exfiltration of outside/secret.txt!")
	}
}

func TestLocalCaseOnlyRenameUsesMoveAndDeleteRunsBeforeCreate(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	_ = os.WriteFile(filepath.Join(dir, "Notes.md"), []byte("hello\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "item"), []byte("old-file\n"), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Case-only rename Notes.md -> notes.md, plus file-to-dir replacement item -> item/child.md.
	if err := os.Rename(filepath.Join(dir, "Notes.md"), filepath.Join(dir, "notes.md")); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(filepath.Join(dir, "item"))
	_ = os.MkdirAll(filepath.Join(dir, "item"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "item", "child.md"), []byte("child\n"), 0o644)

	ms.mu.Lock()
	ms.ops = nil
	ms.mu.Unlock()

	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	ms.mu.Lock()
	defer ms.mu.Unlock()
	if ms.moveHits != 1 {
		t.Fatalf("expected 1 POST /v1/move for case-only rename, got %d (ops=%v)", ms.moveHits, ms.ops)
	}
	if rec, ok := ms.files["notes.md"]; !ok || rec.Deleted || rec.Content != "hello\n" {
		t.Fatalf("expected notes.md live after case-only rename, got %+v", rec)
	}
	// Verify DEL:item ran BEFORE PUT:item/child.md.
	delIdx, putIdx := -1, -1
	for i, op := range ms.ops {
		if op == "DEL:item" {
			delIdx = i
		}
		if op == "PUT:item/child.md" {
			putIdx = i
		}
	}
	if delIdx == -1 || putIdx == -1 || delIdx > putIdx {
		t.Fatalf("expected DEL:item before PUT:item/child.md, got ops=%v", ms.ops)
	}
}

func TestPushHandles409WithNullCurrentAndPullRejectsHashMismatch(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	_ = os.WriteFile(filepath.Join(dir, "a.md"), []byte("v1\n"), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Simulate server losing the file completely (409 conflict with current: null) while local edits it.
	ms.mu.Lock()
	delete(ms.files, "a.md")
	ms.mu.Unlock()
	_ = os.WriteFile(filepath.Join(dir, "a.md"), []byte("v2\n"), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatalf("expected 409 current:null to recover cleanly, got: %v", err)
	}
	ms.mu.Lock()
	got := ms.files["a.md"]
	ms.mu.Unlock()
	if got.Content != "v2\n" {
		t.Fatalf("expected a.md resurrected to v2, got %+v", got)
	}

	// Corrupted server hash must fail PullRemote instead of poisoning manifest.
	ms.mu.Lock()
	ms.seq++
	ms.files["badhash.md"] = client.FileRecord{
		FileMeta: client.FileMeta{Path: "badhash.md", Hash: strings.Repeat("0", 64), Size: 5, Seq: ms.seq},
		Content:  "hello",
	}
	ms.mu.Unlock()
	if _, _, _, err := eng.PullRemote(context.Background()); err == nil {
		t.Fatalf("expected hash mismatch error on PullRemote")
	}
}

func TestConcurrentRemoteEditPlusLocalCaseOnlyRenameDoesNotOverwriteRemote(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	// Seed Notes.md at v1.
	_ = os.WriteFile(filepath.Join(dir, "Notes.md"), []byte("v1\n"), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Device B updates Notes.md to remote-v2 before Device A pulls.
	ms.mu.Lock()
	ms.seq++
	ms.files["Notes.md"] = client.FileRecord{
		FileMeta: client.FileMeta{
			Path: "Notes.md",
			Hash: SHA256Hex([]byte("remote-v2\n")),
			Size: len("remote-v2\n"),
			Seq:  ms.seq,
		},
		Content: "remote-v2\n",
	}
	ms.mu.Unlock()

	// Device A renames Notes.md -> notes.md locally (still v1) and triggers PushPaths.
	if err := os.Rename(filepath.Join(dir, "Notes.md"), filepath.Join(dir, "notes.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PushPaths(context.Background(), []string{"Notes.md", "notes.md"}); err != nil {
		t.Fatal(err)
	}

	// Server MUST still have remote-v2 (never overwritten with stale v1!).
	ms.mu.Lock()
	defer ms.mu.Unlock()
	if rec := ms.files["Notes.md"]; rec.Content != "remote-v2\n" {
		t.Fatalf("concurrent remote edit was lost! Notes.md=%+v, notes.md=%+v", rec, ms.files["notes.md"])
	}
}
