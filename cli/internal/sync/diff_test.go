package sync

import (
	"strings"
	"testing"
)

func TestUnifiedDiffBasic(t *testing.T) {
	a := "line1\nline2\nline3\nline4\n"
	b := "line1\nline2-edited\nline3\nline4\nline5\n"

	diff := UnifiedDiff("doc.md", "doc.conflict-dev-20261206-173000-abcdef.md", a, b, 2)
	if !strings.Contains(diff, "--- doc.md\n+++ doc.conflict-dev-20261206-173000-abcdef.md\n") {
		t.Fatalf("missing unified diff header:\n%s", diff)
	}
	if !strings.Contains(diff, "-line2\n+line2-edited\n") {
		t.Fatalf("missing modified line in diff:\n%s", diff)
	}
	if !strings.Contains(diff, "+line5\n") {
		t.Fatalf("missing added line in diff:\n%s", diff)
	}
}

func TestUnifiedDiffIdentical(t *testing.T) {
	if got := UnifiedDiff("a", "b", "same\n", "same\n", 3); got != "" {
		t.Fatalf("expected empty diff for identical content, got:\n%s", got)
	}
}

func TestUnifiedDiffNoTrailingNewline(t *testing.T) {
	diff := UnifiedDiff("a.txt", "b.txt", "hello", "hello\n", 3)
	if diff == "" {
		t.Fatal("expected non-empty diff when trailing newline differs")
	}
	if !strings.Contains(diff, "No newline at end of file") {
		t.Fatalf("expected no-newline marker, got:\n%s", diff)
	}

	// Trailing newline added + extra line appended should also mark the old last line.
	diffAppended := UnifiedDiff("a.txt", "b.txt", "a\nb", "a\nb\nc\n", 3)
	if !strings.Contains(diffAppended, "-b\n\\ No newline at end of file\n+b\n+c\n") {
		t.Fatalf("expected no-newline marker before appended line, got:\n%s", diffAppended)
	}
}

func TestUnifiedDiffMultipleHunks(t *testing.T) {
	var aLines, bLines []string
	for i := 0; i < 20; i++ {
		line := "same"
		aLines = append(aLines, line)
		bLines = append(bLines, line)
	}
	bLines[0] = "changed-top"
	bLines[19] = "changed-bottom"

	diff := UnifiedDiff("a", "b", strings.Join(aLines, "\n")+"\n", strings.Join(bLines, "\n")+"\n", 1)
	if strings.Count(diff, "@@ ") != 2 {
		t.Fatalf("expected 2 separate hunks, got:\n%s", diff)
	}
}
