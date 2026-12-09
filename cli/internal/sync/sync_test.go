package sync

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	gosync "sync"
	"testing"
	"time"

	"clanker-drive/internal/client"
)

type mockServer struct {
	mu          gosync.Mutex
	seq         int64
	files       map[string]client.FileRecord
	versions    map[string]map[int64]client.FileRecord
	blobs       map[string][]byte
	enableR2    bool
	putHits     int
	rawPutHits  int
	commitHits  int
	moveHits    int
	historyHits int
	ops         []string
	onPut       func(ms *mockServer, path string, baseSeq *int64)
	// rejectPut, when set, may refuse a PUT /v1/file with an error status + code.
	rejectPut func(path, content string, baseSeq *int64) (status int, code string)
}

func (ms *mockServer) recordVersionLocked(rec client.FileRecord) {
	if ms.versions[rec.Path] == nil {
		ms.versions[rec.Path] = make(map[int64]client.FileRecord)
	}
	ms.versions[rec.Path][rec.Seq] = rec
}

func newMockServer() (*mockServer, *httptest.Server) {
	return newMockServerOpts(true)
}

func newMockServerOpts(enableR2 bool) (*mockServer, *httptest.Server) {
	ms := &mockServer{
		files:    make(map[string]client.FileRecord),
		versions: make(map[string]map[int64]client.FileRecord),
		blobs:    make(map[string][]byte),
		enableR2: enableR2,
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ms.mu.Lock()
		defer ms.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/files":
			prefix := r.URL.Query().Get("prefix")
			var metas []client.FileMeta
			for _, rec := range ms.files {
				if rec.Deleted {
					continue
				}
				if prefix != "" && !strings.HasPrefix(rec.Path, prefix) {
					continue
				}
				metas = append(metas, rec.FileMeta)
			}
			_ = json.NewEncoder(w).Encode(client.ListFilesResponse{
				Count:     len(metas),
				LatestSeq: ms.seq,
				Files:     metas,
			})

		case r.Method == http.MethodGet && r.URL.Path == "/v1/file":
			p := r.URL.Query().Get("path")
			rec, ok := ms.files[p]
			if !ok || rec.Deleted {
				w.WriteHeader(404)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "not_found", "message": "not found"}})
				return
			}
			_ = json.NewEncoder(w).Encode(rec)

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
			sort.Slice(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
			_ = json.NewEncoder(w).Encode(client.ChangesResponse{
				Changes:   out,
				LatestSeq: ms.seq,
				HasMore:   false,
			})

		case r.Method == http.MethodGet && r.URL.Path == "/v1/history":
			ms.historyHits++
			p := r.URL.Query().Get("path")
			rawSeq := r.URL.Query().Get("seq")
			seqVal, err := strconv.ParseInt(rawSeq, 10, 64)
			if err != nil {
				w.WriteHeader(400)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "invalid_param", "message": "bad seq"}})
				return
			}
			ver, ok := ms.versions[p][seqVal]
			if !ok {
				w.WriteHeader(404)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "not_found", "message": "version not found"}})
				return
			}
			if r.URL.Query().Get("raw") == "1" {
				if ver.Deleted {
					w.WriteHeader(410)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "version_deleted", "message": "deleted"}})
					return
				}
				var data []byte
				if ver.IsR2() {
					b, exists := ms.blobs[ver.Hash]
					if !exists {
						w.WriteHeader(404)
						_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "blob_not_found", "message": "blob not found"}})
						return
					}
					data = b
				} else {
					data = []byte(ver.Content)
				}
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				w.Header().Set("X-Clanker-Drive-SHA256", ver.Hash)
				w.Header().Set("Content-Length", strconv.Itoa(len(data)))
				_, _ = w.Write(data)
				return
			}
			_ = json.NewEncoder(w).Encode(client.HistoryResponse{Path: p, Version: &ver})

		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/blob/"):
			if !ms.enableR2 {
				w.WriteHeader(503)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "blob_storage_not_configured", "message": "no R2"}})
				return
			}
			hash := strings.TrimPrefix(r.URL.Path, "/v1/blob/")
			data, ok := ms.blobs[hash]
			if !ok {
				w.WriteHeader(404)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "blob_not_found", "message": "not found"}})
				return
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("X-Clanker-Drive-SHA256", hash)
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			_, _ = w.Write(data)

		case r.Method == http.MethodPost && r.URL.Path == "/v1/file/commit":
			if !ms.enableR2 {
				w.WriteHeader(501)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "blob_storage_not_configured", "message": "no R2"}})
				return
			}
			var body struct {
				Path        string `json:"path"`
				Hash        string `json:"hash"`
				Size        int64  `json:"size"`
				ContentType string `json:"content_type"`
				BaseSeq     *int64 `json:"base_seq"`
				Force       bool   `json:"force"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			data, existsBlob := ms.blobs[body.Hash]
			if !existsBlob || int64(len(data)) != body.Size {
				w.WriteHeader(404)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "blob_missing", "message": "upload required"}})
				return
			}
			ms.commitHits++
			ms.ops = append(ms.ops, "COMMIT:"+body.Path)
			existing, exists := ms.files[body.Path]
			if !body.Force && body.BaseSeq != nil {
				bs := *body.BaseSeq
				if (bs == 0 && exists && !existing.Deleted && existing.Hash != body.Hash) ||
					(bs > 0 && (!exists || existing.Deleted || (existing.Seq != bs && existing.Hash != body.Hash))) {
					w.WriteHeader(409)
					var cur any = existing
					if !exists {
						cur = nil
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]any{"code": "conflict", "message": "conflict", "details": map[string]any{"current": cur}},
					})
					return
				}
			}
			ms.seq++
			rec := client.FileRecord{
				FileMeta: client.FileMeta{
					Path:        body.Path,
					Hash:        body.Hash,
					Size:        body.Size,
					Seq:         ms.seq,
					Storage:     "r2",
					ContentType: body.ContentType,
					BlobKey:     "blobs/" + body.Hash,
					UpdatedAt:   time.Now().UTC().Format(time.RFC3339),
					UpdatedBy:   "test",
				},
			}
			ms.files[body.Path] = rec
			ms.recordVersionLocked(rec)
			_ = json.NewEncoder(w).Encode(rec)

		case r.Method == http.MethodPut && r.URL.Path == "/v1/file/raw":
			if !ms.enableR2 {
				w.WriteHeader(501)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "blob_storage_not_configured", "message": "no R2"}})
				return
			}
			ms.rawPutHits++
			p := r.URL.Query().Get("path")
			force := r.URL.Query().Get("force") == "1"
			var baseSeq *int64
			if rawBS := r.URL.Query().Get("base_seq"); rawBS != "" {
				if v, err := strconv.ParseInt(rawBS, 10, 64); err == nil {
					baseSeq = &v
				}
			}
			data, _ := io.ReadAll(r.Body)
			h := SHA256Hex(data)
			ms.ops = append(ms.ops, "RAWPUT:"+p)
			existing, exists := ms.files[p]
			if !force && baseSeq != nil {
				bs := *baseSeq
				if (bs == 0 && exists && !existing.Deleted && existing.Hash != h) ||
					(bs > 0 && (!exists || existing.Deleted || (existing.Seq != bs && existing.Hash != h))) {
					w.WriteHeader(409)
					var cur any = existing
					if !exists {
						cur = nil
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]any{"code": "conflict", "message": "conflict", "details": map[string]any{"current": cur}},
					})
					return
				}
			}
			ms.blobs[h] = data
			ms.seq++
			rec := client.FileRecord{
				FileMeta: client.FileMeta{
					Path:        p,
					Hash:        h,
					Size:        int64(len(data)),
					Seq:         ms.seq,
					Storage:     "r2",
					ContentType: r.Header.Get("Content-Type"),
					BlobKey:     "blobs/" + h,
					UpdatedAt:   time.Now().UTC().Format(time.RFC3339),
					UpdatedBy:   "test",
				},
			}
			ms.files[p] = rec
			ms.recordVersionLocked(rec)
			_ = json.NewEncoder(w).Encode(rec)

		case r.Method == http.MethodPut && r.URL.Path == "/v1/file":
			ms.putHits++
			var body struct {
				Path    string `json:"path"`
				Content string `json:"content"`
				BaseSeq *int64 `json:"base_seq"`
				Force   bool   `json:"force"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if ms.onPut != nil {
				ms.onPut(ms, body.Path, body.BaseSeq)
			}
			if ms.rejectPut != nil {
				if status, code := ms.rejectPut(body.Path, body.Content, body.BaseSeq); status != 0 {
					w.WriteHeader(status)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": code, "message": code + " (test)"}})
					return
				}
			}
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
					Size:      int64(len(body.Content)),
					Seq:       ms.seq,
					Deleted:   false,
					UpdatedAt: time.Now().UTC().Format(time.RFC3339),
					UpdatedBy: "test",
				},
				Content: body.Content,
			}
			ms.files[body.Path] = rec
			ms.recordVersionLocked(rec)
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
			toLower := strings.ToLower(body.To)
			for k, v := range ms.files {
				if v.Deleted || k == body.From {
					continue
				}
				kLower := strings.ToLower(k)
				if kLower == toLower {
					w.WriteHeader(409)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]any{
							"code":    "conflict",
							"message": "destination already exists",
							"details": map[string]any{"existing_path": k},
						},
					})
					return
				}
				if strings.HasPrefix(kLower, toLower+"/") || strings.HasPrefix(toLower, kLower+"/") {
					w.WriteHeader(409)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]any{
							"code":    "path_conflict",
							"message": "prefix collision",
							"details": map[string]any{"conflicting_path": k},
						},
					})
					return
				}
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
			Size: int64(len("remote-v2\n")),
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

