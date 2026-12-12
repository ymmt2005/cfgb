package hatena

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func readJSON(t *testing.T, name string, value any) {
	t.Helper()
	raw, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, value); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// TestHatenaCorpusInventory replays the synthetic corpus pages through a fake
// transport and checks what the inventory records for each source entry.
// Planning decisions such as draft exclusion belong to later stages.
func TestHatenaCorpusInventory(t *testing.T) {
	_, dir, pages := corpusSnapshot(t)
	out := filepath.Join(dir, "snapshot")
	snapshot := readSnapshot(t, out)
	// The entries, draft values and content types in the corpus pages.
	type recorded struct{ locale, id, draft, contentType string }
	want := []recorded{
		{"ja", "synthetic-ja-001", "no", "text/x-markdown"},
		{"ja", "synthetic-ja-002", "no", "text/x-markdown"},
		{"ja", "synthetic-ja-html", "no", "text/html"},
		{"ja", "synthetic-ja-hatena", "no", "text/x-hatena-syntax"},
		{"ja", "synthetic-ja-draft", "yes", "text/x-markdown"},
		{"en", "synthetic-en-001", "no", "text/x-markdown"},
	}
	var got []recorded
	var fetched []string
	for _, blog := range snapshot.Blogs {
		for _, page := range blog.Pages {
			fetched = append(fetched, page.URL)
			if readOutput(t, out, page.File) != pages[page.URL] {
				t.Errorf("page %s was not stored verbatim", page.URL)
			}
		}
		for _, entry := range blog.Entries {
			if entry.Content == nil || entry.FormattedContent == nil || entry.AlternateURL == "" || entry.Published == nil {
				t.Errorf("incomplete entry %+v", entry)
				continue
			}
			if got := readOutput(t, out, entry.Content.File); sha(got) != entry.Content.SHA256 {
				t.Errorf("%s content hash mismatch", entry.ID)
			}
			got = append(got, recorded{blog.Locale, entry.ID, entry.Draft, entry.Content.Type})
		}
	}
	slices.Sort(fetched)
	wantFetched := make([]string, 0, len(pages))
	for rawURL := range pages {
		wantFetched = append(wantFetched, rawURL)
	}
	slices.Sort(wantFetched)
	if !slices.Equal(fetched, wantFetched) {
		t.Errorf("pages = %q, want %q", fetched, wantFetched)
	}
	if !slices.Equal(got, want) {
		t.Errorf("entries = %+v\nwant %+v", got, want)
	}
	// The forward link in the first Japanese entry survives byte-for-byte.
	first := snapshot.Blogs[0].Entries[0]
	if body := readOutput(t, out, first.Content.File); !strings.Contains(body, "[次の記事](/entry/2020/02/03/040506#old-section)") {
		t.Errorf("first entry body = %q", body)
	}
}

// corpusSnapshot captures the corpus pages into dir/snapshot through a fake
// transport and returns the fixture directory, dir and the served pages.
func corpusSnapshot(t *testing.T) (fixtures, dir string, pages map[string]string) {
	t.Helper()
	// Absolute, because plan resolves its paths against the repository.
	fixtures, err := filepath.Abs(filepath.Join("testdata", "corpus"))
	if err != nil {
		t.Fatal(err)
	}
	var responses map[string]string
	readJSON(t, filepath.Join(fixtures, "input", "responses.json"), &responses)
	run := newTestRun()
	pages = map[string]string{}
	for rawURL, name := range responses {
		raw, err := os.ReadFile(filepath.Join(fixtures, "input", name))
		if err != nil {
			t.Fatal(err)
		}
		pages[rawURL] = string(raw)
		run.server.ok(rawURL, string(raw))
	}
	// The corpus records collection pages only; supply its service documents.
	run.server.ok(serviceFor("ja-blog.example.invalid"), serviceDoc("https://api.example.invalid/ja"))
	run.server.ok(serviceFor("en-blog.example.invalid"), serviceDoc("https://api.example.invalid/en"))
	dir = t.TempDir()
	if err := run.inventory(dir, "snapshot", "ja=ja-blog.example.invalid", "en=en-blog.example.invalid"); err != nil {
		t.Fatalf("inventory: %v", err)
	}
	for _, r := range run.server.requests {
		if r.method != http.MethodGet || !strings.HasPrefix(r.url, "https://api.example.invalid/") {
			t.Errorf("unexpected request %s %s", r.method, r.url)
		}
	}
	return fixtures, dir, pages
}
