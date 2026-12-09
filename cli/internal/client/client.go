package client

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

type FileMeta struct {
	Path        string `json:"path"`
	Hash        string `json:"hash"`
	Size        int64  `json:"size"`
	Seq         int64  `json:"seq"`
	Deleted     bool   `json:"deleted"`
	Storage     string `json:"storage,omitempty"`
	ContentType string `json:"content_type,omitempty"`
	BlobKey     string `json:"blob_key,omitempty"`
	UpdatedAt   string `json:"updated_at"`
	UpdatedBy   string `json:"updated_by"`
}

func (m FileMeta) IsR2() bool {
	return m.Storage == "r2"
}

type FileRecord struct {
	FileMeta
	Content   string `json:"content"`
	Unchanged bool   `json:"unchanged,omitempty"`
}

type ChangesResponse struct {
	Changes   []FileRecord `json:"changes"`
	LatestSeq int64        `json:"latest_seq"`
	HasMore   bool         `json:"has_more"`
}

type ListFilesResponse struct {
	Count     int        `json:"count"`
	LatestSeq int64      `json:"latest_seq"`
	Files     []FileMeta `json:"files"`
}

type DeleteResponse struct {
	Path      string `json:"path"`
	Seq       int64  `json:"seq"`
	Deleted   bool   `json:"deleted"`
	Unchanged bool   `json:"unchanged,omitempty"`
}

type MoveResponse struct {
	From string     `json:"from"`
	To   string     `json:"to"`
	File FileRecord `json:"file"`
}

type SearchHit struct {
	Path        string `json:"path"`
	Seq         int64  `json:"seq"`
	Size        int64  `json:"size,omitempty"`
	Storage     string `json:"storage,omitempty"`
	ContentType string `json:"content_type,omitempty"`
	UpdatedAt   string `json:"updated_at"`
	Snippet     string `json:"snippet"`
}

type SearchResponse struct {
	Query string      `json:"query"`
	Mode  string      `json:"mode"`
	Hits  []SearchHit `json:"hits"`
}

type VersionSummary struct {
	Seq         int64  `json:"seq"`
	Hash        string `json:"hash"`
	Size        int64  `json:"size"`
	Deleted     bool   `json:"deleted"`
	Storage     string `json:"storage,omitempty"`
	ContentType string `json:"content_type,omitempty"`
	BlobKey     string `json:"blob_key,omitempty"`
	UpdatedAt   string `json:"updated_at"`
	UpdatedBy   string `json:"updated_by"`
}

type HistoryResponse struct {
	Path     string           `json:"path"`
	Versions []VersionSummary `json:"versions,omitempty"`
	Version  *FileRecord      `json:"version,omitempty"`
}

type HealthResponse struct {
	LiveFiles                  int   `json:"live_files"`
	InlineFiles                int   `json:"inline_files"`
	R2Files                    int   `json:"r2_files"`
	Tombstones                 int   `json:"tombstones"`
	LatestSeq                  int64 `json:"latest_seq"`
	TotalBytes                 int64 `json:"total_bytes"`
	VersionsCount              int64 `json:"versions_count"`
	VersionsBytes              int64 `json:"versions_bytes"`
	ConnectedClients           int   `json:"connected_clients"`
	BlobStorage                bool  `json:"blob_storage"`
	DirectUpload               bool  `json:"direct_upload"`
	InlineMaxBytes             int64 `json:"inline_max_bytes"`
	WorkerMaxFileBytes         int64 `json:"worker_max_file_bytes"`
	DirectUploadThresholdBytes int64 `json:"direct_upload_threshold_bytes"`
	MultipartThresholdBytes    int64 `json:"multipart_threshold_bytes"`
	MultipartPartSizeBytes     int64 `json:"multipart_part_size_bytes"`
	MaxFileBytes               int64  `json:"max_file_bytes"`
	DBSizeBytes                int64  `json:"db_size_bytes"`
	Scope                      string `json:"scope,omitempty"`
}

type ServerCapabilities struct {
	BlobStorage                bool
	DirectUpload               bool
	InlineMaxBytes             int64
	WorkerMaxFileBytes         int64
	DirectUploadThresholdBytes int64
	MultipartThresholdBytes    int64
	MultipartPartSizeBytes     int64
	MaxFileBytes               int64
}

