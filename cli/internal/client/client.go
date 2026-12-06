package client

import (
	"bytes"
	"context"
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
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

type FileMeta struct {
	Path      string `json:"path"`
	Hash      string `json:"hash"`
	Size      int    `json:"size"`
	Seq       int64  `json:"seq"`
	Deleted   bool   `json:"deleted"`
	UpdatedAt string `json:"updated_at"`
	UpdatedBy string `json:"updated_by"`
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
	Path      string `json:"path"`
	Seq       int64  `json:"seq"`
	UpdatedAt string `json:"updated_at"`
	Snippet   string `json:"snippet"`
}

type SearchResponse struct {
	Query string      `json:"query"`
	Mode  string      `json:"mode"`
	Hits  []SearchHit `json:"hits"`
}

type VersionSummary struct {
	Seq       int64  `json:"seq"`
	Hash      string `json:"hash"`
	Size      int    `json:"size"`
	Deleted   bool   `json:"deleted"`
	UpdatedAt string `json:"updated_at"`
	UpdatedBy string `json:"updated_by"`
}

type HistoryResponse struct {
	Path     string           `json:"path"`
	Versions []VersionSummary `json:"versions,omitempty"`
	Version  *FileRecord      `json:"version,omitempty"`
}

type HealthResponse struct {
	LiveFiles        int   `json:"live_files"`
	Tombstones       int   `json:"tombstones"`
	LatestSeq        int64 `json:"latest_seq"`
	TotalBytes       int64 `json:"total_bytes"`
	VersionsCount    int64 `json:"versions_count"`
	VersionsBytes    int64 `json:"versions_bytes"`
	ConnectedClients int   `json:"connected_clients"`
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
	serverVersion atomic.Int64
}

const (
	maxJSONResponseBytes   = 24 * 1024 * 1024 // 24 MiB (covers byte-paginated changes + JSON overhead)
	maxBinaryResponseBytes = 64 * 1024 * 1024 // 64 MiB
	maxSkillResponseBytes  = 1 * 1024 * 1024  // 1 MiB
)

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

func New(baseURL, token string) *Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = 16
	transport.MaxIdleConnsPerHost = 8
	transport.IdleConnTimeout = 90 * time.Second
	return &Client{
		BaseURL: strings.TrimRight(baseURL, "/"),
		Token:   token,
		HTTP: &http.Client{
			Transport: transport,
			Timeout:   60 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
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
		apiErr := &APIError{
			Status:  resp.StatusCode,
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
	return out, err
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
	payload := map[string]any{
		"path":    path,
		"content": content,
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
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/skill", nil)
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
	conn, _, err := websocket.Dial(dialCtx, wsEndpoint, &websocket.DialOptions{
		HTTPHeader: headers,
	})
	if err != nil {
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