func TestSkipsSymlinksNoR2FallbackAndNoEchoLoop(t *testing.T) {
	ms, srv := newMockServerOpts(false) // simulate server without DRIVE_BUCKET
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	// Small UTF-8, >256 KiB UTF-8 (should fall back to JSON PutFile!), non-UTF8 binary (skipped without R2), and symlink.
	_ = os.WriteFile(filepath.Join(dir, "ok.md"), []byte("hello\n"), 0o644)
	bigText := strings.Repeat("utf8 line\n", 30_000) // ~300 KiB > InlineMaxBytes, <= 2 MiB
	_ = os.WriteFile(filepath.Join(dir, "big.md"), []byte(bigText), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "bin.dat"), []byte{0xff, 0xfe, 0x00, 0x01}, 0o644)
	_ = os.Symlink("/etc/hosts", filepath.Join(dir, "link.md"))

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum.Pushed != 2 {
		t.Fatalf("expected 2 pushes (ok.md + big.md fallback), got %d (skipped=%v)", sum.Pushed, sum.Skipped)
	}
	if sum.Skipped["bin.dat"] != "blob-storage-not-configured" {
		t.Fatalf("expected bin.dat skipped as blob-storage-not-configured, got %v", sum.Skipped)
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

func TestBinaryR2SyncConflictAndResurrect(t *testing.T) {
	ms, srv := newMockServerOpts(true)
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}
	eng.Now = func() time.Time { return time.Date(2026, 12, 6, 18, 0, 0, 0, time.UTC) }

	// 1. Push a binary PNG-like payload -> goes through PUT /v1/file/raw.
	binV1 := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01}
	_ = os.WriteFile(filepath.Join(dir, "img.png"), binV1, 0o644)
	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum.Pushed != 1 || ms.rawPutHits != 1 {
		t.Fatalf("expected 1 raw push, got pushed=%d rawPutHits=%d", sum.Pushed, ms.rawPutHits)
	}

	// 2. Simultaneous remote binary update + dirty local binary edit -> lossless binary .conflict-*.png!
	binRemote := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb, 0xcc}
	binLocal := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef}
	remoteHash := SHA256Hex(binRemote)
	ms.mu.Lock()
	ms.blobs[remoteHash] = binRemote
	ms.seq++
	ms.files["img.png"] = client.FileRecord{
		FileMeta: client.FileMeta{
			Path: "img.png", Hash: remoteHash, Size: int64(len(binRemote)), Seq: ms.seq,
			Storage: "r2", ContentType: "image/png", BlobKey: "blobs/" + remoteHash,
		},
	}
	ms.mu.Unlock()
	_ = os.WriteFile(filepath.Join(dir, "img.png"), binLocal, 0o644)

	sum, err = eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Conflicts) != 1 {
		t.Fatalf("expected 1 binary conflict, got %v", sum.Conflicts)
	}
	gotImg, _ := os.ReadFile(filepath.Join(dir, "img.png"))
	if !bytes.Equal(gotImg, binRemote) {
		t.Fatalf("expected img.png to converge to remote binary")
	}
	gotConflict, _ := os.ReadFile(filepath.Join(dir, sum.Conflicts[0]))
	if !bytes.Equal(gotConflict, binLocal) {
		t.Fatalf("expected conflict copy to preserve local binary")
	}

	// 3. Server deletes img.png while local edits it -> resurrect via PutFileRaw (not empty PutFile!).
	ms.mu.Lock()
	ms.seq++
	ms.files["img.png"] = client.FileRecord{FileMeta: client.FileMeta{Path: "img.png", Seq: ms.seq, Deleted: true}}
	ms.mu.Unlock()
	binResurrect := []byte{0x00, 0x01, 0x02, 0xff, 0x99}
	_ = os.WriteFile(filepath.Join(dir, "img.png"), binResurrect, 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatalf("binary resurrect failed: %v", err)
	}
	ms.mu.Lock()
	resurrected := ms.files["img.png"]
	resurrectedBytes := ms.blobs[resurrected.Hash]
	ms.mu.Unlock()
	if resurrected.Deleted || !bytes.Equal(resurrectedBytes, binResurrect) {
		t.Fatalf("expected binary resurrect to preserve bytes, got %+v", resurrected)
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
			Size: int64(len("remote-v2\n")),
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

func TestCrossDirectoryMoveUsesPostMoveInlineAndR2(t *testing.T) {
	ms, srv := newMockServerOpts(true)
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	_ = os.MkdirAll(filepath.Join(dir, "a"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "a", "doc.md"), []byte("hello cross-dir\n"), 0o644)
	binData := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0xff, 0xfe}
	_ = os.WriteFile(filepath.Join(dir, "a", "img.png"), binData, 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// 1. Cross-directory move of inline text via PushPaths (simulating fsnotify batch).
	_ = os.MkdirAll(filepath.Join(dir, "b"), 0o755)
	if err := os.Rename(filepath.Join(dir, "a", "doc.md"), filepath.Join(dir, "b", "doc.md")); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	ms.ops = nil
	putBefore := ms.putHits
	moveBefore := ms.moveHits
	ms.mu.Unlock()

	if _, err := eng.PushPaths(context.Background(), []string{"a/doc.md", "b/doc.md"}); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	if ms.moveHits != moveBefore+1 || ms.putHits != putBefore {
		t.Fatalf("expected 1 move and 0 puts for PushPaths cross-dir move, got moves=%d puts=%d ops=%v", ms.moveHits-moveBefore, ms.putHits-putBefore, ms.ops)
	}
	if !ms.files["a/doc.md"].Deleted || ms.files["b/doc.md"].Deleted || ms.files["b/doc.md"].Content != "hello cross-dir\n" {
		t.Fatalf("unexpected server state after inline move: old=%+v new=%+v", ms.files["a/doc.md"], ms.files["b/doc.md"])
	}
	ms.mu.Unlock()

	// 2. Cross-directory move of R2 binary via SyncAll (PushAll).
	if err := os.Rename(filepath.Join(dir, "a", "img.png"), filepath.Join(dir, "b", "photo.png")); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	ms.ops = nil
	rawBefore := ms.rawPutHits
	commitBefore := ms.commitHits
	moveBefore = ms.moveHits
	ms.mu.Unlock()

	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	if ms.moveHits != moveBefore+1 || ms.rawPutHits != rawBefore || ms.commitHits != commitBefore {
		t.Fatalf("expected 1 move and 0 raw/commit hits for R2 move, got ops=%v", ms.ops)
	}
	if !ms.files["a/img.png"].Deleted || ms.files["b/photo.png"].Deleted || ms.files["b/photo.png"].Storage != "r2" {
		t.Fatalf("unexpected server state after R2 move: old=%+v new=%+v", ms.files["a/img.png"], ms.files["b/photo.png"])
	}
	opsAfterMove := len(ms.ops)
	ms.mu.Unlock()

	// 3. Subsequent SyncAll must be a 0-op no-op (no echo loop).
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	if len(ms.ops) != opsAfterMove {
		t.Fatalf("expected no ops on follow-up SyncAll, got %v", ms.ops[opsAfterMove:])
	}
	ms.mu.Unlock()
}

func TestFolderRenameAndDuplicateContentTieBreaking(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	_ = os.MkdirAll(filepath.Join(dir, "old", "s1"), 0o755)
	_ = os.MkdirAll(filepath.Join(dir, "old", "s2"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "old", "s1", "same.md"), []byte("identical\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "old", "s2", "same.md"), []byte("identical\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "old", "s1", ".gitkeep"), []byte{}, 0o644)
	_ = os.WriteFile(filepath.Join(dir, "old", "empty-a.txt"), []byte{}, 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Rename folder old -> new, and replace empty-a.txt with differently-named 0-byte file.
	if err := os.Rename(filepath.Join(dir, "old"), filepath.Join(dir, "new")); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(filepath.Join(dir, "new", "empty-a.txt"))
	_ = os.WriteFile(filepath.Join(dir, "new", "empty-b.txt"), []byte{}, 0o644)

	ms.mu.Lock()
	ms.ops = nil
	ms.mu.Unlock()

	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	ms.mu.Lock()
	defer ms.mu.Unlock()
	wantMoves := map[string]bool{
		"MOV:old/s1/same.md->new/s1/same.md":   false,
		"MOV:old/s2/same.md->new/s2/same.md":   false,
		"MOV:old/s1/.gitkeep->new/s1/.gitkeep": false,
	}
	for _, op := range ms.ops {
		if _, ok := wantMoves[op]; ok {
			wantMoves[op] = true
		}
		if strings.HasPrefix(op, "MOV:old/empty-a.txt") {
			t.Fatalf("0-byte file with different basename should not be paired as move: %v", ms.ops)
		}
	}
	for op, seen := range wantMoves {
		if !seen {
			t.Fatalf("expected %s in ops=%v", op, ms.ops)
		}
	}
}

func TestCopyVsMoveAndMoveWithModify(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	_ = os.WriteFile(filepath.Join(dir, "orig.md"), []byte("body-1\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "move-and-copy.md"), []byte("body-2\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "move-and-edit.md"), []byte("body-3\n"), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// 1. Pure copy: orig.md stays on disk -> must PUT copy.md (0 moves).
	_ = os.WriteFile(filepath.Join(dir, "copy.md"), []byte("body-1\n"), 0o644)
	// 2. Move + copy: move-and-copy.md -> moved.md + extra.md -> 1 MOVE + 1 PUT.
	_ = os.Rename(filepath.Join(dir, "move-and-copy.md"), filepath.Join(dir, "moved.md"))
	_ = os.WriteFile(filepath.Join(dir, "extra.md"), []byte("body-2\n"), 0o644)
	// 3. Move + modify: move-and-edit.md -> edited.md with new content -> DEL + PUT.
	_ = os.Remove(filepath.Join(dir, "move-and-edit.md"))
	_ = os.WriteFile(filepath.Join(dir, "edited.md"), []byte("body-3-modified\n"), 0o644)

	ms.mu.Lock()
	ms.ops = nil
	ms.moveHits = 0
	ms.mu.Unlock()

	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	ms.mu.Lock()
	defer ms.mu.Unlock()
	if ms.moveHits != 1 {
		t.Fatalf("expected exactly 1 move, got %d (ops=%v)", ms.moveHits, ms.ops)
	}
	if !ms.files["move-and-edit.md"].Deleted || ms.files["edited.md"].Content != "body-3-modified\n" {
		t.Fatalf("move+edit did not converge: old=%+v new=%+v", ms.files["move-and-edit.md"], ms.files["edited.md"])
	}
	if ms.files["orig.md"].Deleted || ms.files["copy.md"].Content != "body-1\n" {
		t.Fatalf("pure copy failed: orig=%+v copy=%+v", ms.files["orig.md"], ms.files["copy.md"])
	}
	if ms.files["moved.md"].Content != "body-2\n" || ms.files["extra.md"].Content != "body-2\n" {
		t.Fatalf("move+copy failed: moved=%+v extra=%+v", ms.files["moved.md"], ms.files["extra.md"])
	}
}

func TestMove409ConflictsAnd404SourceDeleted(t *testing.T) {
	t.Run("source edited remotely preserves both", func(t *testing.T) {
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

		// Remote edits a.md to v2 while local moves a.md -> b.md (v1).
		ms.mu.Lock()
		ms.seq++
		ms.files["a.md"] = client.FileRecord{
			FileMeta: client.FileMeta{Path: "a.md", Hash: SHA256Hex([]byte("remote-v2\n")), Size: 10, Seq: ms.seq},
			Content:  "remote-v2\n",
		}
		ms.mu.Unlock()

		if err := os.Rename(filepath.Join(dir, "a.md"), filepath.Join(dir, "b.md")); err != nil {
			t.Fatal(err)
		}
		if _, err := eng.PushPaths(context.Background(), []string{"a.md", "b.md"}); err != nil {
			t.Fatal(err)
		}

		// Remote's v2 at a.md must be restored locally & kept on server, and b.md (v1) pushed.
		gotA, err := os.ReadFile(filepath.Join(dir, "a.md"))
		if err != nil || string(gotA) != "remote-v2\n" {
			t.Fatalf("expected a.md restored to remote-v2, got err=%v content=%q", err, string(gotA))
		}
		ms.mu.Lock()
		defer ms.mu.Unlock()
		if ms.files["a.md"].Deleted || ms.files["a.md"].Content != "remote-v2\n" {
			t.Fatalf("remote edit at a.md was lost: %+v", ms.files["a.md"])
		}
		if ms.files["b.md"].Deleted || ms.files["b.md"].Content != "v1\n" {
			t.Fatalf("moved b.md was not preserved: %+v", ms.files["b.md"])
		}
	})

	t.Run("destination already exists remotely creates conflict and deletes old", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir := t.TempDir()
		stateDir := t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}
		eng.Now = func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) }

		_ = os.WriteFile(filepath.Join(dir, "a.md"), []byte("local-moved\n"), 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}

		// Remote concurrently creates b.md with different content.
		ms.mu.Lock()
		ms.seq++
		ms.files["b.md"] = client.FileRecord{
			FileMeta: client.FileMeta{Path: "b.md", Hash: SHA256Hex([]byte("remote-b\n")), Size: 9, Seq: ms.seq},
			Content:  "remote-b\n",
		}
		ms.mu.Unlock()

		if err := os.Rename(filepath.Join(dir, "a.md"), filepath.Join(dir, "b.md")); err != nil {
			t.Fatal(err)
		}
		sum, err := eng.PushPaths(context.Background(), []string{"a.md", "b.md"})
		if err != nil {
			t.Fatal(err)
		}
		if len(sum.Conflicts) != 1 {
			t.Fatalf("expected 1 conflict for destination collision, got %v", sum.Conflicts)
		}
		gotB, _ := os.ReadFile(filepath.Join(dir, "b.md"))
		if string(gotB) != "remote-b\n" {
			t.Fatalf("expected b.md to have remote-b, got %q", string(gotB))
		}
		gotConflict, _ := os.ReadFile(filepath.Join(dir, sum.Conflicts[0]))
		if string(gotConflict) != "local-moved\n" {
			t.Fatalf("expected conflict file to preserve local-moved, got %q", string(gotConflict))
		}
		ms.mu.Lock()
		defer ms.mu.Unlock()
		if !ms.files["a.md"].Deleted {
			t.Fatalf("expected a.md to be deleted remotely after destination conflict reconciliation")
		}
	})

	t.Run("source deleted remotely (404) still pushes destination", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir := t.TempDir()
		stateDir := t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}

		_ = os.WriteFile(filepath.Join(dir, "a.md"), []byte("keep-me\n"), 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}

		// Remote tombstones a.md before local PushPaths.
		ms.mu.Lock()
		ms.seq++
		ms.files["a.md"] = client.FileRecord{FileMeta: client.FileMeta{Path: "a.md", Seq: ms.seq, Deleted: true}}
		ms.mu.Unlock()

		if err := os.Rename(filepath.Join(dir, "a.md"), filepath.Join(dir, "b.md")); err != nil {
			t.Fatal(err)
		}
		if _, err := eng.PushPaths(context.Background(), []string{"a.md", "b.md"}); err != nil {
			t.Fatal(err)
		}

		ms.mu.Lock()
		defer ms.mu.Unlock()
		if ms.files["b.md"].Deleted || ms.files["b.md"].Content != "keep-me\n" {
			t.Fatalf("expected b.md pushed after 404 on move source, got %+v", ms.files["b.md"])
		}
	})
}