func DefaultCapabilities() ServerCapabilities {
	return ServerCapabilities{
		BlobStorage:                true,
		DirectUpload:               false,
		InlineMaxBytes:             256 * 1024,
		WorkerMaxFileBytes:         95 * 1024 * 1024,
		DirectUploadThresholdBytes: 32 * 1024 * 1024,
		MultipartThresholdBytes:    100 * 1024 * 1024,
		MultipartPartSizeBytes:     16 * 1024 * 1024,
		MaxFileBytes:               95 * 1024 * 1024,
	}
}

type ChangeNotify struct {
	Type      string `json:"type"`
	Seq       int64  `json:"seq"`
	Path      string `json:"path"`
	Hash      string `json:"hash"`
	Deleted   bool   `json:"deleted"`
	UpdatedAt string `json:"updated_at"`
	UpdatedBy string `json:"updated_by"`
}

type APIError struct {
	Status       int
	Code         string
	Message      string
	Current      *FileRecord
	ExistingPath string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("%s (%d): %s", e.Code, e.Status, e.Message)
}

type Client struct {
	BaseURL       string
	Token         string
	HTTP          *http.Client
	StreamHTTP    *http.Client
	serverVersion atomic.Int64

	capsMu     sync.Mutex
	capsLoaded bool
	caps       ServerCapabilities
}

const (
	maxJSONResponseBytes   = 24 * 1024 * 1024 // 24 MiB (covers byte-paginated changes + JSON overhead)
	maxBinaryResponseBytes = 64 * 1024 * 1024 // 64 MiB
	maxSkillResponseBytes  = 1 * 1024 * 1024  // 1 MiB
)

// ErrStreamLimitExceeded is returned by downloadStream when the response exceeds maxBytes.
var ErrStreamLimitExceeded = errors.New("downloaded stream exceeds byte limit")

// ErrAuthRevoked indicates the bearer token was revoked or expired (HTTP 401 or WS 4001).
var ErrAuthRevoked = errors.New("token revoked or expired")

// IsAuthError returns true when err represents an expired or revoked bearer token.
func IsAuthError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrAuthRevoked) {
		return true
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) && apiErr.Status == http.StatusUnauthorized {
		return true
	}
	if websocket.CloseStatus(err) == 4001 {
		return true
	}
	return false
}

// IsWriteForbiddenError returns true when the server rejected a write because the token is read-only (HTTP 403 forbidden).
func IsWriteForbiddenError(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden && apiErr.Code == "forbidden"
}

type DeviceAuthRequest struct {
	DeviceName     string `json:"device_name"`
	DeviceOS       string `json:"device_os,omitempty"`
	DeviceArch     string `json:"device_arch,omitempty"`
	CLIVersion     string `json:"cli_version,omitempty"`
	RequestedDrive string `json:"requested_drive,omitempty"`
}

type DeviceAuthResponse struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

type DeviceTokenResponse struct {
	AccessToken string `json:"access_token"`
	TokenType   string `json:"token_type"`
	TokenScope  string `json:"token_scope,omitempty"` // "account" for account-scoped device tokens
	APIURL      string `json:"api_url,omitempty"`
	DriveURL    string `json:"drive_url,omitempty"`
	DriveID     string `json:"drive_id,omitempty"`
	DriveName   string `json:"drive_name,omitempty"`
	DriveSlug   string `json:"drive_slug,omitempty"`
	DeviceID    string `json:"device_id,omitempty"`
	UserEmail   string `json:"user_email,omitempty"`
}

type RemoteDrive struct {
	ID         string `json:"id"`
	Slug       string `json:"slug"`
	Name       string `json:"name"`
	URL        string `json:"url"`
	Role       string `json:"role"`  // owner | editor | viewer
	Scope      string `json:"scope"` // rw | ro
	OwnerEmail string `json:"owner_email,omitempty"`
	IsShared   bool   `json:"is_shared"`
}

type ListDrivesResponse struct {
	Drives []RemoteDrive `json:"drives"`
}

