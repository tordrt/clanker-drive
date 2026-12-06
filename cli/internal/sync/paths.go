package sync

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"mime"
	"net/http"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const (
	InlineMaxBytes       = 256 * 1024       // 256 KiB inline cap when R2 is bound
	LegacyInlineMaxBytes = 2 * 1024 * 1024  // 2 MiB fallback when R2 is unbound
	MaxFileBytes         = 95 * 1024 * 1024 // 95 MiB single-request streaming cap
	MaxDownloadBytes     = 256 * 1024 * 1024
	MaxPathBytes         = 512
	MaxBasenameBytes     = 255
)

var (
	conflictSuffixRe  = regexp.MustCompile(`\.conflict-[a-zA-Z0-9-]+-\d{8}-\d{6}(?:-[0-9a-f]{6})?$`)
	windowsReservedRe = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)`)
)

func SHA256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// DetectContentType determines a clean MIME type from extension, sniffed bytes, and UTF-8 flag.
func DetectContentType(relPath string, sniff []byte, isUTF8 bool) string {
	ext := strings.ToLower(path.Ext(relPath))
	switch ext {
	case ".md", ".markdown":
		return "text/markdown; charset=utf-8"
	case ".txt", ".log", ".csv", ".tsv", ".yaml", ".yml", ".toml", ".ini", ".env":
		if isUTF8 {
			return "text/plain; charset=utf-8"
		}
	case ".json":
		return "application/json; charset=utf-8"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".svg":
		return "image/svg+xml"
	case ".pdf":
		return "application/pdf"
	}
	if ext != "" {
		if t := mime.TypeByExtension(ext); t != "" {
			return t
		}
	}
	if len(sniff) > 0 {
		detected := http.DetectContentType(sniff)
		if detected != "application/octet-stream" {
			return detected
		}
	}
	if isUTF8 {
		return "text/plain; charset=utf-8"
	}
	return "application/octet-stream"
}

// IsIgnoredName reports whether a single path segment (file or directory name)
// should be ignored by the watcher and sync scanner.
func IsIgnoredName(name string) bool {
	if name == "" || name == "." || name == ".." {
		return true
	}
	lower := strings.ToLower(name)
	switch lower {
	case ".git", ".ds_store", "thumbs.db", ".spotlight-v100", ".trashes":
		return true
	}
	if strings.HasPrefix(lower, ".cd-tmp-") || strings.HasPrefix(name, ".#") {
		return true
	}
	if strings.HasSuffix(lower, ".swp") || strings.HasSuffix(lower, ".swo") ||
		strings.HasSuffix(lower, ".tmp") || strings.HasSuffix(name, "~") {
		return true
	}
	return false
}

// IsIgnoredRelPath reports whether any segment in a relative path is ignored.
func IsIgnoredRelPath(rel string) bool {
	slashed := strings.ReplaceAll(filepath.ToSlash(rel), "\\", "/")
	for _, seg := range strings.Split(slashed, "/") {
		if IsIgnoredName(seg) {
			return true
		}
	}
	return false
}

// IsInvalidCrossOSSegment checks for Windows-illegal characters, trailing dots/spaces,
// or Windows reserved device names that break cross-OS sync.
func IsInvalidCrossOSSegment(seg string) bool {
	if seg == "" || strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") {
		return true
	}
	if strings.ContainsAny(seg, `<>:"|?*\`) {
		return true
	}
	if windowsReservedRe.MatchString(seg) {
		return true
	}
	return false
}

// NormalizeRelPath converts a relative OS path to a clean UTF-8 NFC POSIX path.
func NormalizeRelPath(rel string) (string, error) {
	p := norm.NFC.String(strings.ReplaceAll(filepath.ToSlash(rel), "\\", "/"))
	if p == "" || strings.HasPrefix(p, "/") || strings.HasSuffix(p, "/") {
		return "", fmt.Errorf("invalid relative path %q", rel)
	}
	if len(p) > MaxPathBytes {
		return "", fmt.Errorf("path exceeds %d bytes", MaxPathBytes)
	}
	for i := 0; i < len(p); i++ {
		if p[i] < 0x20 || p[i] == 0x7f {
			return "", fmt.Errorf("path contains control character")
		}
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." || IsIgnoredName(seg) || IsInvalidCrossOSSegment(seg) {
			return "", fmt.Errorf("invalid or ignored path segment %q", seg)
		}
	}
	return p, nil
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		if maxBytes <= 0 {
			return ""
		}
		return s
	}
	i := maxBytes
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return s[:i]
}

// IsConflictPath reports whether a relative path looks like a generated conflict file.
func IsConflictPath(rel string) bool {
	base := path.Base(rel)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	return conflictSuffixRe.MatchString(stem)
}

// ConflictPath builds a deterministic, non-cascading conflict filename:
// <dir>/<base>.conflict-<device>-<YYYYMMDD-HHMMSS>-<hash6><ext>
func ConflictPath(relPath, device string, now time.Time, contentHash string) string {
	normPath := norm.NFC.String(filepath.ToSlash(relPath))
	dir := path.Dir(normPath)
	base := path.Base(normPath)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	// Strip any prior .conflict-* suffix so conflicts never nest recursively.
	stem = conflictSuffixRe.ReplaceAllString(stem, "")
	if stem == "" {
		stem = "file"
	}

	hash6 := contentHash
	if len(hash6) > 6 {
		hash6 = hash6[:6]
	}
	if hash6 == "" {
		hash6 = "000000"
	}
	if device == "" {
		device = "device"
	}

	suffix := fmt.Sprintf(".conflict-%s-%s-%s",
		device,
		now.UTC().Format("20060102-150405"),
		hash6,
	)

	dirPrefixLen := 0
	if dir != "." && dir != "" {
		dirPrefixLen = len(dir) + 1
	}
	maxNameBytes := MaxBasenameBytes
	if rem := MaxPathBytes - dirPrefixLen; rem < maxNameBytes {
		maxNameBytes = rem
	}

	// Ensure ext + suffix fit, trimming stem (and ext only if needed) on UTF-8 rune boundaries.
	if len(suffix)+len(ext) >= maxNameBytes {
		ext = ""
	}
	maxStemBytes := maxNameBytes - len(suffix) - len(ext)
	if maxStemBytes < 1 {
		// Path directory is near MaxPathBytes; place conflict at root as a safe fallback.
		dir = "."
		maxStemBytes = MaxBasenameBytes - len(suffix) - len(ext)
	}
	stem = strings.TrimRight(truncateUTF8Bytes(stem, maxStemBytes), ". ")
	if stem == "" {
		stem = "file"
	}

	name := stem + suffix + ext
	if dir == "." || dir == "" {
		return name
	}
	return dir + "/" + name
}
