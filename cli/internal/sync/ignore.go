package sync

import (
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/text/unicode/norm"
)

const (
	// IgnoreFileName is the root-level gitignore-style ignore file synced across devices.
	IgnoreFileName = ".clankerignore"

	// Bounds to prevent CPU/memory DoS from a crafted or oversized synced `.clankerignore`.
	MaxIgnoreFileBytes    = 64 * 1024
	MaxIgnoreRules        = 4096
	MaxIgnorePatternBytes = 512
)

// DefaultClankerIgnore is seeded into a brand-new drive's root during `clanker-drive init`
// and used as the fallback when no `.clankerignore` file exists yet.
const DefaultClankerIgnore = `# clanker-drive ignore rules (gitignore-style, synced across devices).
# Edit or empty this file to customize what is ignored.
# Note: .git/ and internal .cd-tmp-* files are always ignored for safety.

# Obsidian local workspace & plugin state
.obsidian/

# OS metadata
.DS_Store
Thumbs.db
.Spotlight-V100
.Trashes

# Editor temp / swap files
.#*
*.swp
*.swo
*.tmp
*~
`

type ignoreRule struct {
	pattern  string
	segs     []string // pre-split segments when anchored || hasSlash
	negated  bool
	dirOnly  bool
	anchored bool
	hasSlash bool
}

// IgnoreMatcher evaluates gitignore-style patterns from `.clankerignore`
// (plus protocol-level hard ignores such as `.git` and `.cd-tmp-*`).
type IgnoreMatcher struct {
	rules []ignoreRule
}

var defaultIgnoreMatcher = ParseIgnore(DefaultClankerIgnore)

// DefaultIgnoreMatcher returns the built-in default ignore rules.
func DefaultIgnoreMatcher() *IgnoreMatcher {
	return defaultIgnoreMatcher
}