func TestMovePrefixCollisionsAndClankerIgnore(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	_ = os.WriteFile(filepath.Join(dir, ".clankerignore"), []byte("ignored/\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "self"), []byte("self-prefix\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "dir"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "dir", "old.md"), []byte("to-delete\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "other"), []byte("becomes-dir\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "p"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "p", "child"), []byte("chained-out\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "r"), []byte("chained-in\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "into-ignore.md"), []byte("hide-me\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "ignored"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "ignored", "from-ignore.md"), []byte("reveal-me\n"), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// 1. Self-prefix move: self -> self/child.
	_ = os.Remove(filepath.Join(dir, "self"))
	_ = os.MkdirAll(filepath.Join(dir, "self"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "self", "child"), []byte("self-prefix\n"), 0o644)

	// 2. Delete dir/old.md and move other -> dir (unpaired delete must run before move).
	_ = os.Remove(filepath.Join(dir, "dir", "old.md"))
	_ = os.Remove(filepath.Join(dir, "dir"))
	_ = os.Rename(filepath.Join(dir, "other"), filepath.Join(dir, "dir"))

	// 3. Chained prefix moves: p/child -> q and r -> p (deeper source runs first).
	_ = os.Rename(filepath.Join(dir, "p", "child"), filepath.Join(dir, "q"))
	_ = os.Remove(filepath.Join(dir, "p"))
	_ = os.Rename(filepath.Join(dir, "r"), filepath.Join(dir, "p"))

	// 4. Move tracked file into ignored dir + move ignored file out into tracked dir.
	_ = os.Rename(filepath.Join(dir, "into-ignore.md"), filepath.Join(dir, "ignored", "into-ignore.md"))
	_ = os.Rename(filepath.Join(dir, "ignored", "from-ignore.md"), filepath.Join(dir, "from-ignore.md"))

	ms.mu.Lock()
	ms.ops = nil
	ms.moveHits = 0
	ms.mu.Unlock()

	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatalf("SyncAll failed: %v", err)
	}

	ms.mu.Lock()
	defer ms.mu.Unlock()
	if ms.moveHits != 4 {
		t.Fatalf("expected 4 moves (self->self/child, other->dir, p/child->q, r->p), got %d (ops=%v)", ms.moveHits, ms.ops)
	}
	if !ms.files["into-ignore.md"].Deleted {
		t.Fatalf("expected into-ignore.md deleted remotely")
	}
	if _, leaked := ms.files["ignored/into-ignore.md"]; leaked {
		t.Fatalf("ignored/into-ignore.md must not exist on server")
	}
	if ms.files["from-ignore.md"].Deleted || ms.files["from-ignore.md"].Content != "reveal-me\n" {
		t.Fatalf("expected from-ignore.md created remotely, got %+v", ms.files["from-ignore.md"])
	}
}

func TestMoveDeferredPathConflictAndMidBatchPullSafety(t *testing.T) {
	t.Run("same-depth path_conflict defers and succeeds on retry", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir := t.TempDir()
		stateDir := t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}

		// Seed two top-level files: b and z.
		// Moving b -> z/sub and z -> x has both sources at depth 0, so lexicographical
		// ordering tries b -> z/sub first (hits 409 path_conflict while z is live),
		// defers it, executes z -> x, and retries b -> z/sub successfully.
		_ = os.WriteFile(filepath.Join(dir, "b"), []byte("file-b\n"), 0o644)
		_ = os.WriteFile(filepath.Join(dir, "z"), []byte("file-z\n"), 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}

		_ = os.Rename(filepath.Join(dir, "z"), filepath.Join(dir, "x"))
		_ = os.MkdirAll(filepath.Join(dir, "z"), 0o755)
		_ = os.Rename(filepath.Join(dir, "b"), filepath.Join(dir, "z", "sub"))

		ms.mu.Lock()
		ms.ops = nil
		ms.moveHits = 0
		ms.mu.Unlock()

		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatalf("SyncAll failed: %v", err)
		}

		ms.mu.Lock()
		defer ms.mu.Unlock()
		// Expect 3 move attempts: b->z/sub (409), z->x (200), b->z/sub retry (200).
		if ms.moveHits != 3 {
			t.Fatalf("expected 3 move attempts (1 deferred + 2 succeeded), got %d (ops=%v)", ms.moveHits, ms.ops)
		}
		if ms.files["x"].Deleted || ms.files["x"].Content != "file-z\n" {
			t.Fatalf("expected x to hold file-z, got %+v", ms.files["x"])
		}
		if ms.files["z/sub"].Deleted || ms.files["z/sub"].Content != "file-b\n" {
			t.Fatalf("expected z/sub to hold file-b, got %+v", ms.files["z/sub"])
		}
	})

	t.Run("mid-batch PullRemote updating planned move source does not tombstone remote edit", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir := t.TempDir()
		stateDir := t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}

		_ = os.WriteFile(filepath.Join(dir, "a.md"), []byte("a-v1\n"), 0o644)
		_ = os.WriteFile(filepath.Join(dir, "b.md"), []byte("b-v1\n"), 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}

		// Remote concurrently edits BOTH a.md and b.md (same length as v1 to catch stat-cache bugs).
		ms.mu.Lock()
		ms.seq++
		ms.files["a.md"] = client.FileRecord{
			FileMeta: client.FileMeta{Path: "a.md", Hash: SHA256Hex([]byte("a-v2\n")), Size: 5, Seq: ms.seq},
			Content:  "a-v2\n",
		}
		ms.seq++
		ms.files["b.md"] = client.FileRecord{
			FileMeta: client.FileMeta{Path: "b.md", Hash: SHA256Hex([]byte("b-v2\n")), Size: 5, Seq: ms.seq},
			Content:  "b-v2\n",
		}
		ms.mu.Unlock()

		// Locally: move a.md -> a-moved.md AND b.md -> b-moved.md in the same PushPaths batch.
		// Move 1 (a.md) hits 409 and runs PullRemote, which updates Manifest.Files["b.md"] to b-v2.
		// Move 2 (b.md) MUST NOT re-read the new Seq and tombstone remote's b-v2!
		_ = os.Rename(filepath.Join(dir, "a.md"), filepath.Join(dir, "a-moved.md"))
		_ = os.Rename(filepath.Join(dir, "b.md"), filepath.Join(dir, "b-moved.md"))

		if _, err := eng.PushPaths(context.Background(), []string{"a.md", "a-moved.md", "b.md", "b-moved.md"}); err != nil {
			t.Fatal(err)
		}

		ms.mu.Lock()
		defer ms.mu.Unlock()
		if ms.files["a.md"].Deleted || ms.files["a.md"].Content != "a-v2\n" {
			t.Fatalf("remote a-v2 was lost: %+v", ms.files["a.md"])
		}
		if ms.files["b.md"].Deleted || ms.files["b.md"].Content != "b-v2\n" {
			t.Fatalf("remote b-v2 was tombstoned by stale planned move: %+v", ms.files["b.md"])
		}
		if ms.files["a-moved.md"].Deleted || ms.files["a-moved.md"].Content != "a-v1\n" {
			t.Fatalf("local a-moved.md was lost: %+v", ms.files["a-moved.md"])
		}
		if ms.files["b-moved.md"].Deleted || ms.files["b-moved.md"].Content != "b-v1\n" {
			t.Fatalf("local b-moved.md was lost: %+v", ms.files["b-moved.md"])
		}
	})
}

