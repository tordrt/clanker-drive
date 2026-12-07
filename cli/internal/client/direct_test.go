package client

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestIdleTimeoutConnWriteRefreshesReadDeadline(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	wrapped := &idleTimeoutConn{Conn: c1, timeout: 120 * time.Millisecond}

	// Background reader on c1 (mirrors net/http readLoop waiting while a long upload writes).
	readDone := make(chan error, 1)
	go func() {
		buf := make([]byte, 16)
		_, err := wrapped.Read(buf)
		readDone <- err
	}()

	// Drain writes on c2, then send a response byte after 200ms (> 120ms timeout).
	go func() {
		buf := make([]byte, 64)
		for i := 0; i < 4; i++ {
			_, _ = c2.Read(buf)
		}
		_, _ = c2.Write([]byte("ok"))
	}()

	// Write every 50ms for 200ms; each Write must refresh the read deadline too.
	for i := 0; i < 4; i++ {
		if _, err := wrapped.Write([]byte("chunk")); err != nil {
			t.Fatalf("write %d failed: %v", i, err)
		}
		time.Sleep(50 * time.Millisecond)
	}

	select {
	case err := <-readDone:
		if err != nil {
			t.Fatalf("readLoop aborted despite active writes: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for read")
	}
}

func TestDownloadBlobResumableVerifiesContentRangeAndHeaders(t *testing.T) {
	payload := bytes.Repeat([]byte("clanker-drive-range-test-"), 200) // 5000 bytes
	sum := sha256.Sum256(payload)
	hashHex := hex.EncodeToString(sum[:])

	var getCalls atomic.Int32
	var sawSignedHeader atomic.Bool

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/blob/"+hashHex+"/presign-get" {
			_ = json.NewEncoder(w).Encode(PresignedGetResponse{
				URL:     srv.URL + "/r2/obj",
				Method:  "GET",
				Headers: map[string]string{"X-Test-Signed": "yes"},
			})
			return
		}
		if r.URL.Path == "/r2/obj" {
			if r.Header.Get("X-Test-Signed") == "yes" {
				sawSignedHeader.Store(true)
			}
			call := getCalls.Add(1)
			if call == 1 && r.Header.Get("Range") != "" {
				// Return a mismatched Content-Range on 206; client must truncate and restart.
				w.Header().Set("Content-Range", "bytes 0-99/5000")
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(payload[:100])
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	cli := New(srv.URL, "tok")
	tmpDir := t.TempDir()
	stagePath := filepath.Join(tmpDir, "stage.part")
	// Pre-populate 1000 stale bytes so attempt 1 sends Range: bytes=1000-.
	if err := os.WriteFile(stagePath, payload[:1000], 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(stagePath, os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	n, gotHash, err := cli.DownloadBlobResumable(context.Background(), hashHex, int64(len(payload)), f, true, int64(len(payload)))
	if err != nil {
		t.Fatalf("DownloadBlobResumable failed: %v", err)
	}
	if n != int64(len(payload)) || gotHash != hashHex {
		t.Fatalf("got (%d, %s), want (%d, %s)", n, gotHash, len(payload), hashHex)
	}
	if !sawSignedHeader.Load() {
		t.Fatal("expected presigned.Headers to be sent on GET")
	}
	if getCalls.Load() < 2 {
		t.Fatalf("expected retry after mismatched Content-Range, got %d calls", getCalls.Load())
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	gotBytes, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes, payload) {
		t.Fatal("downloaded bytes mismatch")
	}
}

func TestUploadFileDirectAbortsIfLocalFileMutatesMidMultipart(t *testing.T) {
	tmpDir := t.TempDir()
	srcPath := filepath.Join(tmpDir, "mutating.bin")
	payload := bytes.Repeat([]byte("A"), 16384)
	if err := os.WriteFile(srcPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	hashHex := hex.EncodeToString(sum[:])

	var aborted atomic.Bool
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/uploads/init":
			_ = json.NewEncoder(w).Encode(InitUploadResponse{
				Status:     "upload",
				Mode:       "multipart",
				UploadID:   "up-mut-1",
				PartSize:   8192,
				TotalParts: 2,
			})
		case r.URL.Path == "/v1/uploads/up-mut-1/parts":
			var body struct {
				Parts []PartHashInput `json:"parts"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			signed := make([]SignedPart, 0, len(body.Parts))
			for _, p := range body.Parts {
				signed = append(signed, SignedPart{
					PartNumber: p.PartNumber,
					URL:        srv.URL + "/r2/part",
					Method:     "PUT",
				})
			}
			_ = json.NewEncoder(w).Encode(PresignPartsResponse{UploadID: "up-mut-1", Parts: signed})
		case r.URL.Path == "/r2/part":
			_, _ = io.Copy(io.Discard, r.Body)
			// Mutate the local file in-place (same size, newer mtime) while parts are uploading.
			mutated := bytes.Repeat([]byte("B"), 16384)
			_ = os.WriteFile(srcPath, mutated, 0o600)
			now := time.Now().Add(2 * time.Second)
			_ = os.Chtimes(srcPath, now, now)
			w.Header().Set("ETag", `"etag-1"`)
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/v1/uploads/up-mut-1/abort":
			aborted.Store(true)
			_ = json.NewEncoder(w).Encode(map[string]any{"aborted": true})
		case r.URL.Path == "/v1/uploads/up-mut-1/complete":
			t.Error("CompleteUpload must not be called after local file mutation")
			w.WriteHeader(http.StatusInternalServerError)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	f, err := os.Open(srcPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	cli := New(srv.URL, "tok")
	_, err = cli.UploadFileDirect(context.Background(), DirectUploadOptions{
		Path:     "mutating.bin",
		File:     f,
		Size:     int64(len(payload)),
		Hash:     hashHex,
		StateDir: filepath.Join(tmpDir, "state"),
		Mode:     "multipart",
	})
	if err == nil || !strings.Contains(err.Error(), "changed during multipart upload") {
		t.Fatalf("expected local mutation error, got: %v", err)
	}
	if !aborted.Load() {
		t.Fatal("expected AbortUpload to be called when local file mutated")
	}
}