// LoadIgnoreFileRoot loads `.clankerignore` confined inside an open *os.Root.
// If the file does not exist or is not a regular file, it falls back to DefaultIgnoreMatcher().
// If the file exists (even if empty), its rules replace the defaults.
func LoadIgnoreFileRoot(root *os.Root) *IgnoreMatcher {
	if root == nil {
		return defaultIgnoreMatcher
	}
	linfo, err := root.Lstat(IgnoreFileName)
	if err != nil || !linfo.Mode().IsRegular() {
		return defaultIgnoreMatcher
	}
	f, err := root.Open(IgnoreFileName)
	if err != nil {
		return defaultIgnoreMatcher
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil || !os.SameFile(linfo, finfo) || !finfo.Mode().IsRegular() {
		return defaultIgnoreMatcher
	}
	data, err := io.ReadAll(io.LimitReader(f, MaxIgnoreFileBytes+1))
	if err != nil {
		return defaultIgnoreMatcher
	}
	if len(data) > MaxIgnoreFileBytes {
		data = data[:MaxIgnoreFileBytes]
	}
	return ParseIgnore(string(data))
}

// LoadIgnoreFile loads `<syncDir>/.clankerignore` via a root-confined *os.Root.
func LoadIgnoreFile(syncDir string) *IgnoreMatcher {
	if syncDir == "" {
		return defaultIgnoreMatcher
	}
	root, err := os.OpenRoot(syncDir)
	if err != nil {
		return defaultIgnoreMatcher
	}
	defer root.Close()
	return LoadIgnoreFileRoot(root)
}

// ParseIgnore parses gitignore-style lines into an IgnoreMatcher.
func ParseIgnore(content string) *IgnoreMatcher {
	var rules []ignoreRule
	for _, rawLine := range strings.Split(content, "\n") {
		if len(rules) >= MaxIgnoreRules {
			break
		}
		line := strings.TrimSuffix(rawLine, "\r")
		line = trimUnescapedTrailingSpaces(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		negated := false
		if strings.HasPrefix(line, "!") {
			negated = true
			line = line[1:]
		} else if strings.HasPrefix(line, `\#`) || strings.HasPrefix(line, `\!`) {
			line = line[1:]
		}
		if line == "" {
			continue
		}

		dirOnly := false
		if strings.HasSuffix(line, "/") {
			dirOnly = true
			line = strings.TrimRight(line, "/")
		}
		if line == "" {
			continue
		}

		anchored := false
		if strings.HasPrefix(line, "/") {
			anchored = true
			line = strings.TrimLeft(line, "/")
		}
		if line == "" || len(line) > MaxIgnorePatternBytes {
			continue
		}

		// Normalize to NFC lowercase for consistent cross-OS matching (macOS/Windows/Linux).
		line = strings.ToLower(norm.NFC.String(strings.ReplaceAll(line, `\ `, " ")))
		hasSlash := strings.Contains(line, "/")

		var segs []string
		if anchored || hasSlash {
			rawSegs := strings.Split(line, "/")
			// Collapse consecutive ** segments at parse time.
			segs = make([]string, 0, len(rawSegs))
			for _, s := range rawSegs {
				if s == "**" && len(segs) > 0 && segs[len(segs)-1] == "**" {
					continue
				}
				segs = append(segs, s)
			}
		}

		rules = append(rules, ignoreRule{
			pattern:  line,
			segs:     segs,
			negated:  negated,
			dirOnly:  dirOnly,
			anchored: anchored,
			hasSlash: hasSlash,
		})
	}
	return &IgnoreMatcher{rules: rules}
}

func trimUnescapedTrailingSpaces(s string) string {
	for len(s) > 0 && (s[len(s)-1] == ' ' || s[len(s)-1] == '\t') {
		if len(s) >= 2 && s[len(s)-2] == '\\' {
			break
		}
		s = s[:len(s)-1]
	}
	return s
}

// Match reports whether relPath (relative to the drive root, using '/' or OS separators)
// should be ignored. isDir must be true when relPath is a directory.
//
// Protocol-level hard ignores (`.git`, `.cd-tmp-*`) always match.
// `.clankerignore` itself is never ignored so rules stay synced across devices.
func (m *IgnoreMatcher) Match(relPath string, isDir bool) bool {
	// Normalize both OS separators and literal backslashes identically to NormalizeRelPath.
	cleaned := norm.NFC.String(strings.ReplaceAll(filepath.ToSlash(relPath), "\\", "/"))
	cleaned = strings.TrimPrefix(cleaned, "./")
	cleaned = strings.Trim(cleaned, "/")
	if cleaned == "" {
		return true
	}

	segs := strings.Split(cleaned, "/")
	for _, seg := range segs {
		if IsHardIgnoredName(seg) {
			return true
		}
	}

	// Never ignore the root `.clankerignore` file itself.
	if !isDir && len(segs) == 1 && strings.EqualFold(segs[0], IgnoreFileName) {
		return false
	}

	if m == nil || len(m.rules) == 0 {
		return false
	}

	lower := strings.ToLower(cleaned)
	lowerSegs := strings.Split(lower, "/")

	// Check parent directories first (like gitignore: if an ancestor dir is ignored,
	// everything beneath it is ignored).
	for i := 0; i < len(lowerSegs)-1; i++ {
		if m.matchExact(lowerSegs[:i+1], lowerSegs[i], true) {
			return true
		}
	}

	return m.matchExact(lowerSegs, lowerSegs[len(lowerSegs)-1], isDir)
}

func (m *IgnoreMatcher) matchExact(lowerSegs []string, lowerBase string, isDir bool) bool {
	ignored := false
	for _, r := range m.rules {
		if r.dirOnly && !isDir {
			continue
		}
		if ruleMatches(r, lowerSegs, lowerBase) {
			ignored = !r.negated
		}
	}
	return ignored
}

func ruleMatches(r ignoreRule, lowerSegs []string, lowerBase string) bool {
	if !r.anchored && !r.hasSlash {
		return matchGlobSegment(r.pattern, lowerBase)
	}
	return matchPathSegs(r.segs, lowerSegs)
}

// matchGlobSegment matches a single path segment against a glob pattern (*, ?, [abc]).
func matchGlobSegment(pattern, s string) bool {
	return matchGlobSegRunes([]rune(pattern), []rune(s))
}

func matchGlobSegRunes(p, s []rune) bool {
	pi, si := 0, 0
	starP, starS := -1, -1
	for si < len(s) {
		if pi < len(p) && p[pi] == '*' {
			starP = pi
			starS = si
			pi++
			continue
		}
		if pi < len(p) && p[pi] == '?' {
			pi++
			si++
			continue
		}
		if pi < len(p) && p[pi] == '[' {
			matched, nextP := matchCharClass(p[pi:], s[si])
			if nextP > 0 {
				if matched {
					pi += nextP
					si++
					continue
				}
				// Valid character class that did not match: fall through to star-backtrack.
				if starP != -1 {
					pi = starP + 1
					starS++
					si = starS
					continue
				}
				return false
			}
			// Unclosed '[': treat as literal '[' below.
		}
		if pi < len(p) && p[pi] == s[si] {
			pi++
			si++
			continue
		}
		if starP != -1 {
			pi = starP + 1
			starS++
			si = starS
			continue
		}
		return false
	}
	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}

// matchCharClass parses a bracket expression starting at p[0] == '['.
// Returns (matched, consumedLen). consumedLen == 0 means no closing ']' was found.
func matchCharClass(p []rune, ch rune) (bool, int) {
	if len(p) < 3 || p[0] != '[' {
		return false, 0
	}
	neg := false
	i := 1
	if p[i] == '!' || p[i] == '^' {
		neg = true
		i++
	}
	start := i
	matched := false
	for i < len(p) {
		if p[i] == ']' && i > start {
			if neg {
				return !matched, i + 1
			}
			return matched, i + 1
		}
		if i+2 < len(p) && p[i+1] == '-' && p[i+2] != ']' {
			if ch >= p[i] && ch <= p[i+2] {
				matched = true
			}
			i += 3
			continue
		}
		if ch == p[i] {
			matched = true
		}
		i++
	}
	return false, 0
}

// matchPathSegs matches pre-split slash-separated path segments against pattern segments
// that may contain `**`, in guaranteed O(len(p) * len(t)) time (no exponential backtracking).
//
// A trailing `**` after a prefix (e.g., `foo/**` or `**/cache/**`) requires at least one
// remaining target segment, matching gitignore semantics so `foo/**` does not match `foo` itself.
func matchPathSegs(p, t []string) bool {
	if len(p) == 0 {
		return len(t) == 0
	}
	trailingGlobstar := len(p) > 1 && p[len(p)-1] == "**"

	pi, ti := 0, 0
	starP, starT := -1, -1
	for ti < len(t) {
		if pi < len(p) && p[pi] == "**" {
			// If this is a trailing `**` (len(p) > 1), it matches all remaining segments
			// because we are inside the loop (ti < len(t)), meaning >=1 segment remains.
			if pi == len(p)-1 {
				return true
			}
			starP = pi
			starT = ti
			pi++
			continue
		}
		if pi < len(p) && matchGlobSegment(p[pi], t[ti]) {
			pi++
			ti++
			continue
		}
		if starP != -1 {
			pi = starP + 1
			starT++
			ti = starT
			continue
		}
		return false
	}

	// All target segments consumed.
	if trailingGlobstar && pi == len(p)-1 {
		// Trailing `**` with zero segments left to match: do not match `foo` for `foo/**`.
		return false
	}
	for pi < len(p) && p[pi] == "**" {
		pi++
	}
	return pi == len(p)
}
