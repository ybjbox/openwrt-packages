package ui

import (
	"os"
	"path/filepath"
	"testing"
)

func TestFileExistsHandlesFilesDirsAndQuotesSafely(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "id'ed25519")
	if err := os.WriteFile(f, []byte("k"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !fileExists(f) {
		t.Fatalf("expected existing file with quote in path to return true")
	}
	if fileExists(dir) {
		t.Fatalf("expected directory to return false")
	}
	if fileExists(filepath.Join(dir, "missing'; touch pwn; '")) {
		t.Fatalf("expected missing path with shell metacharacters to return false")
	}
	if fileExists("") {
		t.Fatalf("expected empty path to return false")
	}
}
