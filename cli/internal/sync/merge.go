package sync

import (
	"bytes"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	// MaxMergeBytes caps the per-version byte size eligible for automatic 3-way merge.
	MaxMergeBytes = InlineMaxBytes // 256 KiB
	// MaxMergeLines caps the per-version line count eligible for automatic 3-way merge.
	MaxMergeLines = 10_000
	// MaxMergeEditDist caps the Myers O(ND) edit distance so heavily rewritten files
	// bail out quickly and fall back to a lossless .conflict-* copy.
	MaxMergeEditDist = 2_000
)

type diffHunk struct {
	baseStart int
	baseEnd   int
	repl      []string
}

// isMergeableText reports whether b is bounded, valid UTF-8 text without NUL bytes.
func isMergeableText(b []byte) bool {
	if len(b) > MaxMergeBytes {
		return false
	}
	if bytes.IndexByte(b, 0) >= 0 {
		return false
	}
	return utf8.Valid(b)
}

// splitLinesKeepEOL splits s into lines while preserving each line's exact
// terminator (\n, \r\n, or none on the final line).
func splitLinesKeepEOL(s string) []string {
	if s == "" {
		return nil
	}
	n := strings.Count(s, "\n") + 1
	lines := make([]string, 0, n)
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			lines = append(lines, s[start:i+1])
			start = i + 1
		}
	}
	if start < len(s) {
		lines = append(lines, s[start:])
	}
	return lines
}

// Merge3 performs a strict, lossless line-based 3-way merge of local and remote
// against their common ancestor base.
//
// It returns (merged, true) ONLY when:
//   - all three inputs are valid, NUL-free UTF-8 within size/line/edit-distance bounds, and
//   - every change in local and remote is either identical (same base span and replacement)
//     or strictly non-overlapping with at least one unchanged base line separating hunks.
//
// It NEVER writes conflict markers (<<<<<<<). On any overlap, ambiguity, or bound
// violation it returns (nil, false) so the caller falls back to a .conflict-* copy.
func Merge3(base, local, remote []byte) ([]byte, bool) {
	if !isMergeableText(base) || !isMergeableText(local) || !isMergeableText(remote) {
		return nil, false
	}
	if bytes.Equal(local, remote) {
		return append([]byte(nil), local...), true
	}
	if bytes.Equal(base, local) {
		return append([]byte(nil), remote...), true
	}
	if bytes.Equal(base, remote) {
		return append([]byte(nil), local...), true
	}

	baseLines := splitLinesKeepEOL(string(base))
	localLines := splitLinesKeepEOL(string(local))
	remoteLines := splitLinesKeepEOL(string(remote))
	if len(baseLines) > MaxMergeLines || len(localLines) > MaxMergeLines || len(remoteLines) > MaxMergeLines {
		return nil, false
	}

	localHunks, ok := diffLines(baseLines, localLines, MaxMergeEditDist)
	if !ok {
		return nil, false
	}
	remoteHunks, ok := diffLines(baseLines, remoteLines, MaxMergeEditDist)
	if !ok {
		return nil, false
	}

	out := make([]string, 0, max(len(localLines), len(remoteLines)))
	pos := 0
	i, j := 0, 0

	for i < len(localHunks) || j < len(remoteHunks) {
		if j >= len(remoteHunks) {
			a := localHunks[i]
			out = append(out, baseLines[pos:a.baseStart]...)
			out = append(out, a.repl...)
			pos = a.baseEnd
			i++
			continue
		}
		if i >= len(localHunks) {
			b := remoteHunks[j]
			out = append(out, baseLines[pos:b.baseStart]...)
			out = append(out, b.repl...)
			pos = b.baseEnd
			j++
			continue
		}

		a := localHunks[i]
		b := remoteHunks[j]

		// Convergent identical edit on the exact same base span.
		if a.baseStart == b.baseStart && a.baseEnd == b.baseEnd && slices.Equal(a.repl, b.repl) {
			out = append(out, baseLines[pos:a.baseStart]...)
			out = append(out, a.repl...)
			pos = a.baseEnd
			i++
			j++
			continue
		}

		// Strictly separated hunks (at least one unchanged base line between them).
		if a.baseEnd < b.baseStart {
			out = append(out, baseLines[pos:a.baseStart]...)
			out = append(out, a.repl...)
			pos = a.baseEnd
			i++
			continue
		}
		if b.baseEnd < a.baseStart {
			out = append(out, baseLines[pos:b.baseStart]...)
			out = append(out, b.repl...)
			pos = b.baseEnd
			j++
			continue
		}

		// Overlapping or adjacent differing hunks: bail out cleanly.
		return nil, false
	}

	out = append(out, baseLines[pos:]...)

	totalBytes := 0
	for _, line := range out {
		totalBytes += len(line)
	}
	merged := make([]byte, 0, totalBytes)
	for _, line := range out {
		merged = append(merged, line...)
	}
	return merged, true
}

