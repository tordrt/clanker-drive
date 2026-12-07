package sync

import (
	"fmt"
	"strings"
)

const (
	// MaxDiffBytes caps in-memory text diffing so large files never blow up RAM.
	MaxDiffBytes = 2 * 1024 * 1024
	// maxMyersD caps edit distance in Myers diff before falling back to a single-hunk diff.
	maxMyersD = 2000
)

// IsLikelyTextContentType reports whether a MIME type represents human-readable text.
func IsLikelyTextContentType(ct string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	if base == "" || strings.HasPrefix(base, "text/") {
		return true
	}
	return base == "application/json" ||
		base == "application/xml" ||
		base == "application/javascript" ||
		strings.HasSuffix(base, "+json") ||
		strings.HasSuffix(base, "+xml")
}

type diffOpKind int

const (
	diffEqual diffOpKind = iota
	diffDelete
	diffInsert
)

type diffOp struct {
	kind diffOpKind
	line string
}

func splitDiffLines(s string) ([]string, bool) {
	if s == "" {
		return nil, true
	}
	hasTrailingNL := strings.HasSuffix(s, "\n")
	trimmed := strings.TrimSuffix(s, "\n")
	return strings.Split(trimmed, "\n"), hasTrailingNL
}

// myersDiff computes a shortest edit script between a and b using Myers' O((N+M)D) algorithm.
// If edit distance exceeds maxMyersD, it falls back to a simple delete-all / insert-all script.
func myersDiff(a, b []string) []diffOp {
	n := len(a)
	m := len(b)
	if n == 0 && m == 0 {
		return nil
	}
	if n == 0 {
		ops := make([]diffOp, 0, m)
		for _, line := range b {
			ops = append(ops, diffOp{kind: diffInsert, line: line})
		}
		return ops
	}
	if m == 0 {
		ops := make([]diffOp, 0, n)
		for _, line := range a {
			ops = append(ops, diffOp{kind: diffDelete, line: line})
		}
		return ops
	}

	maxD := n + m
	if maxD > maxMyersD {
		maxD = maxMyersD
	}
	offset := maxD
	v := make([]int, 2*maxD+1)
	trace := make([][]int, 0, maxD+1)

	found := false
	for d := 0; d <= maxD; d++ {
		snap := make([]int, len(v))
		copy(snap, v)
		trace = append(trace, snap)
		for k := -d; k <= d; k += 2 {
			var x int
			if k == -d || (k != d && v[k-1+offset] < v[k+1+offset]) {
				x = v[k+1+offset]
			} else {
				x = v[k-1+offset] + 1
			}
			y := x - k
			for x < n && y < m && a[x] == b[y] {
				x++
				y++
			}
			v[k+offset] = x
			if x >= n && y >= m {
				found = true
				break
			}
		}
		if found {
			break
		}
	}

	if !found {
		ops := make([]diffOp, 0, n+m)
		for _, line := range a {
			ops = append(ops, diffOp{kind: diffDelete, line: line})
		}
		for _, line := range b {
			ops = append(ops, diffOp{kind: diffInsert, line: line})
		}
		return ops
	}

	// Backtrack from (n, m) through trace.
	rev := make([]diffOp, 0, n+m)
	x, y := n, m
	for d := len(trace) - 1; d > 0; d-- {
		prevV := trace[d]
		k := x - y
		var prevK int
		if k == -d || (k != d && prevV[k-1+offset] < prevV[k+1+offset]) {
			prevK = k + 1
		} else {
			prevK = k - 1
		}
		prevX := prevV[prevK+offset]
		prevY := prevX - prevK

		for x > prevX && y > prevY {
			x--
			y--
			rev = append(rev, diffOp{kind: diffEqual, line: a[x]})
		}
		if x == prevX {
			y--
			rev = append(rev, diffOp{kind: diffInsert, line: b[y]})
		} else {
			x--
			rev = append(rev, diffOp{kind: diffDelete, line: a[x]})
		}
	}
	for x > 0 && y > 0 {
		x--
		y--
		rev = append(rev, diffOp{kind: diffEqual, line: a[x]})
	}

	// Reverse in place.
	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	return rev
}

