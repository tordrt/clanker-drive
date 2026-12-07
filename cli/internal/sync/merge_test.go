package sync

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestMerge3NonOverlapping(t *testing.T) {
	cases := []struct {
		name   string
		base   string
		local  string
		remote string
		want   string
	}{
		{
			name:   "top and bottom edits",
			base:   "line1\nline2\nline3\nline4\nline5\n",
			local:  "LINE1\nline2\nline3\nline4\nline5\n",
			remote: "line1\nline2\nline3\nline4\nLINE5\n",
			want:   "LINE1\nline2\nline3\nline4\nLINE5\n",
		},
		{
			name:   "separated by single unchanged line",
			base:   "a\nb\nc\n",
			local:  "A\nb\nc\n",
			remote: "a\nb\nC\n",
			want:   "A\nb\nC\n",
		},
		{
			name:   "insertions at different locations",
			base:   "sec1\nmid\nsec2\n",
			local:  "header\nsec1\nmid\nsec2\n",
			remote: "sec1\nmid\nsec2\nfooter\n",
			want:   "header\nsec1\nmid\nsec2\nfooter\n",
		},
		{
			name:   "deletions at different locations",
			base:   "a\nb\nc\nd\ne\n",
			local:  "b\nc\nd\ne\n",
			remote: "a\nb\nc\nd\n",
			want:   "b\nc\nd\n",
		},
		{
			name:   "multiple disjoint hunks interleaved",
			base:   "1\n2\n3\n4\n5\n6\n7\n8\n9\n",
			local:  "1L\n2\n3\n4\n5L\n6\n7\n8\n9\n",
			remote: "1\n2\n3R\n4\n5\n6\n7R\n8\n9R\n",
			want:   "1L\n2\n3R\n4\n5L\n6\n7R\n8\n9R\n",
		},
		{
			name:   "convergent identical edit",
			base:   "a\nb\nc\n",
			local:  "a\nB\nc\n",
			remote: "a\nB\nc\n",
			want:   "a\nB\nc\n",
		},
		{
			name:   "convergent hunk plus disjoint hunk",
			base:   "1\n2\n3\n4\n5\n",
			local:  "1X\n2\n3L\n4\n5\n",
			remote: "1X\n2\n3\n4\n5R\n",
			want:   "1X\n2\n3L\n4\n5R\n",
		},
		{
			name:   "only local changed",
			base:   "hello\n",
			local:  "hello world\n",
			remote: "hello\n",
			want:   "hello world\n",
		},
		{
			name:   "only remote changed",
			base:   "hello\n",
			local:  "hello\n",
			remote: "hello remote\n",
			want:   "hello remote\n",
		},
		{
			name:   "preserves CRLF line endings",
			base:   "a\r\nb\r\nc\r\n",
			local:  "A\r\nb\r\nc\r\n",
			remote: "a\r\nb\r\nC\r\n",
			want:   "A\r\nb\r\nC\r\n",
		},
		{
			name:   "no trailing newline on last line with disjoint edit",
			base:   "a\nb\nc",
			local:  "A\nb\nc",
			remote: "a\nb\nC",
			want:   "A\nb\nC",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := Merge3([]byte(tc.base), []byte(tc.local), []byte(tc.remote))
			if !ok {
				t.Fatalf("expected clean merge, got conflict")
			}
			if string(got) != tc.want {
				t.Fatalf("merged mismatch:\ngot:  %q\nwant: %q", string(got), tc.want)
			}
			if bytes.Contains(got, []byte("<<<<<<<")) {
				t.Fatalf("merge output must never contain conflict markers")
			}
		})
	}
}