// diffLines computes minimal edit hunks transforming a into b using Myers O(ND) diff.
// Returns (nil, false) if the edit distance exceeds maxD.
func diffLines(a, b []string, maxD int) ([]diffHunk, bool) {
	// Trim common prefix and suffix to keep Myers search small.
	prefix := 0
	minLen := min(len(a), len(b))
	for prefix < minLen && a[prefix] == b[prefix] {
		prefix++
	}
	aEnd, bEnd := len(a), len(b)
	for aEnd > prefix && bEnd > prefix && a[aEnd-1] == b[bEnd-1] {
		aEnd--
		bEnd--
	}

	subA := a[prefix:aEnd]
	subB := b[prefix:bEnd]
	n, m := len(subA), len(subB)
	if n == 0 && m == 0 {
		return nil, true
	}
	if n == 0 || m == 0 {
		if n+m > maxD {
			return nil, false
		}
		return []diffHunk{{
			baseStart: prefix,
			baseEnd:   prefix + n,
			repl:      subB,
		}}, true
	}

	limit := min(n+m, maxD)
	offset := limit
	v := make([]int32, 2*limit+1)
	trace := make([][]int32, 0, min(limit+1, 64))

	foundD := -1
	for d := 0; d <= limit; d++ {
		for k := -d; k <= d; k += 2 {
			var x int32
			if k == -d || (k != d && v[offset+k-1] < v[offset+k+1]) {
				x = v[offset+k+1]
			} else {
				x = v[offset+k-1] + 1
			}
			y := x - int32(k)
			for int(x) < n && int(y) < m && subA[x] == subB[y] {
				x++
				y++
			}
			v[offset+k] = x
			if int(x) >= n && int(y) >= m {
				foundD = d
				break
			}
		}
		if foundD >= 0 {
			break
		}
		snap := make([]int32, 2*d+1)
		copy(snap, v[offset-d:offset+d+1])
		trace = append(trace, snap)
	}
	if foundD < 0 {
		return nil, false
	}

	// Backtrack to collect matched diagonal runs (snakes) in reverse order.
	type matchRun struct {
		aStart, aEnd int
		bStart, bEnd int
	}
	var runs []matchRun
	x, y := int32(n), int32(m)
	for step := foundD; step > 0; step-- {
		prev := trace[step-1]
		k := int(x - y)
		var prevK int
		if k == -step || (k != step && prev[k-1+(step-1)] < prev[k+1+(step-1)]) {
			prevK = k + 1
		} else {
			prevK = k - 1
		}
		prevX := prev[prevK+(step-1)]
		prevY := prevX - int32(prevK)

		// Diagonal snake starts after the single insert/delete step from (prevX, prevY).
		midX, midY := prevX, prevY
		if prevK == k+1 {
			midY++ // insertion from b
		} else {
			midX++ // deletion from a
		}
		if x > midX {
			runs = append(runs, matchRun{
				aStart: int(midX),
				aEnd:   int(x),
				bStart: int(midY),
				bEnd:   int(y),
			})
		}
		x, y = prevX, prevY
	}
	if x > 0 {
		runs = append(runs, matchRun{aStart: 0, aEnd: int(x), bStart: 0, bEnd: int(y)})
	}

	// Reverse runs into forward order and convert gaps between runs into hunks.
	slices.Reverse(runs)
	var hunks []diffHunk
	curA, curB := 0, 0
	for _, r := range runs {
		if r.aStart > curA || r.bStart > curB {
			hunks = append(hunks, diffHunk{
				baseStart: prefix + curA,
				baseEnd:   prefix + r.aStart,
				repl:      subB[curB:r.bStart],
			})
		}
		curA, curB = r.aEnd, r.bEnd
	}
	if curA < n || curB < m {
		hunks = append(hunks, diffHunk{
			baseStart: prefix + curA,
			baseEnd:   prefix + n,
			repl:      subB[curB:m],
		})
	}
	return hunks, true
}