type WhoamiResponse struct {
	UserID       string   `json:"user_id"`
	Email        string   `json:"email"`
	Plan         string   `json:"plan"`
	DriveID      string   `json:"drive_id"`
	DriveSlug    string   `json:"drive_slug"`
	DriveName    string   `json:"drive_name"`
	TokenID      string   `json:"token_id"`
	TokenKind    string   `json:"token_kind"`
	TokenName    string   `json:"token_name"`
	Scope        string   `json:"scope"`
	PathPrefixes []string `json:"path_prefixes,omitempty"`
	ExpiresAt    string   `json:"expires_at,omitempty"`
	// Quota is reported by Clanker Drive Cloud on drive-scoped whoami (absent on self-hosted servers).
	Quota *DriveQuota `json:"quota,omitempty"`
}

// DriveQuota describes pooled plan storage as seen from one drive (approximate; the server enforces the exact cap).
type DriveQuota struct {
	MaxStorageBytes int64 `json:"max_storage_bytes"`
	UsedBytes       int64 `json:"used_bytes"`
	AvailableBytes  int64 `json:"available_bytes"`
	MaxFileBytes    int64 `json:"max_file_bytes"`
}

// ValidateBaseURL enforces HTTPS for non-loopback hosts unless CLANKER_DRIVE_ALLOW_INSECURE_HTTP=1.
func ValidateBaseURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("invalid clanker-drive URL: %w", err)
	}
	if u.Host == "" {
		return fmt.Errorf("invalid clanker-drive URL %q: missing host", raw)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		if os.Getenv("CLANKER_DRIVE_ALLOW_INSECURE_HTTP") == "1" {
			return nil
		}
		host := strings.ToLower(u.Hostname())
		if host == "localhost" {
			return nil
		}
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			return nil
		}
		return fmt.Errorf("refusing insecure http:// URL %q (use https://, or set CLANKER_DRIVE_ALLOW_INSECURE_HTTP=1 to override)", raw)
	default:
		return fmt.Errorf("unsupported URL scheme %q (expected https://)", u.Scheme)
	}
}

func readBodyLimited(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("response body exceeds %d byte limit", limit)
	}
	return data, nil
}

type idleTimeoutConn struct {
	net.Conn
	timeout time.Duration
}

func (c *idleTimeoutConn) Read(b []byte) (int, error) {
	if c.timeout > 0 {
		_ = c.Conn.SetDeadline(time.Now().Add(c.timeout))
	}
	return c.Conn.Read(b)
}

func (c *idleTimeoutConn) Write(b []byte) (int, error) {
	if c.timeout > 0 {
		_ = c.Conn.SetDeadline(time.Now().Add(c.timeout))
	}
	return c.Conn.Write(b)
}

func New(baseURL, token string) *Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = 16
	transport.MaxIdleConnsPerHost = 8
	transport.IdleConnTimeout = 90 * time.Second

	streamTransport := transport.Clone()
	streamTransport.TLSHandshakeTimeout = 15 * time.Second
	streamTransport.ResponseHeaderTimeout = 60 * time.Second
	dialer := &net.Dialer{
		Timeout:   30 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	streamTransport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := dialer.DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return &idleTimeoutConn{Conn: conn, timeout: 90 * time.Second}, nil
	}

	noRedirect := func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &Client{
		BaseURL: strings.TrimRight(baseURL, "/"),
		Token:   token,
		HTTP: &http.Client{
			Transport:     transport,
			Timeout:       60 * time.Second,
			CheckRedirect: noRedirect,
		},
		StreamHTTP: &http.Client{
			Transport:     streamTransport,
			CheckRedirect: noRedirect,
		},
	}
}

func (c *Client) streamHTTP() *http.Client {
	if c.StreamHTTP != nil {
		return c.StreamHTTP
	}
	return c.HTTP
}