func TestPullSideCleanThreeWayMergeAndNoEchoLoop(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	base := "# Doc\n\nsection-a: v1\n\nshared middle\n\nsection-b: v1\n"
	remote := "# Doc\n\nsection-a: from-remote\n\nshared middle\n\nsection-b: v1\n"
	local := "# Doc\n\nsection-a: v1\n\nshared middle\n\nsection-b: from-local\n"
	want := "# Doc\n\nsection-a: from-remote\n\nshared middle\n\nsection-b: from-local\n"

	if err := os.WriteFile(filepath.Join(dir, "doc.md"), []byte(base), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Remote edits section-a while local edits section-b.
	ms.mu.Lock()
	ms.seq++
	remRec := client.FileRecord{
		FileMeta: client.FileMeta{
			Path: "doc.md",
			Hash: SHA256Hex([]byte(remote)),
			Size: int64(len(remote)),
			Seq:  ms.seq,
		},
		Content: remote,
	}
	ms.files["doc.md"] = remRec
	ms.recordVersionLocked(remRec)
	ms.mu.Unlock()

	if err := os.WriteFile(filepath.Join(dir, "doc.md"), []byte(local), 0o644); err != nil {
		t.Fatal(err)
	}

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Conflicts) != 0 {
		t.Fatalf("expected 0 conflicts on non-overlapping pull merge, got %v", sum.Conflicts)
	}
	if sum.Merged != 1 || sum.Pushed != 1 {
		t.Fatalf("expected merged=1 pushed=1, got %+v", sum)
	}

	gotDisk, _ := os.ReadFile(filepath.Join(dir, "doc.md"))
	if string(gotDisk) != want {
		t.Fatalf("disk mismatch:\ngot:  %q\nwant: %q", string(gotDisk), want)
	}
	ms.mu.Lock()
	gotSrv := ms.files["doc.md"].Content
	putsAfterMerge := ms.putHits
	ms.mu.Unlock()
	if gotSrv != want {
		t.Fatalf("server mismatch:\ngot:  %q\nwant: %q", gotSrv, want)
	}

	// Subsequent SyncAll must be a complete no-op (no echo loop).
	sum2, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	putsAfterSecond := ms.putHits
	ms.mu.Unlock()
	if putsAfterSecond != putsAfterMerge || sum2.Pushed != 0 || sum2.Pulled != 0 {
		t.Fatalf("echo loop detected: puts %d->%d, sum2=%+v", putsAfterMerge, putsAfterSecond, sum2)
	}
}

