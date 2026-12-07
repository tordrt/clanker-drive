package client

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type PresignedGetResponse struct {
	URL       string            `json:"url"`
	Method    string            `json:"method"`
	Headers   map[string]string `json:"headers"`
	ExpiresAt string            `json:"expires_at"`
	Hash      string            `json:"hash"`
	Size      int64             `json:"size"`
}

type PartHashInput struct {
	PartNumber int    `json:"part_number"`
	SHA256B64  string `json:"sha256_b64"`
}

type SignedPart struct {
	PartNumber int               `json:"part_number"`
	URL        string            `json:"url"`
	Method     string            `json:"method"`
	Headers    map[string]string `json:"headers"`
	ExpiresAt  string            `json:"expires_at"`
}

type InitUploadRequest struct {
	Path        string          `json:"path"`
	Hash        string          `json:"hash"`
	Size        int64           `json:"size"`
	ContentType string          `json:"content_type,omitempty"`
	BaseSeq     *int64          `json:"base_seq,omitempty"`
	Force       bool            `json:"force,omitempty"`
	Mode        string          `json:"mode,omitempty"`
	Parts       []PartHashInput `json:"parts,omitempty"`
}

type InitUploadResponse struct {
	Status     string            `json:"status"` // "unchanged" | "committed" | "upload"
	File       *FileRecord       `json:"file,omitempty"`
	Mode       string            `json:"mode,omitempty"` // "single" | "multipart"
	UploadID   string            `json:"upload_id,omitempty"`
	BlobKey    string            `json:"blob_key,omitempty"`
	URL        string            `json:"url,omitempty"`
	Method     string            `json:"method,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	PartSize   int64             `json:"part_size,omitempty"`
	TotalParts int               `json:"total_parts,omitempty"`
	Parts      []SignedPart      `json:"parts,omitempty"`
	ExpiresAt  string            `json:"expires_at,omitempty"`
}

type PresignPartsResponse struct {
	UploadID  string       `json:"upload_id"`
	Parts     []SignedPart `json:"parts"`
	ExpiresAt string       `json:"expires_at"`
}

type CompletedPart struct {
	PartNumber int    `json:"part_number"`
	ETag       string `json:"etag"`
	SHA256B64  string `json:"sha256_b64"`
}

// PresignGet requests a short-lived presigned R2 GET URL for a blob hash.
func (c *Client) PresignGet(ctx context.Context, hash string) (PresignedGetResponse, error) {
	var out PresignedGetResponse
	if !isValidSHA256Hex(hash) {
		return out, fmt.Errorf("invalid blob sha256 hash %q", hash)
	}
	err := c.doJSON(ctx, http.MethodPost, "/v1/blob/"+strings.ToLower(hash)+"/presign-get", nil, nil, &out)
	return out, err
}

// InitUpload initiates a direct-to-R2 single or multipart upload (with 0-byte dedup).
func (c *Client) InitUpload(ctx context.Context, req InitUploadRequest) (InitUploadResponse, error) {
	var out InitUploadResponse
	req.Hash = strings.ToLower(req.Hash)
	err := c.doJSON(ctx, http.MethodPost, "/v1/uploads/init", nil, req, &out)
	return out, err
}

// PresignUploadParts requests presigned UploadPart URLs for a batch of parts and extends the upload lease.
func (c *Client) PresignUploadParts(ctx context.Context, uploadID string, parts []PartHashInput) (PresignPartsResponse, error) {
	var out PresignPartsResponse
	err := c.doJSON(ctx, http.MethodPost, "/v1/uploads/"+url.PathEscape(uploadID)+"/parts", nil, map[string]any{
		"parts": parts,
	}, &out)
	return out, err
}

// CompleteUpload finalizes a direct single or multipart upload and commits metadata to the DO.
func (c *Client) CompleteUpload(ctx context.Context, uploadID string, parts []CompletedPart) (FileRecord, error) {
	var out FileRecord
	payload := map[string]any{}
	if len(parts) > 0 {
		payload["parts"] = parts
	}
	err := c.doJSON(ctx, http.MethodPost, "/v1/uploads/"+url.PathEscape(uploadID)+"/complete", nil, payload, &out)
	return out, err
}

// AbortUpload cancels an active upload session and aborts any R2 multipart upload.
func (c *Client) AbortUpload(ctx context.Context, uploadID string) error {
	return c.doJSON(ctx, http.MethodPost, "/v1/uploads/"+url.PathEscape(uploadID)+"/abort", nil, map[string]any{}, nil)
}

// DirectUploadOptions configures a direct-to-R2 upload from a seekable *os.File.
type DirectUploadOptions struct {
	Path        string
	File        *os.File
	Size        int64
	Hash        string
	ContentType string
	BaseSeq     *int64
	Force       bool
	StateDir    string // Optional: enables multipart resume persistence in <StateDir>/uploads/<hash>.json
	Concurrency int    // Optional: parallel multipart workers (default 3)
	Mode        string // Optional: "" (auto), "single", or "multipart"
}

type uploadResumeState struct {
	UploadID        string                `json:"upload_id"`
	Path            string                `json:"path"`
	Hash            string                `json:"hash"`
	Size            int64                 `json:"size"`
	ModTimeUnixNano int64                 `json:"mod_time_unix_nano"`
	BaseSeq         *int64                `json:"base_seq,omitempty"`
	Force           bool                  `json:"force,omitempty"`
	PartSize        int64                 `json:"part_size"`
	TotalParts      int                   `json:"total_parts"`
	CompletedParts  map[int]CompletedPart `json:"completed_parts"`
	UpdatedAt       int64                 `json:"updated_at"`
}

func sameOptInt64(a, b *int64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func resumeStatePath(stateDir, hash string) string {
	return filepath.Join(stateDir, "uploads", strings.ToLower(hash)+".json")
}

func loadResumeState(stateDir, hash string) (*uploadResumeState, bool) {
	if stateDir == "" {
		return nil, false
	}
	raw, err := os.ReadFile(resumeStatePath(stateDir, hash))
	if err != nil {
		return nil, false
	}
	var st uploadResumeState
	if err := json.Unmarshal(raw, &st); err != nil || st.UploadID == "" || st.PartSize <= 0 || st.TotalParts <= 0 {
		return nil, false
	}
	if st.CompletedParts == nil {
		st.CompletedParts = make(map[int]CompletedPart)
	}
	return &st, true
}

func saveResumeState(stateDir string, st *uploadResumeState) {
	if stateDir == "" || st == nil {
		return
	}
	p := resumeStatePath(stateDir, st.Hash)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	st.UpdatedAt = time.Now().Unix()
	raw, err := json.Marshal(st)
	if err != nil {
		return
	}
	tmp, err := os.CreateTemp(filepath.Dir(p), ".up-tmp-*")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	_ = os.Rename(tmpName, p)
}

func clearResumeState(stateDir, hash string) {
	if stateDir == "" {
		return
	}
	_ = os.Remove(resumeStatePath(stateDir, hash))
}

func hashSectionBase64(ra io.ReaderAt, offset, length int64) (string, error) {
	h := sha256.New()
	sr := io.NewSectionReader(ra, offset, length)
	buf := make([]byte, 32*1024)
	n, err := io.CopyBuffer(h, sr, buf)
	if err != nil {
		return "", err
	}
	if n != length {
		return "", fmt.Errorf("short read hashing section at offset %d: got %d, want %d", offset, n, length)
	}
	return base64.StdEncoding.EncodeToString(h.Sum(nil)), nil
}

func (c *Client) putPresignedSection(
	ctx context.Context,
	presignedURL string,
	headers map[string]string,
	ra io.ReaderAt,
	offset, length int64,
) (etag string, statusCode int, err error) {
	if err := ValidateBaseURL(presignedURL); err != nil {
		return "", 0, err
	}
	var body io.Reader
	if length == 0 {
		body = http.NoBody
	} else {
		body = io.NewSectionReader(ra, offset, length)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, presignedURL, body)
	if err != nil {
		return "", 0, err
	}
	req.ContentLength = length
	if length > 0 {
		req.GetBody = func() (io.ReadCloser, error) {
			return io.NopCloser(io.NewSectionReader(ra, offset, length)), nil
		}
	}
	// Attach ONLY the exact signed headers returned by the Worker (never attach Bearer token!).
	for k, v := range headers {
		if strings.EqualFold(k, "Content-Length") {
			continue
		}
		req.Header.Set(k, v)
	}

	resp, err := c.streamHTTP().Do(req)
	if err != nil {
		return "", 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 16*1024))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return strings.TrimSpace(resp.Header.Get("ETag")), resp.StatusCode, nil
	}
	return "", resp.StatusCode, fmt.Errorf("direct R2 PUT failed with HTTP %d", resp.StatusCode)
}

// UploadFileDirect uploads a seekable file directly to R2 using Single Presigned PUT or
// Parallel Resumable Multipart upload, with O(1) memory usage.
func (c *Client) UploadFileDirect(ctx context.Context, opts DirectUploadOptions) (FileRecord, error) {
	var zero FileRecord
	if opts.File == nil {
		return zero, errors.New("UploadFileDirect requires an open *os.File")
	}
	hashLower := strings.ToLower(opts.Hash)
	if !isValidSHA256Hex(hashLower) {
		return zero, fmt.Errorf("invalid sha256 hash %q", opts.Hash)
	}
	startInfo, err := opts.File.Stat()
	if err != nil {
		return zero, err
	}
	startMtime := startInfo.ModTime().UnixNano()
	if startInfo.Size() != opts.Size {
		return zero, fmt.Errorf("local file size changed before upload (%d != %d)", startInfo.Size(), opts.Size)
	}

	// 1. Check if we have a matching multipart resume state on disk.
	if st, ok := loadResumeState(opts.StateDir, hashLower); ok {
		matches := st.Size == opts.Size &&
			st.Path == opts.Path &&
			st.ModTimeUnixNano == startMtime &&
			st.Force == opts.Force &&
			sameOptInt64(st.BaseSeq, opts.BaseSeq)
		if !matches {
			_ = c.AbortUpload(context.Background(), st.UploadID)
			clearResumeState(opts.StateDir, hashLower)
		} else {
			rec, err := c.runMultipartUpload(ctx, opts, st, nil)
			if err == nil {
				clearResumeState(opts.StateDir, hashLower)
				return rec, nil
			}
			var apiErr *APIError
			if errors.As(err, &apiErr) {
				if apiErr.Status == 404 || apiErr.Status == 410 ||
					(apiErr.Status == 403 && apiErr.Code == "forbidden") ||
					(apiErr.Status == 400 && apiErr.Code == "multipart_complete_failed") {
					// Session expired, belongs to a different token, or R2 rejected assembly; clear stale state and start fresh below.
					if apiErr.Status != 403 {
						_ = c.AbortUpload(context.Background(), st.UploadID)
					}
					clearResumeState(opts.StateDir, hashLower)
				} else if apiErr.Status == 409 {
					clearResumeState(opts.StateDir, hashLower)
					return zero, err
				} else {
					return zero, err
				}
			} else {
				return zero, err
			}
		}
	}

	// 2. Initiate a new upload session (also performs 0-byte dedup check).
	initResp, err := c.InitUpload(ctx, InitUploadRequest{
		Path:        opts.Path,
		Hash:        hashLower,
		Size:        opts.Size,
		ContentType: opts.ContentType,
		BaseSeq:     opts.BaseSeq,
		Force:       opts.Force,
		Mode:        opts.Mode,
	})
	if err != nil {
		return zero, err
	}
	if initResp.Status == "unchanged" || initResp.Status == "committed" {
		if initResp.File == nil {
			return zero, errors.New("server returned committed/unchanged without file record")
		}
		return *initResp.File, nil
	}
	if initResp.Status != "upload" {
		return zero, fmt.Errorf("unexpected upload init status %q", initResp.Status)
	}

	if initResp.Mode == "single" {
		var lastErr error
		for attempt := 0; attempt < 3; attempt++ {
			if attempt > 0 {
				select {
				case <-ctx.Done():
					return zero, ctx.Err()
				case <-time.After(time.Duration(attempt) * 500 * time.Millisecond):
				}
			}
			_, status, putErr := c.putPresignedSection(ctx, initResp.URL, initResp.Headers, opts.File, 0, opts.Size)
			if putErr == nil {
				return c.CompleteUpload(ctx, initResp.UploadID, nil)
			}
			lastErr = putErr
			if status >= 400 && status < 500 && status != 408 && status != 429 {
				// Non-retryable client/checksum error (e.g., 400 BadDigest).
				_ = c.AbortUpload(context.Background(), initResp.UploadID)
				return zero, putErr
			}
		}
		return zero, lastErr
	}

	// Multipart mode
	st := &uploadResumeState{
		UploadID:        initResp.UploadID,
		Path:            opts.Path,
		Hash:            hashLower,
		Size:            opts.Size,
		ModTimeUnixNano: startMtime,
		BaseSeq:         opts.BaseSeq,
		Force:           opts.Force,
		PartSize:        initResp.PartSize,
		TotalParts:      initResp.TotalParts,
		CompletedParts:  make(map[int]CompletedPart),
	}
	saveResumeState(opts.StateDir, st)

	initialSigned := make(map[int]SignedPart, len(initResp.Parts))
	for _, sp := range initResp.Parts {
		initialSigned[sp.PartNumber] = sp
	}

	rec, err := c.runMultipartUpload(ctx, opts, st, initialSigned)
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && (apiErr.Status == 409 || apiErr.Status == 404 || apiErr.Status == 410 || (apiErr.Status == 400 && apiErr.Code == "multipart_complete_failed")) {
			clearResumeState(opts.StateDir, hashLower)
		}
		return zero, err
	}
	clearResumeState(opts.StateDir, hashLower)
	return rec, nil
}

func (c *Client) runMultipartUpload(
	ctx context.Context,
	opts DirectUploadOptions,
	st *uploadResumeState,
	initialSigned map[int]SignedPart,
) (FileRecord, error) {
	var zero FileRecord
	concurrency := opts.Concurrency
	if concurrency <= 0 {
		concurrency = 3
	}

	const batchSize = 64
	var stateMu sync.Mutex

	partOffsetLen := func(partNum int) (int64, int64) {
		offset := int64(partNum-1) * st.PartSize
		length := st.PartSize
		if partNum == st.TotalParts {
			length = st.Size - offset
		}
		return offset, length
	}

	// Build list of remaining part numbers.
	var remaining []int
	for pn := 1; pn <= st.TotalParts; pn++ {
		if _, done := st.CompletedParts[pn]; !done {
			remaining = append(remaining, pn)
		}
	}

	for start := 0; start < len(remaining); start += batchSize {
		end := start + batchSize
		if end > len(remaining) {
			end = len(remaining)
		}
		batchNums := remaining[start:end]

		// Compute base64 SHA-256 for each part in this batch in O(1) RAM.
		partHashes := make(map[int]string, len(batchNums))
		var needSign []PartHashInput
		signedByNum := make(map[int]SignedPart, len(batchNums))

		for _, pn := range batchNums {
			off, length := partOffsetLen(pn)
			shaB64, err := hashSectionBase64(opts.File, off, length)
			if err != nil {
				return zero, err
			}
			partHashes[pn] = shaB64
			if sp, ok := initialSigned[pn]; ok {
				signedByNum[pn] = sp
			} else {
				needSign = append(needSign, PartHashInput{PartNumber: pn, SHA256B64: shaB64})
			}
		}

		if len(needSign) > 0 {
			resp, err := c.PresignUploadParts(ctx, st.UploadID, needSign)
			if err != nil {
				return zero, err
			}
			for _, sp := range resp.Parts {
				signedByNum[sp.PartNumber] = sp
			}
		}

		// Upload this batch with bounded worker pool.
		batchCtx, cancelBatch := context.WithCancel(ctx)
		jobs := make(chan int, len(batchNums))
		for _, pn := range batchNums {
			jobs <- pn
		}
		close(jobs)

		var wg sync.WaitGroup
		var firstErr error
		var errOnce sync.Once
		setErr := func(e error) {
			errOnce.Do(func() {
				firstErr = e
				cancelBatch()
			})
		}

		workers := concurrency
		if workers > len(batchNums) {
			workers = len(batchNums)
		}
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for pn := range jobs {
					if batchCtx.Err() != nil {
						return
					}
					sp := signedByNum[pn]
					shaB64 := partHashes[pn]
					off, length := partOffsetLen(pn)

					var etag string
					var lastErr error
					for attempt := 0; attempt < 3; attempt++ {
						if attempt > 0 {
							select {
							case <-batchCtx.Done():
								return
							case <-time.After(time.Duration(attempt) * 500 * time.Millisecond):
							}
						}
						var status int
						etag, status, lastErr = c.putPresignedSection(batchCtx, sp.URL, sp.Headers, opts.File, off, length)
						if lastErr == nil {
							break
						}
						if status == 403 {
							// Presigned URL may have expired; refresh once.
							ref, rErr := c.PresignUploadParts(batchCtx, st.UploadID, []PartHashInput{{PartNumber: pn, SHA256B64: shaB64}})
							if rErr == nil && len(ref.Parts) == 1 {
								sp = ref.Parts[0]
								continue
							}
							var apiErr *APIError
							if errors.As(rErr, &apiErr) && (apiErr.Status == 404 || apiErr.Status == 410) {
								lastErr = rErr
								break
							}
						}
						if status >= 400 && status < 500 && status != 408 && status != 429 {
							break
						}
					}
					if lastErr != nil {
						setErr(fmt.Errorf("upload part %d/%d: %w", pn, st.TotalParts, lastErr))
						return
					}
					if etag == "" {
						setErr(fmt.Errorf("upload part %d/%d: R2 returned empty ETag", pn, st.TotalParts))
						return
					}
					stateMu.Lock()
					st.CompletedParts[pn] = CompletedPart{
						PartNumber: pn,
						ETag:       etag,
						SHA256B64:  shaB64,
					}
					saveResumeState(opts.StateDir, st)
					stateMu.Unlock()
				}
			}()
		}
		wg.Wait()
		cancelBatch()
		if firstErr != nil {
			return zero, firstErr
		}
	}

	// Re-verify the local file was not mutated in-place during multipart upload before assembling
	// it under content-addressed blobs/<hash>.
	if endInfo, statErr := opts.File.Stat(); statErr != nil {
		return zero, statErr
	} else if endInfo.Size() != st.Size || endInfo.ModTime().UnixNano() != st.ModTimeUnixNano {
		_ = c.AbortUpload(context.Background(), st.UploadID)
		clearResumeState(opts.StateDir, st.Hash)
		return zero, fmt.Errorf("local file %q changed during multipart upload; retry", opts.Path)
	}

	// All parts uploaded — assemble completed parts in order and finalize.
	completed := make([]CompletedPart, 0, st.TotalParts)
	for pn := 1; pn <= st.TotalParts; pn++ {
		cp, ok := st.CompletedParts[pn]
		if !ok {
			return zero, fmt.Errorf("missing completed part %d", pn)
		}
		completed = append(completed, cp)
	}
	sort.Slice(completed, func(i, j int) bool { return completed[i].PartNumber < completed[j].PartNumber })
	return c.CompleteUpload(ctx, st.UploadID, completed)
}

// DownloadBlobResumable downloads a blob into an open staging file (supporting HTTP Range
// resume when usePresigned is true) and verifies its exact SHA-256 and byte length.
func (c *Client) DownloadBlobResumable(
	ctx context.Context,
	hash string,
	expectedSize int64,
	stageFile *os.File,
	usePresigned bool,
	maxBytes int64,
) (written int64, actualHash string, err error) {
	hashLower := strings.ToLower(hash)
	if !isValidSHA256Hex(hashLower) {
		return 0, "", fmt.Errorf("invalid blob sha256 hash %q", hash)
	}

	if !usePresigned {
		if err := stageFile.Truncate(0); err != nil {
			return 0, "", err
		}
		if _, err := stageFile.Seek(0, io.SeekStart); err != nil {
			return 0, "", err
		}
		return c.DownloadBlob(ctx, hashLower, stageFile, maxBytes)
	}

	info, err := stageFile.Stat()
	if err != nil {
		return 0, "", err
	}
	offset := info.Size()
	if expectedSize >= 0 && offset > expectedSize {
		if err := stageFile.Truncate(0); err != nil {
			return 0, "", err
		}
		offset = 0
	}

	// If stageFile already has expectedSize bytes, verify SHA-256 directly before hitting network.
	if expectedSize >= 0 && offset == expectedSize {
		if sha, hErr := hashFileSHA256(stageFile); hErr == nil && sha == hashLower {
			return offset, sha, nil
		}
		if err := stageFile.Truncate(0); err != nil {
			return 0, "", err
		}
		offset = 0
	}

	var presigned PresignedGetResponse
	var lastErr error

	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return offset, "", ctx.Err()
			case <-time.After(time.Duration(attempt) * 500 * time.Millisecond):
			}
		}

		if presigned.URL == "" || attempt > 0 {
			p, pErr := c.PresignGet(ctx, hashLower)
			if pErr != nil {
				var apiErr *APIError
				if errors.As(pErr, &apiErr) && apiErr.Status == 501 {
					// Server does not have direct R2 configured; fall back to Worker streaming.
					if err := stageFile.Truncate(0); err != nil {
						return 0, "", err
					}
					if _, err := stageFile.Seek(0, io.SeekStart); err != nil {
						return 0, "", err
					}
					return c.DownloadBlob(ctx, hashLower, stageFile, maxBytes)
				}
				return offset, "", pErr
			}
			presigned = p
		}
		if err := ValidateBaseURL(presigned.URL); err != nil {
			return offset, "", err
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, presigned.URL, nil)
		if err != nil {
			return offset, "", err
		}
		for k, v := range presigned.Headers {
			req.Header.Set(k, v)
		}
		if offset > 0 {
			req.Header.Set("Range", "bytes="+strconv.FormatInt(offset, 10)+"-")
		}

		resp, err := c.streamHTTP().Do(req)
		if err != nil {
			lastErr = err
			continue
		}

		if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
			resp.Body.Close()
			if err := stageFile.Truncate(0); err != nil {
				return 0, "", err
			}
			offset = 0
			lastErr = fmt.Errorf("range not satisfiable; restarting download")
			continue
		}

		if resp.StatusCode == http.StatusPartialContent && offset > 0 {
			cr := strings.TrimSpace(resp.Header.Get("Content-Range"))
			wantPrefix := "bytes " + strconv.FormatInt(offset, 10) + "-"
			if cr != "" && !strings.HasPrefix(cr, wantPrefix) {
				resp.Body.Close()
				if err := stageFile.Truncate(0); err != nil {
					return 0, "", err
				}
				offset = 0
				lastErr = fmt.Errorf("unexpected Content-Range %q (want prefix %q); restarting download", cr, wantPrefix)
				continue
			}
			if _, sErr := stageFile.Seek(offset, io.SeekStart); sErr != nil {
				resp.Body.Close()
				return offset, "", sErr
			}
		} else if resp.StatusCode == http.StatusOK {
			if tErr := stageFile.Truncate(0); tErr != nil {
				resp.Body.Close()
				return 0, "", tErr
			}
			if _, sErr := stageFile.Seek(0, io.SeekStart); sErr != nil {
				resp.Body.Close()
				return 0, "", sErr
			}
			offset = 0
		} else {
			status := resp.StatusCode
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 16*1024))
			resp.Body.Close()
			lastErr = fmt.Errorf("presigned R2 GET failed with HTTP %d", status)
			if status >= 400 && status < 500 && status != 403 && status != 408 && status != 429 {
				return offset, "", lastErr
			}
			continue
		}

		var reader io.Reader = resp.Body
		if maxBytes > 0 {
			rem := maxBytes - offset + 1
			if rem < 0 {
				rem = 0
			}
			reader = io.LimitReader(resp.Body, rem)
		}
		buf := make([]byte, 32*1024)
		n, copyErr := io.CopyBuffer(stageFile, reader, buf)
		resp.Body.Close()
		offset += n
		if maxBytes > 0 && offset > maxBytes {
			return offset, "", fmt.Errorf("downloaded stream exceeds %d byte limit", maxBytes)
		}
		if copyErr != nil {
			lastErr = copyErr
			continue
		}
		if expectedSize >= 0 && offset < expectedSize {
			lastErr = fmt.Errorf("truncated download (%d/%d bytes)", offset, expectedSize)
			continue
		}

		sha, hErr := hashFileSHA256(stageFile)
		if hErr != nil {
			return offset, "", hErr
		}
		if sha != hashLower {
			// Corrupted staged bytes; wipe and retry once from 0.
			_ = stageFile.Truncate(0)
			offset = 0
			lastErr = fmt.Errorf("blob hash mismatch: expected %s, got %s", hashLower, sha)
			continue
		}
		return offset, sha, nil
	}

	return offset, "", lastErr
}

func hashFileSHA256(f *os.File) (string, error) {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	h := sha256.New()
	buf := make([]byte, 32*1024)
	if _, err := io.CopyBuffer(h, f, buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