func parseAPIError(status int, raw []byte) *APIError {
	apiErr := &APIError{
		Status:  status,
		Code:    "http_error",
		Message: strings.TrimSpace(string(raw)),
	}
	var env struct {
		Error struct {
			Code    string          `json:"code"`
			Message string          `json:"message"`
			Details json.RawMessage `json:"details"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &env) == nil && env.Error.Code != "" {
		apiErr.Code = env.Error.Code
		apiErr.Message = env.Error.Message
		if len(env.Error.Details) > 0 {
			var det struct {
				Current      *FileRecord `json:"current"`
				ExistingPath string      `json:"existing_path"`
			}
			if json.Unmarshal(env.Error.Details, &det) == nil {
				apiErr.Current = det.Current
				apiErr.ExistingPath = det.ExistingPath
			}
		}
	}
	return apiErr
}

func (c *Client) ServerVersion() int64 {
	return c.serverVersion.Load()
}

func (c *Client) recordVersion(h http.Header) {
	if v := h.Get("X-Clanker-Drive-Version"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			c.serverVersion.Store(n)
		}
	}
}

func (c *Client) doJSON(ctx context.Context, method, path string, query url.Values, reqBody any, out any) error {
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return err
	}
	u := c.BaseURL + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	var body io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	c.recordVersion(resp.Header)

	raw, err := readBodyLimited(resp.Body, maxJSONResponseBytes)
	if err != nil {
		return err
	}

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return fmt.Errorf("unexpected HTTP redirect (%d) from server", resp.StatusCode)
	}
	if resp.StatusCode >= 400 {
		return parseAPIError(resp.StatusCode, raw)
	}

	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("decode response: %w", err)
		}
	}
	return nil
}

func (c *Client) Health(ctx context.Context) (HealthResponse, error) {
	var out HealthResponse
	err := c.doJSON(ctx, http.MethodGet, "/v1/health", nil, nil, &out)
	if err == nil {
		c.updateCapsFromHealth(out)
	}
	return out, err
}

func (c *Client) updateCapsFromHealth(h HealthResponse) ServerCapabilities {
	caps := DefaultCapabilities()
	caps.BlobStorage = h.BlobStorage
	caps.DirectUpload = h.DirectUpload
	if h.InlineMaxBytes > 0 {
		caps.InlineMaxBytes = h.InlineMaxBytes
	}
	if h.MaxFileBytes > 0 {
		caps.MaxFileBytes = h.MaxFileBytes
	} else if !h.BlobStorage {
		caps.MaxFileBytes = 2 * 1024 * 1024
	}
	if h.WorkerMaxFileBytes > 0 {
		caps.WorkerMaxFileBytes = h.WorkerMaxFileBytes
	} else if !h.DirectUpload && h.MaxFileBytes > 0 {
		caps.WorkerMaxFileBytes = h.MaxFileBytes
	}
	if h.DirectUploadThresholdBytes > 0 {
		caps.DirectUploadThresholdBytes = h.DirectUploadThresholdBytes
	}
	if h.MultipartThresholdBytes > 0 {
		caps.MultipartThresholdBytes = h.MultipartThresholdBytes
	}
	if h.MultipartPartSizeBytes > 0 {
		caps.MultipartPartSizeBytes = h.MultipartPartSizeBytes
	}
	c.capsMu.Lock()
	c.caps = caps
	c.capsLoaded = true
	c.capsMu.Unlock()
	return caps
}

// Capabilities returns cached server transfer capabilities, fetching /v1/health if needed.
func (c *Client) Capabilities(ctx context.Context) (ServerCapabilities, error) {
	c.capsMu.Lock()
	if c.capsLoaded {
		caps := c.caps
		c.capsMu.Unlock()
		return caps, nil
	}
	c.capsMu.Unlock()

	h, err := c.Health(ctx)
	if err != nil {
		return DefaultCapabilities(), err
	}
	return c.updateCapsFromHealth(h), nil
}

// InvalidateCapabilities clears cached server capabilities so the next call re-fetches /v1/health.
func (c *Client) InvalidateCapabilities() {
	c.capsMu.Lock()
	c.capsLoaded = false
	c.capsMu.Unlock()
}

func (c *Client) GetChanges(ctx context.Context, since int64, limit int, maxBytes int) (ChangesResponse, error) {
	q := url.Values{}
	q.Set("since", strconv.FormatInt(since, 10))
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if maxBytes > 0 {
		q.Set("max_bytes", strconv.Itoa(maxBytes))
	}
	var out ChangesResponse
	err := c.doJSON(ctx, http.MethodGet, "/v1/changes", q, nil, &out)
	return out, err
}

func (c *Client) ListFiles(ctx context.Context, prefix string) (ListFilesResponse, error) {
	q := url.Values{}
	if prefix != "" {
		q.Set("prefix", prefix)
	}
	var out ListFilesResponse
	err := c.doJSON(ctx, http.MethodGet, "/v1/files", q, nil, &out)
	return out, err
}

func (c *Client) GetFile(ctx context.Context, path string) (FileRecord, error) {
	q := url.Values{}
	q.Set("path", path)
	var out FileRecord
	err := c.doJSON(ctx, http.MethodGet, "/v1/file", q, nil, &out)
	return out, err
}

func (c *Client) PutFile(ctx context.Context, path, content string, baseSeq *int64, force bool) (FileRecord, error) {
	return c.PutFileWithType(ctx, path, content, "", baseSeq, force)
}

func (c *Client) PutFileWithType(ctx context.Context, path, content, contentType string, baseSeq *int64, force bool) (FileRecord, error) {
	payload := map[string]any{
		"path":    path,
		"content": content,
	}
	if contentType != "" {
		payload["content_type"] = contentType
	}
	if baseSeq != nil {
		payload["base_seq"] = *baseSeq
	}
	if force {
		payload["force"] = true
	}
	var out FileRecord
	err := c.doJSON(ctx, http.MethodPut, "/v1/file", nil, payload, &out)
	return out, err
}

// CommitBlob attempts a 0-byte metadata-only commit when an identical R2 blob already exists.
func (c *Client) CommitBlob(ctx context.Context, path, sha256Hex string, size int64, contentType string, baseSeq *int64, force bool) (FileRecord, error) {
	payload := map[string]any{
		"path": path,
		"hash": strings.ToLower(sha256Hex),
		"size": size,
	}
	if contentType != "" {
		payload["content_type"] = contentType
	}
	if baseSeq != nil {
		payload["base_seq"] = *baseSeq
	}
	if force {
		payload["force"] = true
	}
	var out FileRecord
	err := c.doJSON(ctx, http.MethodPost, "/v1/file/commit", nil, payload, &out)
	return out, err
}

// PutFileRaw streams a file body directly to PUT /v1/file/raw with exact Content-Length and SHA-256 verification.
func (c *Client) PutFileRaw(ctx context.Context, path string, body io.Reader, size int64, sha256Hex, contentType string, baseSeq *int64, force bool) (FileRecord, error) {
	var out FileRecord
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return out, err
	}
	q := url.Values{}
	q.Set("path", path)
	if baseSeq != nil {
		q.Set("base_seq", strconv.FormatInt(*baseSeq, 10))
	}
	if force {
		q.Set("force", "1")
	}
	u := c.BaseURL + "/v1/file/raw?" + q.Encode()

	var reqBody io.Reader = body
	if size == 0 {
		reqBody = http.NoBody
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, u, reqBody)
	if err != nil {
		return out, err
	}
	req.ContentLength = size
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("X-Clanker-Drive-SHA256", strings.ToLower(sha256Hex))
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	req.Header.Set("Content-Type", contentType)

	resp, err := c.streamHTTP().Do(req)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()
	c.recordVersion(resp.Header)

	raw, err := readBodyLimited(resp.Body, maxJSONResponseBytes)
	if err != nil {
		return out, err
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return out, fmt.Errorf("unexpected HTTP redirect (%d) from server", resp.StatusCode)
	}
	if resp.StatusCode >= 400 {
		return out, parseAPIError(resp.StatusCode, raw)
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			return out, fmt.Errorf("decode response: %w", err)
		}
	}
	return out, nil
}

func (c *Client) downloadStream(ctx context.Context, endpoint string, query url.Values, dst io.Writer, maxBytes int64) (written int64, expectedHash, actualHash, contentType string, err error) {
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return 0, "", "", "", err
	}
	u := c.BaseURL + endpoint
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return 0, "", "", "", err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)

	resp, err := c.streamHTTP().Do(req)
	if err != nil {
		return 0, "", "", "", err
	}
	defer resp.Body.Close()
	c.recordVersion(resp.Header)

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return 0, "", "", "", fmt.Errorf("unexpected HTTP redirect (%d) from server", resp.StatusCode)
	}
	if resp.StatusCode >= 400 {
		raw, _ := readBodyLimited(resp.Body, maxJSONResponseBytes)
		return 0, "", "", "", parseAPIError(resp.StatusCode, raw)
	}

	h := sha256.New()
	var r io.Reader = resp.Body
	if maxBytes > 0 {
		r = io.LimitReader(resp.Body, maxBytes+1)
	}
	buf := make([]byte, 32*1024)
	n, copyErr := io.CopyBuffer(io.MultiWriter(dst, h), r, buf)
	if copyErr != nil {
		return n, "", "", "", copyErr
	}
	if maxBytes > 0 && n > maxBytes {
		return n, "", "", "", fmt.Errorf("%w (%d bytes)", ErrStreamLimitExceeded, maxBytes)
	}
	return n, strings.ToLower(strings.TrimSpace(resp.Header.Get("X-Clanker-Drive-SHA256"))), hex.EncodeToString(h.Sum(nil)), resp.Header.Get("Content-Type"), nil
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < 64; i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

// DownloadBlob streams GET /v1/blob/:hash directly into dst while computing SHA-256.
func (c *Client) DownloadBlob(ctx context.Context, hash string, dst io.Writer, maxBytes int64) (written int64, actualHash string, err error) {
	if !isValidSHA256Hex(hash) {
		return 0, "", fmt.Errorf("invalid blob sha256 hash %q", hash)
	}
	n, _, actual, _, err := c.downloadStream(ctx, "/v1/blob/"+strings.ToLower(hash), nil, dst, maxBytes)
	return n, actual, err
}

// DownloadFileRaw streams GET /v1/file?path=...&raw=1 (or /v1/history?path=...&seq=...&raw=1) into dst.
func (c *Client) DownloadFileRaw(ctx context.Context, path string, seq *int64, dst io.Writer, maxBytes int64) (written int64, expectedHash, actualHash, contentType string, err error) {
	q := url.Values{}
	q.Set("path", path)
	q.Set("raw", "1")
	endpoint := "/v1/file"
	if seq != nil {
		endpoint = "/v1/history"
		q.Set("seq", strconv.FormatInt(*seq, 10))
	}
	return c.downloadStream(ctx, endpoint, q, dst, maxBytes)
}

// RestoreFile restores a historical version server-side via POST /v1/restore.
func (c *Client) RestoreFile(ctx context.Context, path string, seq int64) (FileRecord, error) {
	payload := map[string]any{
		"path": path,
		"seq":  seq,
	}
	var out FileRecord
	err := c.doJSON(ctx, http.MethodPost, "/v1/restore", nil, payload, &out)
	return out, err
}

func (c *Client) PatchFile(ctx context.Context, path, oldStr, newStr string, baseSeq *int64) (FileRecord, error) {
	payload := map[string]any{
		"path":    path,
		"old_str": oldStr,
		"new_str": newStr,
	}
	if baseSeq != nil {
		payload["base_seq"] = *baseSeq
	}
	var out FileRecord
	err := c.doJSON(ctx, http.MethodPatch, "/v1/file", nil, payload, &out)
	return out, err
}

func (c *Client) DeleteFile(ctx context.Context, path string, baseSeq *int64, force bool) (DeleteResponse, error) {
	q := url.Values{}
	q.Set("path", path)
	if baseSeq != nil {
		q.Set("base_seq", strconv.FormatInt(*baseSeq, 10))
	}
	if force {
		q.Set("force", "1")
	}
	var out DeleteResponse
	err := c.doJSON(ctx, http.MethodDelete, "/v1/file", q, nil, &out)
	return out, err
}

func (c *Client) MoveFile(ctx context.Context, from, to string) (MoveResponse, error) {
	return c.MoveFileWithBaseSeq(ctx, from, to, nil)
}

func (c *Client) MoveFileWithBaseSeq(ctx context.Context, from, to string, baseSeq *int64) (MoveResponse, error) {
	payload := map[string]any{"from": from, "to": to}
	if baseSeq != nil {
		payload["base_seq"] = *baseSeq
	}
	var out MoveResponse
	err := c.doJSON(ctx, http.MethodPost, "/v1/move", nil, payload, &out)
	return out, err
}

func (c *Client) Search(ctx context.Context, query, prefix string, limit int) (SearchResponse, error) {
	q := url.Values{}
	q.Set("q", query)
	if prefix != "" {
		q.Set("prefix", prefix)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out SearchResponse
	err := c.doJSON(ctx, http.MethodGet, "/v1/search", q, nil, &out)
	return out, err
}

func (c *Client) History(ctx context.Context, path string, seq *int64) (HistoryResponse, error) {
	q := url.Values{}
	q.Set("path", path)
	if seq != nil {
		q.Set("seq", strconv.FormatInt(*seq, 10))
	}
	var out HistoryResponse
	err := c.doJSON(ctx, http.MethodGet, "/v1/history", q, nil, &out)
	return out, err
}

func (c *Client) DownloadBinary(ctx context.Context, target string) (data []byte, sha256Hex string, ver int64, err error) {
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return nil, "", 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/bin/"+target, nil)
	if err != nil {
		return nil, "", 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, "", 0, err
	}
	defer resp.Body.Close()
	c.recordVersion(resp.Header)
	raw, err := readBodyLimited(resp.Body, maxBinaryResponseBytes)
	if err != nil {
		return nil, "", 0, err
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, "", 0, fmt.Errorf("download binary: unexpected HTTP redirect (%d)", resp.StatusCode)
	}
	if resp.StatusCode >= 400 {
		return nil, "", 0, fmt.Errorf("download binary (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return raw, strings.TrimSpace(resp.Header.Get("X-Clanker-Drive-SHA256")), c.ServerVersion(), nil
}

func (c *Client) DownloadSkill(ctx context.Context) ([]byte, error) {
	return c.downloadSkillURL(ctx, c.BaseURL+"/skill")
}

func (c *Client) ListSkillFiles(ctx context.Context) ([]string, error) {
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/skill/manifest.json", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	c.recordVersion(resp.Header)
	raw, err := readBodyLimited(resp.Body, maxSkillResponseBytes)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, fmt.Errorf("list skill files: unexpected HTTP redirect (%d)", resp.StatusCode)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("list skill files (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out struct {
		Files []string `json:"files"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("decode skill manifest: %w", err)
	}
	return out.Files, nil
}

func (c *Client) DownloadSkillFile(ctx context.Context, relPath string) ([]byte, error) {
	parts := strings.Split(relPath, "/")
	escaped := make([]string, len(parts))
	for i, p := range parts {
		if p == "" || p == "." || p == ".." || strings.ContainsAny(p, `\:`) {
			return nil, fmt.Errorf("invalid skill file path: %q", relPath)
		}
		escaped[i] = url.PathEscape(p)
	}
	return c.downloadSkillURL(ctx, c.BaseURL+"/skill/"+strings.Join(escaped, "/"))
}

func (c *Client) downloadSkillURL(ctx context.Context, endpoint string) ([]byte, error) {
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	c.recordVersion(resp.Header)
	raw, err := readBodyLimited(resp.Body, maxSkillResponseBytes)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, fmt.Errorf("download skill: unexpected HTTP redirect (%d)", resp.StatusCode)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("download skill (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return raw, nil
}

func (c *Client) wsURL() (string, error) {
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return "", err
	}
	u, err := url.Parse(c.BaseURL)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	case "ws", "wss":
	default:
		return "", fmt.Errorf("unsupported URL scheme: %s", u.Scheme)
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/v1/ws"
	return u.String(), nil
}

// WatchWS connects to the notify-only WebSocket channel, invokes onConnect once
// connected, and forwards ChangeNotify hints to onNotify until ctx is canceled
// or the socket drops.
func (c *Client) WatchWS(ctx context.Context, onConnect func(), onNotify func(ChangeNotify)) error {
	wsEndpoint, err := c.wsURL()
	if err != nil {
		return err
	}

	dialCtx, cancelDial := context.WithTimeout(ctx, 15*time.Second)
	defer cancelDial()

	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+c.Token)
	conn, resp, err := websocket.Dial(dialCtx, wsEndpoint, &websocket.DialOptions{
		HTTPHeader: headers,
	})
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			return fmt.Errorf("%w: websocket dial 401", ErrAuthRevoked)
		}
		return err
	}
	defer conn.CloseNow()

	// Explicit read limit (overrides coder/websocket's 32 KiB default).
	conn.SetReadLimit(1 << 20)

	if onConnect != nil {
		onConnect()
	}

	connCtx, cancelConn := context.WithCancel(ctx)
	defer cancelConn()

	// Periodic RFC 6455 Ping keepalive detects half-open TCP sockets after laptop
	// sleep/wake without waking the hibernated Cloudflare Durable Object.
	pingErr := make(chan error, 1)
	go func() {
		ticker := time.NewTicker(35 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-connCtx.Done():
				return
			case <-ticker.C:
				pCtx, pCancel := context.WithTimeout(connCtx, 10*time.Second)
				err := conn.Ping(pCtx)
				pCancel()
				if err != nil {
					select {
					case pingErr <- err:
					default:
					}
					cancelConn()
					return
				}
			}
		}
	}()

	for {
		msgType, data, err := conn.Read(connCtx)
		if err != nil {
			select {
			case pErr := <-pingErr:
				return fmt.Errorf("ws ping failed: %w", pErr)
			default:
			}
			if errors.Is(ctx.Err(), context.Canceled) {
				_ = conn.Close(websocket.StatusNormalClosure, "shutdown")
				return ctx.Err()
			}
			if websocket.CloseStatus(err) == 4001 {
				return fmt.Errorf("%w: %v", ErrAuthRevoked, err)
			}
			return err
		}
		if msgType != websocket.MessageText {
			continue
		}
		var evt ChangeNotify
		if err := json.Unmarshal(data, &evt); err != nil {
			continue
		}
		if evt.Type == "change" && onNotify != nil {
			onNotify(evt)
		}
	}
}