func TestPushSide409CleanThreeWayMergeAndRetry(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	stateDir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
	if err != nil {
		t.Fatal(err)
	}
	eng.Now = func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) }

	base := "line1\nline2\nline3\nline4\nline5\nline6\nline7\n"
	remote1 := "LINE1-R1\nline2\nline3\nline4\nline5\nline6\nline7\n"
	remote2 := "LINE1-R1\nline2\nline3\nLINE4-R2\nline5\nline6\nline7\n"
	local := "line1\nline2\nline3\nline4\nline5\nline6\nLINE7-LOCAL\n"
	want := "LINE1-R1\nline2\nline3\nLINE4-R2\nline5\nline6\nLINE7-LOCAL\n"

	_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(base), 0o644)
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Advance server to remote1 without pulling on eng, so PushPaths hits 409.
	ms.mu.Lock()
	ms.seq++
	r1Seq := ms.seq
	r1 := client.FileRecord{
		FileMeta: client.FileMeta{Path: "doc.md", Hash: SHA256Hex([]byte(remote1)), Size: int64(len(remote1)), Seq: r1Seq},
		Content:  remote1,
	}
	ms.files["doc.md"] = r1
	ms.recordVersionLocked(r1)

	// Inject a second concurrent remote write right when eng tries to commit its first merged PUT (base_seq == r1Seq).
	injected := false
	ms.onPut = func(s *mockServer, p string, baseSeq *int64) {
		if p == "doc.md" && baseSeq != nil && *baseSeq == r1Seq && !injected {
			injected = true
			s.seq++
			r2 := client.FileRecord{
				FileMeta: client.FileMeta{Path: "doc.md", Hash: SHA256Hex([]byte(remote2)), Size: int64(len(remote2)), Seq: s.seq},
				Content:  remote2,
			}
			s.files["doc.md"] = r2
			s.recordVersionLocked(r2)
		}
	}
	ms.mu.Unlock()

	_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(local), 0o644)

	sum, err := eng.PushPaths(context.Background(), []string{"doc.md"})
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Conflicts) != 0 || sum.Merged != 1 || sum.Pushed != 1 {
		t.Fatalf("expected clean retried push merge (conflicts=0 merged=1 pushed=1), got %+v", sum)
	}
	if !injected {
		t.Fatalf("expected concurrent write hook to fire during merge retry")
	}

	gotDisk, _ := os.ReadFile(filepath.Join(dir, "doc.md"))
	if string(gotDisk) != want {
		t.Fatalf("disk mismatch:\ngot:  %q\nwant: %q", string(gotDisk), want)
	}
	ms.mu.Lock()
	gotSrv := ms.files["doc.md"].Content
	histHits := ms.historyHits
	putsAfter := ms.putHits
	ms.mu.Unlock()
	if gotSrv != want {
		t.Fatalf("server mismatch:\ngot:  %q\nwant: %q", gotSrv, want)
	}
	if histHits != 1 {
		t.Fatalf("expected ancestor to be fetched once and cached across retries, got %d history hits", histHits)
	}

	// No echo loop on subsequent PushAll / SyncAll.
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	putsAfterSync := ms.putHits
	ms.mu.Unlock()
	if putsAfterSync != putsAfter {
		t.Fatalf("echo loop after push merge: puts %d -> %d", putsAfter, putsAfterSync)
	}
}