// UnifiedDiff formats a standard unified diff between aText and bText.
// Returns "" when aText and bText are identical.
func UnifiedDiff(aLabel, bLabel, aText, bText string, contextLines int) string {
	if aText == bText {
		return ""
	}
	if contextLines < 0 {
		contextLines = 3
	}

	aLines, aNL := splitDiffLines(aText)
	bLines, bNL := splitDiffLines(bText)
	ops := myersDiff(aLines, bLines)

	// If either side lacks a trailing newline on its last line and that line matched as
	// diffEqual while the other side has a newline or additional lines, split it into
	// diffDelete + diffInsert so unified diff emits "\ No newline at end of file".
	if !aNL || !bNL {
		expanded := make([]diffOp, 0, len(ops)+1)
		ai, bi := 0, 0
		for _, op := range ops {
			switch op.kind {
			case diffEqual:
				ai++
				bi++
				aEndNoNL := !aNL && ai == len(aLines) && (bi < len(bLines) || bNL)
				bEndNoNL := !bNL && bi == len(bLines) && (ai < len(aLines) || aNL)
				if aEndNoNL || bEndNoNL {
					expanded = append(expanded,
						diffOp{kind: diffDelete, line: op.line},
						diffOp{kind: diffInsert, line: op.line},
					)
				} else {
					expanded = append(expanded, op)
				}
			case diffDelete:
				ai++
				expanded = append(expanded, op)
			case diffInsert:
				bi++
				expanded = append(expanded, op)
			}
		}
		ops = expanded
	}

	// Record 1-based line positions for each op.
	type posOp struct {
		op    diffOp
		aLine int
		bLine int
	}
	positioned := make([]posOp, len(ops))
	aIdx, bIdx := 1, 1
	for i, op := range ops {
		positioned[i] = posOp{op: op, aLine: aIdx, bLine: bIdx}
		switch op.kind {
		case diffEqual:
			aIdx++
			bIdx++
		case diffDelete:
			aIdx++
		case diffInsert:
			bIdx++
		}
	}

	// Identify changed op indices; if only trailing newline differs, include last op.
	var changed []int
	for i, p := range positioned {
		if p.op.kind != diffEqual {
			changed = append(changed, i)
		}
	}
	if len(changed) == 0 && len(positioned) > 0 {
		changed = append(changed, len(positioned)-1)
	}
	if len(changed) == 0 {
		return ""
	}

	type hunkRange struct {
		start int
		end   int // exclusive
	}
	var hunks []hunkRange
	for _, idx := range changed {
		s := idx - contextLines
		if s < 0 {
			s = 0
		}
		e := idx + contextLines + 1
		if e > len(positioned) {
			e = len(positioned)
		}
		if len(hunks) > 0 && s <= hunks[len(hunks)-1].end {
			if e > hunks[len(hunks)-1].end {
				hunks[len(hunks)-1].end = e
			}
		} else {
			hunks = append(hunks, hunkRange{start: s, end: e})
		}
	}

	var out strings.Builder
	fmt.Fprintf(&out, "--- %s\n+++ %s\n", aLabel, bLabel)

	for _, h := range hunks {
		slice := positioned[h.start:h.end]
		aStart := slice[0].aLine
		bStart := slice[0].bLine
		aCount, bCount := 0, 0
		for _, p := range slice {
			switch p.op.kind {
			case diffEqual:
				aCount++
				bCount++
			case diffDelete:
				aCount++
			case diffInsert:
				bCount++
			}
		}
		if aCount == 0 && aStart > 0 {
			aStart--
		}
		if bCount == 0 && bStart > 0 {
			bStart--
		}
		fmt.Fprintf(&out, "@@ -%d,%d +%d,%d @@\n", aStart, aCount, bStart, bCount)

		for _, p := range slice {
			switch p.op.kind {
			case diffEqual:
				out.WriteByte(' ')
				out.WriteString(p.op.line)
				out.WriteByte('\n')
				if p.aLine == len(aLines) && !aNL && p.bLine == len(bLines) && !bNL {
					out.WriteString("\\ No newline at end of file\n")
				}
			case diffDelete:
				out.WriteByte('-')
				out.WriteString(p.op.line)
				out.WriteByte('\n')
				if p.aLine == len(aLines) && !aNL {
					out.WriteString("\\ No newline at end of file\n")
				}
			case diffInsert:
				out.WriteByte('+')
				out.WriteString(p.op.line)
				out.WriteByte('\n')
				if p.bLine == len(bLines) && !bNL {
					out.WriteString("\\ No newline at end of file\n")
				}
			}
		}
	}

	return out.String()
}