// StartDeviceAuth initiates an RFC 8628 OAuth Device Authorization Flow.
func StartDeviceAuth(ctx context.Context, baseURL string, reqBody DeviceAuthRequest) (DeviceAuthResponse, error) {
	var out DeviceAuthResponse
	if err := ValidateBaseURL(baseURL); err != nil {
		return out, err
	}
	payload, err := json.Marshal(reqBody)
	if err != nil {
		return out, err
	}
	endpoint := strings.TrimRight(baseURL, "/") + "/oauth/device/code"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return out, err
	}
	req.Header.Set("Content-Type", "application/json")
	httpClient := &http.Client{
		Timeout: 30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return out, fmt.Errorf("unexpected redirect (%d) from device auth endpoint", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return out, err
	}
	if resp.StatusCode >= 400 {
		return out, parseAPIError(resp.StatusCode, raw)
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, fmt.Errorf("decode device auth response: %w", err)
	}
	return out, nil
}

// PollDeviceToken polls POST /oauth/device/token once.
// If the server returns an OAuth error (e.g. authorization_pending, slow_down, access_denied, expired_token),
// oauthErr is populated and err is nil.
func PollDeviceToken(ctx context.Context, baseURL, deviceCode string) (DeviceTokenResponse, string, error) {
	var out DeviceTokenResponse
	if err := ValidateBaseURL(baseURL); err != nil {
		return out, "", err
	}
	payload, err := json.Marshal(map[string]string{"device_code": deviceCode})
	if err != nil {
		return out, "", err
	}
	endpoint := strings.TrimRight(baseURL, "/") + "/oauth/device/token"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return out, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	httpClient := &http.Client{
		Timeout: 30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return out, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return out, "", fmt.Errorf("unexpected redirect (%d) from device token endpoint", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return out, "", err
	}
	if resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusTooManyRequests {
		var oauthErr struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &oauthErr) == nil && oauthErr.Error != "" {
			return out, oauthErr.Error, nil
		}
		if resp.StatusCode == http.StatusTooManyRequests {
			return out, "slow_down", nil
		}
	}
	if resp.StatusCode >= 400 {
		return out, "", parseAPIError(resp.StatusCode, raw)
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, "", fmt.Errorf("decode device token response: %w", err)
	}
	return out, "", nil
}

// ListDrives fetches all drives accessible to an account-scoped device token (GET /v1/drives).
func (c *Client) ListDrives(ctx context.Context) (ListDrivesResponse, error) {
	var out ListDrivesResponse
	err := c.doJSON(ctx, http.MethodGet, "/v1/drives", nil, nil, &out)
	return out, err
}

// Whoami returns identity and drive info for hosted tokens (404 on self-hosted servers).
func (c *Client) Whoami(ctx context.Context) (WhoamiResponse, error) {
	var out WhoamiResponse
	err := c.doJSON(ctx, http.MethodGet, "/v1/whoami", nil, nil, &out)
	return out, err
}

// Logout revokes the current token on the server (best-effort).
func (c *Client) Logout(ctx context.Context) error {
	return c.doJSON(ctx, http.MethodPost, "/v1/auth/logout", nil, map[string]any{}, nil)
}