func TestThreeWayMergeFallbacks(t *testing.T) {
	t.Run("pruned ancestor falls back to conflict copy", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir, stateDir := t.TempDir(), t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}
		eng.Now = func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) }

		base := "a\nb\nc\n"
		_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(base), 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}

		// Prune ancestor version on server, then make non-overlapping edits on both sides.
		ms.mu.Lock()
		delete(ms.versions, "doc.md")
		ms.seq++
		remote := "A\nb\nc\n"
		ms.files["doc.md"] = client.FileRecord{
			FileMeta: client.FileMeta{Path: "doc.md", Hash: SHA256Hex([]byte(remote)), Size: int64(len(remote)), Seq: ms.seq},
			Content:  remote,
		}
		ms.mu.Unlock()
		_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte("a\nb\nC\n"), 0o644)

		sum, err := eng.SyncAll(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if len(sum.Conflicts) != 1 || sum.Merged != 0 {
			t.Fatalf("expected 1 conflict fallback when ancestor pruned, got %+v", sum)
		}
	})

	t.Run("R2-offloaded ancestor merges cleanly", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir, stateDir := t.TempDir(), t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}

		base := "top\nmid\nbottom\n"
		_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(base), 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}

		// Simulate ancestor version offloaded to R2.
		ms.mu.Lock()
		baseSeq := eng.Manifest.Files["doc.md"].Seq
		baseHash := SHA256Hex([]byte(base))
		ms.blobs[baseHash] = []byte(base)
		ms.versions["doc.md"][baseSeq] = client.FileRecord{
			FileMeta: client.FileMeta{
				Path: "doc.md", Hash: baseHash, Size: int64(len(base)), Seq: baseSeq,
				Storage: "r2", BlobKey: "blobs/" + baseHash,
			},
		}
		ms.seq++
		remote := "TOP\nmid\nbottom\n"
		remRec := client.FileRecord{
			FileMeta: client.FileMeta{Path: "doc.md", Hash: SHA256Hex([]byte(remote)), Size: int64(len(remote)), Seq: ms.seq},
			Content:  remote,
		}
		ms.files["doc.md"] = remRec
		ms.recordVersionLocked(remRec)
		ms.mu.Unlock()

		_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte("top\nmid\nBOTTOM\n"), 0o644)
		sum, err := eng.SyncAll(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if len(sum.Conflicts) != 0 || sum.Merged != 1 {
			t.Fatalf("expected clean merge with R2-offloaded ancestor, got %+v", sum)
		}
		got, _ := os.ReadFile(filepath.Join(dir, "doc.md"))
		if string(got) != "TOP\nmid\nBOTTOM\n" {
			t.Fatalf("unexpected merged content: %q", string(got))
		}
	})

	t.Run("concurrent create (base_seq=0) and binary files skip history fetch", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir, stateDir := t.TempDir(), t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}
		eng.Now = func() time.Time { return time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC) }

		// Both sides independently create new.md (base_seq=0).
		ms.mu.Lock()
		ms.seq++
		ms.files["new.md"] = client.FileRecord{
			FileMeta: client.FileMeta{Path: "new.md", Hash: SHA256Hex([]byte("remote\n")), Size: 7, Seq: ms.seq},
			Content:  "remote\n",
		}
		ms.mu.Unlock()
		_ = os.WriteFile(filepath.Join(dir, "new.md"), []byte("local\n"), 0o644)

		sum, err := eng.PushPaths(context.Background(), []string{"new.md"})
		if err != nil {
			t.Fatal(err)
		}
		if len(sum.Conflicts) != 1 || sum.Merged != 0 {
			t.Fatalf("expected conflict on base_seq=0 concurrent create, got %+v", sum)
		}

		// Binary file conflict also skips /v1/history.
		binV1 := []byte{0x89, 'P', 'N', 'G', 0x00, 0xff, 0x01}
		binRemote := []byte{0x89, 'P', 'N', 'G', 0x00, 0xff, 0x02}
		binLocal := []byte{0x89, 'P', 'N', 'G', 0x00, 0xff, 0x03}
		_ = os.WriteFile(filepath.Join(dir, "pic.png"), binV1, 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}
		ms.mu.Lock()
		remHash := SHA256Hex(binRemote)
		ms.blobs[remHash] = binRemote
		ms.seq++
		ms.files["pic.png"] = client.FileRecord{
			FileMeta: client.FileMeta{
				Path: "pic.png", Hash: remHash, Size: int64(len(binRemote)), Seq: ms.seq,
				Storage: "r2", ContentType: "image/png", BlobKey: "blobs/" + remHash,
			},
		}
		ms.mu.Unlock()
		_ = os.WriteFile(filepath.Join(dir, "pic.png"), binLocal, 0o644)
		sumBin, err := eng.SyncAll(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if len(sumBin.Conflicts) != 1 || sumBin.Merged != 0 {
			t.Fatalf("expected binary conflict fallback, got %+v", sumBin)
		}

		ms.mu.Lock()
		hits := ms.historyHits
		ms.mu.Unlock()
		if hits != 0 {
			t.Fatalf("expected 0 /v1/history fetches for base_seq=0 and binary files, got %d", hits)
		}
	})

	t.Run("concurrent local edit during tryPushMerge RTT does not clobber remote", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir, stateDir := t.TempDir(), t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}

		base := "top\nmid1\nmid2\nmid3\nbottom\n"
		remote := "TOP-REMOTE\nmid1\nmid2\nmid3\nbottom\n"
		local1 := "top\nmid1\nmid2\nmid3\nBOTTOM-L1\n"
		local2 := "top\nmid1\nmid2\nmid3\nBOTTOM-L2\n"
		wantFinal := "TOP-REMOTE\nmid1\nmid2\nmid3\nBOTTOM-L2\n"

		_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(base), 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}

		ms.mu.Lock()
		ms.seq++
		r1Seq := ms.seq
		remRec := client.FileRecord{
			FileMeta: client.FileMeta{Path: "doc.md", Hash: SHA256Hex([]byte(remote)), Size: int64(len(remote)), Seq: r1Seq},
			Content:  remote,
		}
		ms.files["doc.md"] = remRec
		ms.recordVersionLocked(remRec)
		// Simulate user saving local2 while the merged PUT (base_seq == r1Seq) is in flight.
		ms.onPut = func(_ *mockServer, p string, baseSeq *int64) {
			if p == "doc.md" && baseSeq != nil && *baseSeq == r1Seq {
				_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(local2), 0o644)
			}
		}
		ms.mu.Unlock()

		_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(local1), 0o644)
		if _, err := eng.PushPaths(context.Background(), []string{"doc.md"}); err != nil {
			t.Fatal(err)
		}

		// Local disk must still have local2 (never overwritten mid-flight).
		gotMid, _ := os.ReadFile(filepath.Join(dir, "doc.md"))
		if string(gotMid) != local2 {
			t.Fatalf("expected disk to retain mid-flight local2, got %q", string(gotMid))
		}

		// Next push MUST NOT clobber TOP-REMOTE: it must detect the conflict against resp2
		// and preserve both TOP-REMOTE and BOTTOM-L2 (via conflict copy or merge).
		sum2, err := eng.PushPaths(context.Background(), []string{"doc.md"})
		if err != nil {
			t.Fatal(err)
		}
		ms.mu.Lock()
		srvFinal := ms.files["doc.md"].Content
		ms.mu.Unlock()
		if !strings.Contains(srvFinal, "TOP-REMOTE") {
			t.Fatalf("remote edit TOP-REMOTE was silently clobbered! server=%q sum2=%+v", srvFinal, sum2)
		}
		if len(sum2.Conflicts) == 0 && srvFinal != wantFinal {
			t.Fatalf("unexpected final server content: got %q want %q", srvFinal, wantFinal)
		}
	})

	t.Run("remote delete during tryPushMerge retry resurrects cleanly", func(t *testing.T) {
		ms, srv := newMockServer()
		defer srv.Close()

		dir, stateDir := t.TempDir(), t.TempDir()
		eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, stateDir, "laptop")
		if err != nil {
			t.Fatal(err)
		}

		base := "top\nmid\nbottom\n"
		remote := "TOP\nmid\nbottom\n"
		local := "top\nmid\nBOTTOM\n"

		_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(base), 0o644)
		if _, err := eng.SyncAll(context.Background()); err != nil {
			t.Fatal(err)
		}

		ms.mu.Lock()
		ms.seq++
		r1Seq := ms.seq
		remRec := client.FileRecord{
			FileMeta: client.FileMeta{Path: "doc.md", Hash: SHA256Hex([]byte(remote)), Size: int64(len(remote)), Seq: r1Seq},
			Content:  remote,
		}
		ms.files["doc.md"] = remRec
		ms.recordVersionLocked(remRec)
		// Delete file on server right when merged PUT (base_seq == r1Seq) arrives.
		ms.onPut = func(s *mockServer, p string, baseSeq *int64) {
			if p == "doc.md" && baseSeq != nil && *baseSeq == r1Seq {
				s.seq++
				s.files["doc.md"] = client.FileRecord{
					FileMeta: client.FileMeta{Path: "doc.md", Seq: s.seq, Deleted: true},
				}
			}
		}
		ms.mu.Unlock()

		_ = os.WriteFile(filepath.Join(dir, "doc.md"), []byte(local), 0o644)
		sum, err := eng.PushPaths(context.Background(), []string{"doc.md"})
		if err != nil {
			t.Fatalf("expected clean resurrection on delete during merge retry, got err: %v", err)
		}
		if sum.Pushed != 1 {
			t.Fatalf("expected pushed=1 after resurrection, got %+v", sum)
		}
		ms.mu.Lock()
		gotSrv := ms.files["doc.md"]
		ms.mu.Unlock()
		if gotSrv.Deleted || gotSrv.Content != local {
			t.Fatalf("expected server to resurrect local content %q, got %+v", local, gotSrv)
		}
	})
}

