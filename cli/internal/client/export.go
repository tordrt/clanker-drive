package client

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
)

// ExportVersion is one retained version from GET /v1/export/versions (see docs/export-format.md).
type ExportVersion struct {
	Seq         int64  `json:"seq"`
	Path        string `json:"path"`
	Deleted     bool   `json:"deleted"`
	Hash        string `json:"hash"`
	Size        int64  `json:"size"`
	ContentType string `json:"content_type"`
	Storage     string `json:"storage"`
	UpdatedAt   string `json:"updated_at"`
	UpdatedBy   string `json:"updated_by"`
	// Content is set for inline (text) versions only; nil means fetch the bytes by Hash.
	Content *string `json:"content,omitempty"`
}

// ExportVersionsPage is one page of GET /v1/export/versions.
type ExportVersionsPage struct {
	Format        string          `json:"format"`
	FormatVersion int             `json:"format_version"`
	DriveID       string          `json:"drive_id"`
	PathPrefixes  []string        `json:"path_prefixes,omitempty"`
	Versions      []ExportVersion `json:"versions"`
	NextAfter     int64           `json:"next_after"`
	HasMore       bool            `json:"has_more"`
	LatestSeq     int64           `json:"latest_seq"`
}

// ExportVersions fetches the retained versions with seq > after, in seq order. maxBytes bounds the
// inline content in the page (the server always returns at least one version).
func (c *Client) ExportVersions(ctx context.Context, after int64, limit int, maxBytes int) (ExportVersionsPage, error) {
	q := url.Values{}
	q.Set("after", strconv.FormatInt(after, 10))
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if maxBytes > 0 {
		q.Set("max_bytes", strconv.Itoa(maxBytes))
	}
	var out ExportVersionsPage
	err := c.doJSON(ctx, http.MethodGet, "/v1/export/versions", q, nil, &out)
	return out, err
}
