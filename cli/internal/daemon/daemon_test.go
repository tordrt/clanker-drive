package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"clanker-drive/internal/client"
	"clanker-drive/internal/config"
)

func sha256Hex(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func TestMultiDriveDaemonRWAndRO(t *testing.T) {
	var mu sync.Mutex
	rwFiles := map[string]client.FileRecord{}
	var rwSeq int64
	roFiles := map[string]client.FileRecord{
		"handbook.md": {
			FileMeta: client.FileMeta{
				Path: "handbook.md",
				Hash: sha256Hex("# Team Handbook\n"),
				Size: 16,
				Seq:  1,
			},
			Content: "# Team Handbook\n",
		},
	}
	var roSeq int64 = 1
	roWriteHits := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer acct-tok-1234567890" {
			w.WriteHeader(401)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		defer mu.Unlock()

		isRO := strings.HasPrefix(r.URL.Path, "/d/drv_shared/")
		sub := strings.TrimPrefix(r.URL.Path, "/d/drv_personal")
		sub = strings.TrimPrefix(sub, "/d/drv_shared")

		switch {
		case r.Method == http.MethodGet && sub == "/v1/health":
			scope := "rw"
			seq := rwSeq
			if isRO {
				scope = "ro"
				seq = roSeq
			}
			_ = json.NewEncoder(w).Encode(client.HealthResponse{
				LatestSeq: seq,
				Scope:     scope,
			})

		case r.Method == http.MethodGet && sub == "/v1/changes":
			files := rwFiles
			seq := rwSeq
			if isRO {
				files = roFiles
				seq = roSeq
			}
			var since int64
			if s := r.URL.Query().Get("since"); s != "" {
				_ = json.Unmarshal([]byte(s), &since)
			}
			var changes []client.FileRecord
			for _, rec := range files {
				if rec.Seq > since {
					changes = append(changes, rec)
				}
			}
			_ = json.NewEncoder(w).Encode(client.ChangesResponse{
				Changes:   changes,
				LatestSeq: seq,
			})

		case r.Method == http.MethodPut && sub == "/v1/file":
			if isRO {
				roWriteHits++
				w.WriteHeader(403)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "forbidden", "message": "write scope ('rw') required"},
				})
				return
			}
			var body struct {
				Path    string `json:"path"`
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			rwSeq++
			rec := client.FileRecord{
				FileMeta: client.FileMeta{
					Path: body.Path,
					Hash: sha256Hex(body.Content),
					Size: int64(len(body.Content)),
					Seq:  rwSeq,
				},
				Content: body.Content,
			}
			rwFiles[body.Path] = rec
			_ = json.NewEncoder(w).Encode(rec)

		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	stateDir := t.TempDir()
	personalDir := filepath.Join(root, "personal")
	sharedDir := filepath.Join(root, "shared", "handbook")

	cfg := config.Config{
		RootDir:  root,
		Device:   "test-mac",
		StateDir: stateDir,
		Cloud: &config.CloudAuth{
			URL:   srv.URL,
			Token: "acct-tok-1234567890",
		},
		Drives: []config.DriveMount{
			{
				ID:    "drv_personal",
				Slug:  "personal",
				URL:   srv.URL + "/d/drv_personal",
				Dir:   personalDir,
				Role:  "owner",
				Scope: "rw",
			},
			{
				ID:       "drv_shared",
				Slug:     "handbook",
				URL:      srv.URL + "/d/drv_shared",
				Dir:      sharedDir,
				Role:     "viewer",
				Scope:    "ro",
				IsShared: true,
			},
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, cfg, Options{
			Debounce:    50 * time.Millisecond,
			SweepPeriod: 150 * time.Millisecond,
		})
	}()

	// Wait for initial pull on ro shared drive.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(filepath.Join(sharedDir, "handbook.md")); err == nil && string(raw) == "# Team Handbook\n" {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if raw, err := os.ReadFile(filepath.Join(sharedDir, "handbook.md")); err != nil || string(raw) != "# Team Handbook\n" {
		cancel()
		t.Fatalf("expected shared ro drive to pull handbook.md, got %q (err=%v)", string(raw), err)
	}

	// Write a local file in personal (rw) and a local file in shared (ro).
	_ = os.WriteFile(filepath.Join(personalDir, "note.md"), []byte("hello personal"), 0o644)
	_ = os.WriteFile(filepath.Join(sharedDir, "viewer-scratch.md"), []byte("local scratch"), 0o644)

	// Wait for personal drive to push note.md.
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		_, ok := rwFiles["note.md"]
		mu.Unlock()
		if ok {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	mu.Lock()
	rec, pushed := rwFiles["note.md"]
	writesToRO := roWriteHits
	mu.Unlock()
	if !pushed || rec.Content != "hello personal" {
		cancel()
		t.Fatalf("expected personal rw drive to push note.md, got pushed=%v rec=%+v", pushed, rec)
	}
	if writesToRO != 0 {
		cancel()
		t.Fatalf("expected 0 write hits on ro shared drive, got %d", writesToRO)
	}

	// Verify aggregate status.json contains both drives.
	st, ok := ReadStatus(stateDir)
	if !ok || len(st.Drives) != 2 {
		cancel()
		t.Fatalf("expected status.json with 2 drives, got ok=%v status=%+v", ok, st)
	}
	if st.Drives["drv_shared"].Scope != "ro" || st.Drives["drv_personal"].Scope != "rw" {
		cancel()
		t.Fatalf("unexpected drive scopes in status: %+v", st.Drives)
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("daemon exited with error: %v", err)
	}
}
