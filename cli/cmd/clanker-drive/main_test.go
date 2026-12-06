package main

import (
	"reflect"
	"testing"
)

func TestSplitArgsEdgeCases(t *testing.T) {
	// Hyphen-prefixed search query (e.g. Markdown checkbox) must not break flag parsing.
	flags, pos, jsonOut := splitArgs(
		[]string{"- [ ]", "--prefix", "tasks/", "--json"},
		map[string]bool{"prefix": true, "limit": true},
		nil,
		true,
	)
	if !jsonOut {
		t.Fatal("expected jsonOut=true")
	}
	if !reflect.DeepEqual(flags, []string{"--prefix", "tasks/"}) {
		t.Fatalf("unexpected flags: %v", flags)
	}
	if !reflect.DeepEqual(pos, []string{"- [ ]"}) {
		t.Fatalf("unexpected pos: %v", pos)
	}

	// --json passed as a value to --old must NOT be stripped as a global flag.
	flags, pos, jsonOut = splitArgs(
		[]string{"doc.md", "--old", "--json", "-new", "json"},
		map[string]bool{"old": true, "new": true, "base-seq": true},
		nil,
		false,
	)
	if jsonOut {
		t.Fatal("expected jsonOut=false when --json is value of --old")
	}
	if !reflect.DeepEqual(flags, []string{"--old", "--json", "-new", "json"}) {
		t.Fatalf("unexpected flags: %v", flags)
	}
	if !reflect.DeepEqual(pos, []string{"doc.md"}) {
		t.Fatalf("unexpected pos: %v", pos)
	}

	// End-of-flags `--` preserves subsequent flag-like tokens verbatim.
	flags, pos, jsonOut = splitArgs(
		[]string{"--limit", "5", "--", "--prefix", "--json"},
		map[string]bool{"prefix": true, "limit": true},
		nil,
		true,
	)
	if jsonOut {
		t.Fatal("expected jsonOut=false after --")
	}
	if !reflect.DeepEqual(flags, []string{"--limit", "5"}) {
		t.Fatalf("unexpected flags: %v", flags)
	}
	if !reflect.DeepEqual(pos, []string{"--prefix", "--json"}) {
		t.Fatalf("unexpected pos: %v", pos)
	}

	// New read/ls/write flags (-o, --out, -l, --long, --content-type) are parsed as flags.
	flags, pos, _ = splitArgs(
		[]string{"photos/cat.png", "-o", "/tmp/cat.png"},
		map[string]bool{"o": true, "out": true},
		nil,
		false,
	)
	if !reflect.DeepEqual(flags, []string{"-o", "/tmp/cat.png"}) || !reflect.DeepEqual(pos, []string{"photos/cat.png"}) {
		t.Fatalf("unexpected read splitArgs: flags=%v pos=%v", flags, pos)
	}

	flags, pos, _ = splitArgs(
		[]string{"-l", "photos/"},
		nil,
		map[string]bool{"l": true, "long": true},
		false,
	)
	if !reflect.DeepEqual(flags, []string{"-l"}) || !reflect.DeepEqual(pos, []string{"photos/"}) {
		t.Fatalf("unexpected ls splitArgs: flags=%v pos=%v", flags, pos)
	}
}
