package main

import "testing"

func TestValidateVerifyURLAndControlChars(t *testing.T) {
	if err := validateVerifyURL("https://app.clankerdrive.com/device?user_code=ABCD-EFGH"); err != nil {
		t.Fatalf("expected valid https verifyURL, got: %v", err)
	}
	badURLs := []string{
		"",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"ms-msdt:/id",
		"-aCalculator",
		"https://app.clankerdrive.com/device\x1b[31m",
		"http://example.com/device",
	}
	for _, u := range badURLs {
		if err := validateVerifyURL(u); err == nil {
			t.Errorf("expected validateVerifyURL(%q) to fail", u)
		}
	}

	if got := stripControlChars("hello\x1b[31m\nworld\x00!"); got != "hello[31mworld!" {
		t.Fatalf("unexpected stripControlChars output: %q", got)
	}
}