func TestReadOnlySyncPullsWithoutWrites(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	// Seed two remote files on server.
	ms.mu.Lock()
	ms.seq++
	rec1 := client.FileRecord{
		FileMeta: client.FileMeta{Path: "notes/readme.md", Hash: SHA256Hex([]byte("line1\nline2\nline3\n")), Size: 18, Seq: ms.seq},
		Content:  "line1\nline2\nline3\n",
	}
	ms.files[rec1.Path] = rec1
	ms.recordVersionLocked(rec1)

	ms.seq++
	rec2 := client.FileRecord{
		FileMeta: client.FileMeta{Path: "notes/keep.md", Hash: SHA256Hex([]byte("keep me")), Size: 7, Seq: ms.seq},
		Content:  "keep me",
	}
	ms.files[rec2.Path] = rec2
	ms.recordVersionLocked(rec2)
	ms.mu.Unlock()

	dir := t.TempDir()
	state := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "tok"), dir, state, "viewer-mac")
	if err != nil {
		t.Fatal(err)
	}
	eng.ReadOnly = true

	// 1. Initial pull downloads both files with 0 writes.
	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatalf("initial ro SyncAll failed: %v", err)
	}
	if sum.Pulled != 2 || sum.Pushed != 0 {
		t.Fatalf("expected pulled=2 pushed=0, got %+v", sum)
	}

	// 2. Viewer edits readme.md, creates a new local file, and deletes keep.md locally.
	// SyncAll & PushPaths must NOT send any write RPCs.
	_ = os.WriteFile(filepath.Join(dir, "notes", "readme.md"), []byte("line1-local\nline2\nline3\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "notes", "local-only.md"), []byte("scratch"), 0o644)
	_ = os.Remove(filepath.Join(dir, "notes", "keep.md"))

	sum2, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatalf("ro SyncAll after local mutations failed: %v", err)
	}
	if sum2.Pushed != 0 || sum2.Deleted != 0 {
		t.Fatalf("expected zero pushes/deletes in ro mode, got %+v", sum2)
	}
	pushSum, err := eng.PushPaths(context.Background(), []string{"notes/readme.md", "notes/local-only.md", "notes/keep.md"})
	if err != nil {
		t.Fatalf("ro PushPaths failed: %v", err)
	}
	if pushSum.Pushed != 0 || pushSum.Deleted != 0 {
		t.Fatalf("expected ro PushPaths to be no-op, got %+v", pushSum)
	}

	// 3. Remote updates readme.md (non-overlapping line 3). In ro mode, 3-way merge is skipped;
	// viewer's local edit is preserved in a local .conflict-* file and canonical path adopts remote.
	ms.mu.Lock()
	ms.seq++
	rec1v2 := client.FileRecord{
		FileMeta: client.FileMeta{Path: "notes/readme.md", Hash: SHA256Hex([]byte("line1\nline2\nline3-remote\n")), Size: 25, Seq: ms.seq},
		Content:  "line1\nline2\nline3-remote\n",
	}
	ms.files[rec1v2.Path] = rec1v2
	ms.recordVersionLocked(rec1v2)
	ms.mu.Unlock()

	sum3, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatalf("ro SyncAll on remote update failed: %v", err)
	}
	if sum3.Pulled != 1 || sum3.Merged != 0 || len(sum3.Conflicts) != 1 || sum3.Pushed != 0 {
		t.Fatalf("expected pulled=1 merged=0 conflicts=1 pushed=0, got %+v", sum3)
	}
	gotCanon, err := os.ReadFile(filepath.Join(dir, "notes", "readme.md"))
	if err != nil || string(gotCanon) != "line1\nline2\nline3-remote\n" {
		t.Fatalf("expected canonical file to match remote, got %q (err=%v)", string(gotCanon), err)
	}
	gotConf, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(sum3.Conflicts[0])))
	if err != nil || string(gotConf) != "line1-local\nline2\nline3\n" {
		t.Fatalf("expected conflict backup to preserve viewer edit, got %q (err=%v)", string(gotConf), err)
	}

	ms.mu.Lock()
	putHits := ms.putHits
	rawPutHits := ms.rawPutHits
	commitHits := ms.commitHits
	moveHits := ms.moveHits
	ops := append([]string(nil), ms.ops...)
	ms.mu.Unlock()
	if putHits != 0 || rawPutHits != 0 || commitHits != 0 || moveHits != 0 || len(ops) != 0 {
		t.Fatalf("expected zero write RPCs in ro mode, got put=%d raw=%d commit=%d move=%d ops=%v",
			putHits, rawPutHits, commitHits, moveHits, ops)
	}

	// CountUnpushedLocalEdits should detect local untracked + deleted + modified files (ignoring .conflict-*).
	if got := eng.CountUnpushedLocalEdits(); got != 2 {
		// notes/local-only.md is untracked locally and notes/keep.md was deleted locally; conflict file is ignored.
		t.Fatalf("expected 2 unpushed local edits (notes/local-only.md + deleted notes/keep.md), got %d", got)
	}
	_ = os.WriteFile(filepath.Join(dir, "notes", "readme.md"), []byte("viewer-edited-again\n"), 0o644)
	if got := eng.CountUnpushedLocalEdits(); got != 3 {
		t.Fatalf("expected 3 unpushed local edits after editing readme.md, got %d", got)
	}
}