func TestMerge3ConflictsAndSafetyFallbacks(t *testing.T) {
	cases := []struct {
		name   string
		base   []byte
		local  []byte
		remote []byte
	}{
		{
			name:   "same line modified differently",
			base:   []byte("a\nb\nc\n"),
			local:  []byte("a\nB-local\nc\n"),
			remote: []byte("a\nB-remote\nc\n"),
		},
		{
			name:   "modify vs delete on same line",
			base:   []byte("a\nb\nc\n"),
			local:  []byte("a\nB-local\nc\n"),
			remote: []byte("a\nc\n"),
		},
		{
			name:   "different insertions at same point",
			base:   []byte("a\nc\n"),
			local:  []byte("a\nlocal-ins\nc\n"),
			remote: []byte("a\nremote-ins\nc\n"),
		},
		{
			name:   "adjacent lines modified (strict gap >= 1)",
			base:   []byte("a\nb\nc\nd\n"),
			local:  []byte("a\nB\nc\nd\n"),
			remote: []byte("a\nb\nC\nd\n"),
		},
		{
			name:   "insertion touching modification",
			base:   []byte("a\nb\nc\n"),
			local:  []byte("ins\na\nb\nc\n"),
			remote: []byte("A\nb\nc\n"),
		},
		{
			name:   "empty base with two different creations",
			base:   []byte(""),
			local:  []byte("local\n"),
			remote: []byte("remote\n"),
		},
		{
			name:   "line ending reformat LF vs CRLF",
			base:   []byte("a\nb\nc\n"),
			local:  []byte("a\r\nb\r\nc\r\n"),
			remote: []byte("a\nb\nC\n"),
		},
		{
			name:   "EOF newline conflict on single line",
			base:   []byte("foo"),
			local:  []byte("foo\nbar\n"),
			remote: []byte("baz"),
		},
		{
			name:   "NUL byte in local",
			base:   []byte("a\nb\nc\n"),
			local:  []byte("A\x00\nb\nc\n"),
			remote: []byte("a\nb\nC\n"),
		},
		{
			name:   "invalid UTF-8 in remote",
			base:   []byte("a\nb\nc\n"),
			local:  []byte("A\nb\nc\n"),
			remote: []byte{'a', '\n', 'b', '\n', 0xff, 0xfe, '\n'},
		},
		{
			name:   "exceeds MaxMergeBytes",
			base:   bytes.Repeat([]byte("x\n"), MaxMergeBytes/2+10),
			local:  bytes.Repeat([]byte("x\n"), MaxMergeBytes/2+10),
			remote: bytes.Repeat([]byte("y\n"), MaxMergeBytes/2+10),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := Merge3(tc.base, tc.local, tc.remote)
			if ok {
				t.Fatalf("expected fallback (ok=false), got merged=%q", string(got))
			}
			if got != nil {
				t.Fatalf("expected nil merged slice on fallback, got %q", string(got))
			}
		})
	}
}

func TestMerge3MaxLinesAndEditDistBounds(t *testing.T) {
	// Exceeding MaxMergeLines must safely return (nil, false).
	var sb strings.Builder
	for i := 0; i <= MaxMergeLines; i++ {
		fmt.Fprintf(&sb, "line-%d\n", i)
	}
	big := sb.String()
	local := "TOP\n" + big[len("line-0\n"):]
	remote := big[:len(big)-len("line-10000\n")] + "BOTTOM\n"
	if _, ok := Merge3([]byte(big), []byte(local), []byte(remote)); ok {
		t.Fatalf("expected fallback when line count exceeds MaxMergeLines")
	}

	// Exceeding MaxMergeEditDist must safely return (nil, false).
	var b1, b2, b3 strings.Builder
	for i := 0; i < MaxMergeEditDist+50; i++ {
		fmt.Fprintf(&b1, "orig-%d\n", i)
		fmt.Fprintf(&b2, "loc-%d\n", i)
		fmt.Fprintf(&b3, "orig-%d\n", i)
	}
	b3.WriteString("tail\n")
	if _, ok := Merge3([]byte(b1.String()), []byte(b2.String()), []byte(b3.String())); ok {
		t.Fatalf("expected fallback when edit distance exceeds MaxMergeEditDist")
	}
}

func FuzzMerge3(f *testing.F) {
	f.Add([]byte("a\nb\nc\n"), []byte("A\nb\nc\n"), []byte("a\nb\nC\n"))
	f.Add([]byte("1\n2\n3\n4\n"), []byte("1\nX\n3\n4\n"), []byte("1\n2\nY\n4\n"))
	f.Add([]byte(""), []byte("x"), []byte("y"))

	f.Fuzz(func(t *testing.T, base, local, remote []byte) {
		merged, ok := Merge3(base, local, remote)
		mergedRev, okRev := Merge3(base, remote, local)
		if ok != okRev || (ok && !bytes.Equal(merged, mergedRev)) {
			t.Fatalf("Merge3 violated commutativity: ok=%v okRev=%v", ok, okRev)
		}
		if ok {
			if !utf8.Valid(merged) {
				t.Fatalf("merged output is not valid UTF-8")
			}
			if bytes.IndexByte(merged, 0) >= 0 {
				t.Fatalf("merged output contains NUL byte")
			}
		}

		// Identity laws for valid mergeable text.
		if isMergeableText(base) && isMergeableText(local) {
			if m, ok2 := Merge3(base, local, base); !ok2 || !bytes.Equal(m, local) {
				t.Fatalf("Merge3(base, local, base) failed identity law")
			}
			if m, ok2 := Merge3(base, base, local); !ok2 || !bytes.Equal(m, local) {
				t.Fatalf("Merge3(base, base, local) failed identity law")
			}
			if m, ok2 := Merge3(base, local, local); !ok2 || !bytes.Equal(m, local) {
				t.Fatalf("Merge3(base, local, local) failed idempotence law")
			}
		}
	})
}