func TestCountUnpushedLocalEditsEdgeCases(t *testing.T) {
	dir := t.TempDir()
	stateDir := t.TempDir()

	writeAndHash := func(rel string, body []byte) (string, int64, int64) {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(full, body, 0o644); err != nil {
			t.Fatalf("write: %v", err)
		}
		info, err := os.Stat(full)
		if err != nil {
			t.Fatalf("stat: %v", err)
		}
		h := sha256.Sum256(body)
		return hex.EncodeToString(h[:]), info.Size(), info.ModTime().UnixNano()
	}

	hClean, szClean, _ := writeAndHash("clean.txt", []byte("hello world\n"))
	hTouch, szTouch, mtTouch := writeAndHash("touched.txt", []byte("same content\n"))
	hRacy, szRacy, mtRacy := writeAndHash("racy.txt", []byte("aaaa"))
	hLegacyOK, _, _ := writeAndHash("legacy-ok.txt", []byte("unchanged legacy\n"))
	hLegacyMod, _, _ := writeAndHash("legacy-mod.txt", []byte("before\n"))
	hConflict, szConflict, mtConflict := writeAndHash("doc.conflict-dev1-1.md", []byte("remote conflict\n"))

	if err := os.WriteFile(filepath.Join(dir, ".clankerignore"), []byte("ignored/\n*.tmp\n"), 0o644); err != nil {
		t.Fatalf("write .clankerignore: %v", err)
	}
	writeAndHash("ignored/secret.txt", []byte("ignored\n"))
	writeAndHash("scratch.tmp", []byte("ignored\n"))
	_ = os.Symlink(filepath.Join(dir, "clean.txt"), filepath.Join(dir, "link.txt"))

	oldTime := time.Now().Add(-10 * time.Second)
	_ = os.Chtimes(filepath.Join(dir, "clean.txt"), oldTime, oldTime)
	mtClean := oldTime.UnixNano()

	newerTime := time.Now().Add(5 * time.Second)
	_ = os.Chtimes(filepath.Join(dir, "touched.txt"), newerTime, newerTime)

	racyFull := filepath.Join(dir, "racy.txt")
	if err := os.WriteFile(racyFull, []byte("bbbb"), 0o644); err != nil {
		t.Fatalf("write racy: %v", err)
	}
	racyTime := time.Unix(0, mtRacy)
	_ = os.Chtimes(racyFull, racyTime, racyTime)

	if err := os.WriteFile(filepath.Join(dir, "legacy-mod.txt"), []byte("after!\n"), 0o644); err != nil {
		t.Fatalf("write legacy-mod: %v", err)
	}

	eng, err := NewEngine(nil, dir, stateDir, "dev1")
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	ignSum := sha256.Sum256([]byte("ignored/\n*.tmp\n"))
	eng.Manifest = Manifest{
		SavedAt: time.Now().UnixNano(),
		Files: map[string]ManifestEntry{
			".clankerignore":         {Hash: hex.EncodeToString(ignSum[:])},
			"clean.txt":              {Hash: hClean, Size: szClean, ModTime: mtClean},
			"touched.txt":            {Hash: hTouch, Size: szTouch, ModTime: mtTouch},
			"racy.txt":               {Hash: hRacy, Size: szRacy, ModTime: mtRacy},
			"legacy-ok.txt":          {Hash: hLegacyOK, Size: 0, ModTime: 0},
			"legacy-mod.txt":         {Hash: hLegacyMod, Size: 0, ModTime: 0},
			"doc.conflict-dev1-1.md": {Hash: hConflict, Size: szConflict, ModTime: mtConflict},
		},
	}

	if got := eng.CountUnpushedLocalEdits(); got != 2 {
		t.Fatalf("expected 2 unpushed edits (racy.txt + legacy-mod.txt), got %d", got)
	}

	missingDir := filepath.Join(t.TempDir(), "does-not-exist")
	engMissing := &Engine{SyncDir: missingDir, Manifest: Manifest{Files: map[string]ManifestEntry{}}}
	if got := engMissing.CountUnpushedLocalEdits(); got != 0 {
		t.Fatalf("expected 0 for missing SyncDir, got %d", got)
	}
	if _, err := os.Stat(missingDir); !os.IsNotExist(err) {
		t.Fatalf("CountUnpushedLocalEdits must not recreate missing SyncDir, stat err=%v", err)
	}
}

func TestRemoteDeletePrunesEmptyParentFolders(t *testing.T) {
	ms, srv := newMockServer()
	defer srv.Close()

	dir := t.TempDir()
	eng, err := NewEngine(client.New(srv.URL, "test-token"), dir, t.TempDir(), "laptop")
	if err != nil {
		t.Fatal(err)
	}

	files := []string{"proj/a.md", "proj/sub/b.md", "proj/sub/deep/c.md", "keep/x.md", "keep/sub/y.md"}
	for _, p := range files {
		full := filepath.Join(dir, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(p+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := eng.SyncAll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Another device deletes the whole proj/ tree and keep/sub/y.md.
	ms.mu.Lock()
	for _, p := range []string{"proj/a.md", "proj/sub/b.md", "proj/sub/deep/c.md", "keep/sub/y.md"} {
		ms.seq++
		ms.files[p] = client.FileRecord{FileMeta: client.FileMeta{Path: p, Seq: ms.seq, Deleted: true}}
	}
	ms.mu.Unlock()

	sum, err := eng.SyncAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum.Deleted != 4 {
		t.Fatalf("expected 4 local deletions, got %+v", sum)
	}
	for _, gone := range []string{"proj", "keep/sub"} {
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(gone))); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected empty folder %s to be pruned, stat err=%v", gone, err)
		}
	}
	// A folder that still holds a file must survive.
	if _, err := os.Stat(filepath.Join(dir, "keep", "x.md")); err != nil {
		t.Fatalf("keep/x.md should remain: %v", err)
	}
}
