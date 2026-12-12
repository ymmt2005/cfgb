package hatena

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/ymmt2005/cfgb/internal/build"
)

const (
	testUser = "synthetic-user"
	testKey  = "synthetic-key"
)

// fakeServer serves queued responses for exact URLs without network access.
// The last queued response for a URL repeats; unknown URLs get 404.
type fakeServer struct {
	responses map[string][]fakeResponse
	requests  []fakeRequest
}

type fakeResponse struct {
	status int
	header http.Header
	body   string
	// reader replaces body when set; err fails the round trip itself.
	reader io.ReadCloser
	err    error
}

type fakeRequest struct {
	method, url, authorization string
}

func newFakeServer() *fakeServer {
	return &fakeServer{responses: map[string][]fakeResponse{}}
}

func (s *fakeServer) ok(rawURL, body string) {
	s.add(rawURL, fakeResponse{status: http.StatusOK, body: body})
}

func (s *fakeServer) add(rawURL string, responses ...fakeResponse) {
	s.responses[rawURL] = append(s.responses[rawURL], responses...)
}

func (s *fakeServer) redirect(from string, status int, to string) {
	s.add(from, fakeResponse{status: status, header: http.Header{"Location": {to}}})
}

func (s *fakeServer) RoundTrip(req *http.Request) (*http.Response, error) {
	s.requests = append(s.requests, fakeRequest{req.Method, req.URL.String(), req.Header.Get("Authorization")})
	queue := s.responses[req.URL.String()]
	response := fakeResponse{status: http.StatusNotFound, body: "not found"}
	if len(queue) > 0 {
		response = queue[0]
		if len(queue) > 1 {
			s.responses[req.URL.String()] = queue[1:]
		}
	}
	if response.err != nil {
		return nil, response.err
	}
	header := response.header
	if header == nil {
		header = http.Header{}
	}
	body := response.reader
	if body == nil {
		body = io.NopCloser(strings.NewReader(response.body))
	}
	return &http.Response{
		StatusCode: response.status,
		Status:     fmt.Sprintf("%d %s", response.status, http.StatusText(response.status)),
		Header:     header,
		Body:       body,
		Request:    req,
	}, nil
}

func (s *fakeServer) urls() []string {
	var urls []string
	for _, r := range s.requests {
		urls = append(urls, r.url)
	}
	return urls
}

// serviceFor is the test service document URL of a blog ID.
func serviceFor(blogID string) string {
	return "https://api.example.invalid/service/" + blogID
}

type testRun struct {
	server *fakeServer
	sleeps []time.Duration
	stdout bytes.Buffer
	stderr bytes.Buffer
}

func newTestRun() *testRun {
	return &testRun{server: newFakeServer()}
}

func (r *testRun) env() inventoryEnv {
	return inventoryEnv{
		client: &http.Client{Transport: r.server},
		sleep:  func(d time.Duration) { r.sleeps = append(r.sleeps, d) },
		now:    func() time.Time { return time.Date(2026, 12, 12, 1, 2, 3, 0, time.UTC) },
		serviceURL: func(user, blogID string) *url.URL {
			u, err := url.Parse(serviceFor(blogID))
			if err != nil {
				panic(err)
			}
			return u
		},
	}
}

func (r *testRun) options(dir, out string, blogs ...string) InventoryOptions {
	return InventoryOptions{Dir: dir, Out: out, Blogs: blogs, User: testUser, APIKey: testKey, Stdout: &r.stdout, Stderr: &r.stderr}
}

func (r *testRun) inventory(dir, out string, blogs ...string) error {
	return inventory(r.options(dir, out, blogs...), r.env())
}

func serviceDoc(collections ...string) string {
	doc := `<?xml version="1.0" encoding="utf-8"?>
<service xmlns="http://www.w3.org/2007/app" xmlns:atom="http://www.w3.org/2005/Atom"><workspace><atom:title>Synthetic</atom:title>`
	for _, c := range collections {
		doc += `<collection href="` + c + `"><atom:title>c</atom:title></collection>`
	}
	return doc + "</workspace></service>"
}

func feed(next string, entries ...string) string {
	link := ""
	if next != "" {
		link = fmt.Sprintf(`<link rel="next" href="%s"/>`, next)
	}
	return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:hatena="http://www.hatena.ne.jp/info/xmlns#" xmlns:app="http://www.w3.org/2007/app">` +
		link + strings.Join(entries, "") + "</feed>"
}

func entry(id, contentType, content, draft string) string {
	return fmt.Sprintf(`<entry><id>%[1]s</id><link rel="edit" href="https://api.example.invalid/entry/%[1]s"/><link rel="alternate" type="text/html" href="https://blog.example.invalid/entry/%[1]s"/><title>Title %[1]s</title><updated>2020-01-02T03:04:05+09:00</updated><published>2020-01-02T03:04:05+09:00</published><app:edited>2020-01-03T00:00:00+09:00</app:edited><category term="技術"/><category term="Go"/><content type="%[2]s">%[3]s</content><hatena:formatted-content type="text/html">&lt;p&gt;%[1]s&lt;/p&gt;</hatena:formatted-content><app:control><app:draft>%[4]s</app:draft><app:preview>no</app:preview></app:control></entry>`,
		id, contentType, content, draft)
}

// singlePageBlog serves a blog whose collection has one page.
func singlePageBlog(s *fakeServer, blogID, page string) {
	collection := "https://api.example.invalid/" + blogID + "/entry"
	s.ok(serviceFor(blogID), serviceDoc(collection))
	s.ok(collection, page)
}

func readSnapshot(t *testing.T, out string) Snapshot {
	t.Helper()
	var snapshot Snapshot
	readJSON(t, filepath.Join(out, InventoryFile), &snapshot)
	return snapshot
}

func readOutput(t *testing.T, out, name string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(out, filepath.FromSlash(name)))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func sha(text string) string {
	return digest([]byte(text))
}

// requireExit checks that err is an ExitError with code whose message
// contains want.
func requireExit(t *testing.T, err error, code int, want string) {
	t.Helper()
	var exit *build.ExitError
	if !errors.As(err, &exit) || exit.Code != code || !strings.Contains(err.Error(), want) {
		t.Fatalf("err = %v, want exit %d containing %q", err, code, want)
	}
}

func TestInventoryCapturesPagedEntries(t *testing.T) {
	dir := t.TempDir()
	run := newTestRun()
	jaService := serviceDoc("https://api.example.invalid/ja/entry", "https://api.example.invalid/ja/page")
	// A relative next link resolves against the page that carries it.
	jaPage1 := feed("entry?page=2", entry("ja-1", "text/x-markdown", "## 見出し\r\n\r\n&lt;a href=&quot;/x&quot;&gt;link&lt;/a&gt;\n", "no"))
	jaPage2 := feed("", entry("ja-2", "text/x-hatena-syntax", "* 見出し\n", "no"), entry("ja-draft", "text/x-markdown", "draft\n", "yes"))
	enService := serviceDoc("https://api.example.invalid/en/entry")
	enPage := feed("", entry("en-1", "text/html", "&lt;p&gt;Hello&lt;/p&gt;", "no"))
	responses := []struct{ url, body string }{
		{serviceFor("ja.example.invalid"), jaService},
		{"https://api.example.invalid/ja/entry", jaPage1},
		{"https://api.example.invalid/ja/entry?page=2", jaPage2},
		{serviceFor("en.example.invalid"), enService},
		{"https://api.example.invalid/en/entry", enPage},
	}
	for _, r := range responses {
		run.server.ok(r.url, r.body)
	}
	blogs := []string{"ja=ja.example.invalid", "en=en.example.invalid"}

	if err := run.inventory(dir, ".cfgb-work/hatena/inventory", blogs...); err != nil {
		t.Fatalf("inventory: %v\n%s", err, run.stderr.String())
	}
	out := filepath.Join(dir, ".cfgb-work", "hatena", "inventory")
	var wantURLs []string
	for _, r := range responses {
		wantURLs = append(wantURLs, r.url)
	}
	if got := run.server.urls(); !slices.Equal(got, wantURLs) {
		t.Fatalf("requests = %q, want %q", got, wantURLs)
	}
	for _, r := range run.server.requests {
		if r.method != http.MethodGet {
			t.Errorf("%s used %s", r.url, r.method)
		}
		user, key, ok := (&http.Request{Header: http.Header{"Authorization": {r.authorization}}}).BasicAuth()
		if !ok || user != testUser || key != testKey {
			t.Errorf("%s authorization = %q", r.url, r.authorization)
		}
	}
	// Every request after the first waits for the request interval.
	if want := slices.Repeat([]time.Duration{requestInterval}, len(wantURLs)-1); !slices.Equal(run.sleeps, want) {
		t.Errorf("sleeps = %v, want %v", run.sleeps, want)
	}

	snapshot := readSnapshot(t, out)
	if snapshot.SchemaVersion != 1 || !snapshot.CapturedAt.Equal(time.Date(2026, 12, 12, 1, 2, 3, 0, time.UTC)) || len(snapshot.Blogs) != 2 {
		t.Fatalf("snapshot = %+v", snapshot)
	}
	ja := snapshot.Blogs[0]
	if ja.BlogID != "ja.example.invalid" || ja.Locale != "ja" || ja.ServiceURL != serviceFor("ja.example.invalid") || ja.CollectionURL != "https://api.example.invalid/ja/entry" {
		t.Fatalf("ja blog = %+v", ja)
	}
	if readOutput(t, out, ja.Service.File) != jaService || ja.Service.SHA256 != sha(jaService) {
		t.Error("service document was not stored verbatim")
	}
	if len(ja.Pages) != 2 || readOutput(t, out, ja.Pages[0].File) != jaPage1 || readOutput(t, out, ja.Pages[1].File) != jaPage2 ||
		ja.Pages[1].URL != "https://api.example.invalid/ja/entry?page=2" || ja.Pages[1].SHA256 != sha(jaPage2) || ja.Pages[1].ResponseURL != "" {
		t.Fatalf("pages = %+v", ja.Pages)
	}
	var ids []string
	for _, e := range ja.Entries {
		ids = append(ids, e.ID)
	}
	if !slices.Equal(ids, []string{"ja-1", "ja-2", "ja-draft"}) {
		t.Fatalf("ids = %q", ids)
	}
	first := ja.Entries[0]
	// XML decoding resolves entities and line endings; hashes cover those bytes.
	decoded := "## 見出し\n\n<a href=\"/x\">link</a>\n"
	if first.Content.Type != "text/x-markdown" || first.Content.SHA256 != sha(decoded) || first.Content.Bytes != len(decoded) ||
		readOutput(t, out, first.Content.File) != decoded {
		t.Errorf("content = %+v", first.Content)
	}
	if first.FormattedContent.Type != "text/html" || readOutput(t, out, first.FormattedContent.File) != "<p>ja-1</p>" {
		t.Errorf("formatted content = %+v", first.FormattedContent)
	}
	if first.EditURL != "https://api.example.invalid/entry/ja-1" || first.AlternateURL != "https://blog.example.invalid/entry/ja-1" ||
		!slices.Equal(first.Categories, []string{"技術", "Go"}) || first.Title != "Title ja-1" || !slices.Equal(first.Pages, []int{1}) {
		t.Errorf("entry = %+v", first)
	}
	if _, offset := first.Published.Zone(); offset != 9*60*60 || first.Edited == nil || first.Draft != "no" || first.Preview != "no" {
		t.Errorf("times/control = %v %v %q %q", first.Published, first.Edited, first.Draft, first.Preview)
	}
	if draft := ja.Entries[2]; draft.Draft != "yes" || !slices.Equal(draft.Pages, []int{2}) {
		t.Errorf("draft = %+v", draft)
	}
	if en := snapshot.Blogs[1]; en.BlogID != "en.example.invalid" || len(en.Entries) != 1 || readOutput(t, out, en.Entries[0].Content.File) != "<p>Hello</p>" {
		t.Errorf("en blog = %+v", en)
	}
	for _, want := range []string{
		"inventory ja ja.example.invalid\n",
		"  3 entries in 2 pages; 1 drafts, 0 previews; content types: text/x-hatena-syntax 1, text/x-markdown 2\n",
		"keep it out of Git",
	} {
		if !strings.Contains(run.stdout.String(), want) {
			t.Errorf("stdout lacks %q:\n%s", want, run.stdout.String())
		}
	}

	// The same responses produce the same snapshot after confirmed replacement.
	before := readOutput(t, out, InventoryFile)
	rerun := newTestRun()
	for _, r := range responses {
		rerun.server.ok(r.url, r.body)
	}
	opts := rerun.options(dir, ".cfgb-work/hatena/inventory", blogs...)
	opts.Stdin = strings.NewReader("yes\n")
	if err := inventory(opts, rerun.env()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(rerun.stderr.String(), "will be removed") {
		t.Errorf("replacement was not confirmed: %q", rerun.stderr.String())
	}
	if after := readOutput(t, out, InventoryFile); after != before {
		t.Errorf("rerun changed inventory.json:\n%s\n---\n%s", before, after)
	}
}

func TestInventoryDuplicateEntries(t *testing.T) {
	same := entry("dup", "text/x-markdown", "body\n", "no")
	for _, tc := range []struct {
		name   string
		second string
		ok     bool
	}{
		{"identical repeat is merged", same, true},
		{"different body fails", entry("dup", "text/x-markdown", "edited\n", "no"), false},
		{"different metadata fails", entry("dup", "text/x-markdown", "body\n", "yes"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			run := newTestRun()
			run.server.ok(serviceFor("b"), serviceDoc("https://api.example.invalid/ja"))
			run.server.ok("https://api.example.invalid/ja", feed("https://api.example.invalid/ja?page=2", same))
			run.server.ok("https://api.example.invalid/ja?page=2", feed("", tc.second))
			out := filepath.Join(dir, "snapshot")
			err := run.inventory(dir, out, "ja=b")
			if tc.ok {
				if err != nil {
					t.Fatal(err)
				}
				entries := readSnapshot(t, out).Blogs[0].Entries
				if len(entries) != 1 || !slices.Equal(entries[0].Pages, []int{1, 2}) {
					t.Fatalf("entries = %+v", entries)
				}
				return
			}
			requireExit(t, err, 1, `E_HATENA_DUPLICATE_ID: entry "dup" differs between pages [1] and 2`)
			if !strings.Contains(err.Error(), "inventory incomplete") {
				t.Errorf("partial snapshot was not reported: %v", err)
			}
			if _, statErr := os.Lstat(filepath.Join(out, InventoryFile)); !os.IsNotExist(statErr) {
				t.Errorf("inventory.json after failure: %v", statErr)
			}
			// Pages fetched before the failure remain as checkpoints.
			if _, statErr := os.Stat(filepath.Join(out, "blogs", "1", "pages", "0002.xml")); statErr != nil {
				t.Error(statErr)
			}
		})
	}
}

func TestInventoryRejectsPaginationLoop(t *testing.T) {
	run := newTestRun()
	run.server.ok(serviceFor("b"), serviceDoc("https://api.example.invalid/ja"))
	run.server.ok("https://api.example.invalid/ja", feed("https://api.example.invalid/ja?page=2", entry("a", "text/x-markdown", "a", "no")))
	run.server.ok("https://api.example.invalid/ja?page=2", feed("/ja", entry("b", "text/x-markdown", "b", "no")))
	err := run.inventory(t.TempDir(), "snapshot", "ja=b")
	requireExit(t, err, 1, "E_HATENA_FEED: pagination loop: https://api.example.invalid/ja was already fetched")
	if len(run.server.requests) != 3 {
		t.Errorf("requests = %q", run.server.urls())
	}
}

func TestInventoryRejectsUnusableServiceDocumentAndLinks(t *testing.T) {
	for _, tc := range []struct {
		name, service, page, want string
	}{
		{"no collection", serviceDoc(), "", "E_HATENA_FEED: service document " + serviceFor("b") + " lists no collection"},
		{"invalid collection URL", serviceDoc("http://[::1"), "", `collection "http://[::1"`},
		{"invalid next link", serviceDoc("https://api.example.invalid/ja"), feed("http://[::1"), `next link "http://[::1"`},
		{"not a feed", serviceDoc("https://api.example.invalid/ja"), "<html><body>maintenance</body></html>", "E_HATENA_FEED: page https://api.example.invalid/ja"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := newTestRun()
			run.server.ok(serviceFor("b"), tc.service)
			if tc.page != "" {
				run.server.ok("https://api.example.invalid/ja", tc.page)
			}
			requireExit(t, run.inventory(t.TempDir(), "snapshot", "ja=b"), 1, tc.want)
		})
	}
}

func TestInventoryRetriesTransientFailures(t *testing.T) {
	collection := "https://api.example.invalid/ja"
	for _, tc := range []struct {
		name      string
		responses []fakeResponse
		sleeps    []time.Duration
	}{
		{"statuses and Retry-After", []fakeResponse{
			{status: http.StatusServiceUnavailable, header: http.Header{"Retry-After": {"7"}}},
			{status: http.StatusInternalServerError},
			{status: http.StatusTooManyRequests, header: http.Header{"Retry-After": {"3600"}}},
		}, []time.Duration{7 * time.Second, 4 * time.Second, maxRetryAfter}},
		{"HTTP date", []fakeResponse{
			{status: http.StatusTooManyRequests, header: http.Header{"Retry-After": {"Fri, 31 Dec 9999 23:59:59 GMT"}}},
		}, []time.Duration{maxRetryAfter}},
		{"transport error", []fakeResponse{{err: errors.New("connection reset")}}, []time.Duration{2 * time.Second}},
		{"body read failure", []fakeResponse{{status: http.StatusOK, reader: io.NopCloser(iotest.ErrReader(errors.New("truncated")))}}, []time.Duration{2 * time.Second}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := newTestRun()
			run.server.add(serviceFor("b"), tc.responses...)
			run.server.ok(serviceFor("b"), serviceDoc(collection))
			run.server.ok(collection, feed(""))
			if err := run.inventory(t.TempDir(), "snapshot", "ja=b"); err != nil {
				t.Fatal(err)
			}
			// Retry-After is honored up to its cap; otherwise backoff doubles.
			if want := append(tc.sleeps, requestInterval); !slices.Equal(run.sleeps, want) {
				t.Fatalf("sleeps = %v, want %v", run.sleeps, want)
			}
		})
	}

	run := newTestRun()
	run.server.add(serviceFor("b"), fakeResponse{status: http.StatusBadGateway})
	requireExit(t, run.inventory(t.TempDir(), "failed", "ja=b"), 3, "E_HATENA_HTTP: GET "+serviceFor("b")+": 502 Bad Gateway")
	if len(run.server.requests) != maxAttempts || !slices.Equal(run.sleeps, []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second}) {
		t.Fatalf("requests = %d, sleeps = %v", len(run.server.requests), run.sleeps)
	}
}

var errClose = errors.New("close failed")

type failingCloser struct{ io.Reader }

func (failingCloser) Close() error { return errClose }

func TestInventoryReportsResponseCloseFailure(t *testing.T) {
	run := newTestRun()
	run.server.add(serviceFor("b"), fakeResponse{status: http.StatusOK, reader: failingCloser{strings.NewReader(serviceDoc())}})
	requireExit(t, run.inventory(t.TempDir(), "snapshot", "ja=b"), 3, "read response: close failed")
	if len(run.server.requests) != maxAttempts {
		t.Errorf("requests = %d", len(run.server.requests))
	}
}

// A failure to read or close the body of a non-200 response is reported with
// the status, which alone decides whether to retry.
func TestInventoryReportsErrorResponseReadFailure(t *testing.T) {
	truncated := errors.New("truncated")
	for _, tc := range []struct {
		name     string
		response fakeResponse
		want     string
		cause    error
		requests int
	}{
		{"close", fakeResponse{status: http.StatusForbidden, reader: failingCloser{strings.NewReader("denied")}},
			"403 Forbidden; check CFGB_HATENA_USER and CFGB_HATENA_API_KEY; read response: close failed", errClose, 1},
		{"read", fakeResponse{status: http.StatusServiceUnavailable, reader: io.NopCloser(iotest.ErrReader(truncated))},
			"503 Service Unavailable; read response: truncated", truncated, maxAttempts},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := newTestRun()
			run.server.add(serviceFor("b"), tc.response)
			err := run.inventory(t.TempDir(), "snapshot", "ja=b")
			requireExit(t, err, 3, tc.want)
			if !errors.Is(err, tc.cause) {
				t.Errorf("err = %v, want it to wrap %v", err, tc.cause)
			}
			if len(run.server.requests) != tc.requests {
				t.Errorf("requests = %d", len(run.server.requests))
			}
		})
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 10, 21, 7, 28, 0, 500_000_000, time.UTC)
	for value, want := range map[string]time.Duration{
		"":                                  0,
		"soon":                              0,
		"Wed, 21 Oct 2026 07:28:00 GMT":     0,
		"Wed, 21 Oct 2026 07:28:01 GMT":     requestInterval,
		"Wed, 21 Oct 2026 07:29:00 GMT":     59*time.Second + 500*time.Millisecond,
		"Wednesday, 21-Oct-26 07:29:00 GMT": 59*time.Second + 500*time.Millisecond,
		"Wed Oct 21 07:29:00 2026":          59*time.Second + 500*time.Millisecond,
		"Wed, 21 Oct 2026 08:28:00 GMT":     maxRetryAfter,
		"-1":                                0,
		"0":                                 0,
		"7":                                 7 * time.Second,
		" 300 ":                             maxRetryAfter,
		"301":                               maxRetryAfter,
		"9223372037":                        maxRetryAfter,
		"18446744074":                       maxRetryAfter,
		"99999999999999999999":              maxRetryAfter,
	} {
		if got := parseRetryAfter(value, now); got != want {
			t.Errorf("parseRetryAfter(%q) = %v, want %v", value, got, want)
		}
	}
}

func TestInventoryDoesNotRetryClientErrors(t *testing.T) {
	for _, tc := range []struct {
		status int
		want   string
	}{
		{http.StatusUnauthorized, "401 Unauthorized; check CFGB_HATENA_USER and CFGB_HATENA_API_KEY"},
		{http.StatusForbidden, "403 Forbidden; check CFGB_HATENA_USER and CFGB_HATENA_API_KEY"},
		{http.StatusNotFound, `no blog "b" for the Hatena ID in CFGB_HATENA_USER`},
	} {
		t.Run(http.StatusText(tc.status), func(t *testing.T) {
			run := newTestRun()
			run.server.add(serviceFor("b"), fakeResponse{status: tc.status})
			err := run.inventory(t.TempDir(), "snapshot", "ja=b")
			requireExit(t, err, 3, tc.want)
			if strings.Contains(err.Error(), testKey) || len(run.server.requests) != 1 {
				t.Fatalf("err = %v, requests = %d", err, len(run.server.requests))
			}
		})
	}

	// A missing page is not retried and has no blog-ID hint.
	run := newTestRun()
	run.server.ok(serviceFor("b"), serviceDoc("https://api.example.invalid/ja"))
	err := run.inventory(t.TempDir(), "snapshot", "ja=b")
	requireExit(t, err, 3, "GET https://api.example.invalid/ja: 404 Not Found")
	if strings.Contains(err.Error(), "no blog") || len(run.server.requests) != 2 {
		t.Fatalf("err = %v, requests = %q", err, run.server.urls())
	}
}

func TestInventorySendsCredentialsOnlyToServiceOrigin(t *testing.T) {
	run := newTestRun()
	run.server.ok(serviceFor("b"), serviceDoc("https://api.example.invalid/ja"))
	run.server.ok("https://api.example.invalid/ja", feed("https://other.example.invalid/ja?page=2"))
	run.server.ok("https://other.example.invalid/ja?page=2", feed("http://api.example.invalid/ja?page=3"))
	run.server.ok("http://api.example.invalid/ja?page=3", feed("https://API.example.invalid:443/ja?page=4"))
	run.server.ok("https://API.example.invalid:443/ja?page=4", feed(""))
	if err := run.inventory(t.TempDir(), "snapshot", "ja=b"); err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{
		serviceFor("b"):                             true,
		"https://api.example.invalid/ja":            true,
		"https://other.example.invalid/ja?page=2":   false,
		"http://api.example.invalid/ja?page=3":      false,
		"https://API.example.invalid:443/ja?page=4": true,
	}
	for _, r := range run.server.requests {
		if (r.authorization != "") != want[r.url] {
			t.Errorf("%s authorization = %q", r.url, r.authorization)
		}
	}
	if len(run.server.requests) != len(want) {
		t.Fatalf("requests = %q", run.server.urls())
	}
}

func TestInventoryRedirects(t *testing.T) {
	run := newTestRun()
	// The service document moves to another path on the same origin.
	run.server.redirect(serviceFor("b"), http.StatusFound, "https://api.example.invalid/moved/service")
	// The relative collection href resolves against the final service URL.
	run.server.ok("https://api.example.invalid/moved/service", serviceDoc("entry"))
	// The collection is redirected; its relative next link resolves against
	// the final URL.
	run.server.redirect("https://api.example.invalid/moved/entry", http.StatusMovedPermanently, "https://api.example.invalid/new/entry")
	run.server.ok("https://api.example.invalid/new/entry", feed("entry?page=2", entry("a", "text/x-markdown", "a", "no")))
	// Redirects to cleartext HTTP, another port or a subdomain lose credentials.
	run.server.redirect("https://api.example.invalid/new/entry?page=2", http.StatusFound, "http://api.example.invalid/plain")
	run.server.redirect("http://api.example.invalid/plain", http.StatusFound, "https://api.example.invalid:8443/port")
	run.server.redirect("https://api.example.invalid:8443/port", http.StatusFound, "https://sub.api.example.invalid/last")
	run.server.ok("https://sub.api.example.invalid/last", feed("http://api.example.invalid/back"))
	// A redirect from a URL without credentials to the service origin gets
	// them.
	run.server.redirect("http://api.example.invalid/back", http.StatusFound, "https://api.example.invalid/back")
	run.server.ok("https://api.example.invalid/back", feed(""))
	dir := t.TempDir()
	if err := run.inventory(dir, "snapshot", "ja=b"); err != nil {
		t.Fatal(err)
	}
	authorized := map[string]bool{
		serviceFor("b"): true,
		"https://api.example.invalid/moved/service":    true,
		"https://api.example.invalid/moved/entry":      true,
		"https://api.example.invalid/new/entry":        true,
		"https://api.example.invalid/new/entry?page=2": true,
		"http://api.example.invalid/plain":             false,
		"https://api.example.invalid:8443/port":        false,
		"https://sub.api.example.invalid/last":         false,
		"http://api.example.invalid/back":              false,
		"https://api.example.invalid/back":             true,
	}
	for _, r := range run.server.requests {
		if (r.authorization != "") != authorized[r.url] {
			t.Errorf("%s authorization = %q", r.url, r.authorization)
		}
	}
	if len(run.server.requests) != len(authorized) {
		t.Fatalf("requests = %q", run.server.urls())
	}
	// Redirect hops are spaced like other requests.
	if want := slices.Repeat([]time.Duration{requestInterval}, len(authorized)-1); !slices.Equal(run.sleeps, want) {
		t.Errorf("sleeps = %v", run.sleeps)
	}
	pages := readSnapshot(t, filepath.Join(dir, "snapshot")).Blogs[0].Pages
	if len(pages) != 3 || pages[0].URL != "https://api.example.invalid/moved/entry" || pages[0].ResponseURL != "https://api.example.invalid/new/entry" ||
		pages[1].URL != "https://api.example.invalid/new/entry?page=2" || pages[1].ResponseURL != "https://sub.api.example.invalid/last" ||
		pages[2].URL != "http://api.example.invalid/back" || pages[2].ResponseURL != "https://api.example.invalid/back" {
		t.Errorf("pages = %+v", pages)
	}

	// A redirect loop stops without retries.
	loop := newTestRun()
	loop.server.redirect(serviceFor("b"), http.StatusFound, serviceFor("b"))
	requireExit(t, loop.inventory(t.TempDir(), "snapshot", "ja=b"), 3, "stopped after 10 redirects")
	if len(loop.server.requests) != maxRedirects {
		t.Errorf("requests = %d", len(loop.server.requests))
	}
}

func TestInventoryDoesNotResolveExternalEntities(t *testing.T) {
	run := newTestRun()
	singlePageBlog(run.server, "b", `<?xml version="1.0"?>
<!DOCTYPE feed [<!ENTITY secret SYSTEM "https://secret.example.invalid/data">]>
<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>x</id><content type="text/html">&secret;</content></entry></feed>`)
	run.server.ok("https://secret.example.invalid/data", "secret")
	requireExit(t, run.inventory(t.TempDir(), "snapshot", "ja=b"), 1, "E_HATENA_FEED")
	for _, u := range run.server.urls() {
		if strings.Contains(u, "secret") {
			t.Fatalf("external entity was fetched: %s", u)
		}
	}
}

func TestInventoryReportsMalformedTimestamp(t *testing.T) {
	run := newTestRun()
	singlePageBlog(run.server, "b", feed("", strings.Replace(entry("x", "text/x-markdown", "x", "no"),
		"<published>2020-01-02T03:04:05+09:00</published>", "<published>2020-01-02 03:04</published>", 1)))
	requireExit(t, run.inventory(t.TempDir(), "snapshot", "ja=b"), 1, "E_HATENA_FEED: page https://api.example.invalid/b/entry")
}

func TestInventoryChecksArgumentsBeforeReplacingOutput(t *testing.T) {
	for _, tc := range []struct {
		name  string
		blogs []string
		opts  func(*InventoryOptions)
		code  int
		want  string
	}{
		{"no blogs", nil, nil, 2, "requires at least one --blog LOCALE=BLOG_ID"},
		{"blog without locale", []string{"=b"}, nil, 2, `--blog "=b": want LOCALE=BLOG_ID`},
		{"blog without ID", []string{"ja="}, nil, 2, `--blog "ja="`},
		{"blog without separator", []string{"b"}, nil, 2, `--blog "b"`},
		{"missing user", []string{"ja=b"}, func(o *InventoryOptions) { o.User = "" }, 2, "E_HATENA_CREDENTIALS"},
		{"missing key", []string{"ja=b"}, func(o *InventoryOptions) { o.APIKey = "" }, 2, "E_HATENA_CREDENTIALS"},
		{"missing out", []string{"ja=b"}, func(o *InventoryOptions) { o.Out = "" }, 2, "requires --out DIR"},
		{"declined replacement", []string{"ja=b"}, func(o *InventoryOptions) { o.Force = false; o.Stdin = strings.NewReader("n\n") }, 1, "inventory cancelled"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			keep := filepath.Join(dir, "snapshot", "keep")
			if err := os.MkdirAll(filepath.Dir(keep), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(keep, []byte("keep"), 0o644); err != nil {
				t.Fatal(err)
			}
			run := newTestRun()
			opts := run.options(dir, "snapshot", tc.blogs...)
			opts.Force = true
			if tc.opts != nil {
				tc.opts(&opts)
			}
			requireExit(t, inventory(opts, run.env()), tc.code, tc.want)
			if _, err := os.Stat(keep); err != nil {
				t.Errorf("existing output was touched: %v", err)
			}
			if len(run.server.requests) != 0 {
				t.Errorf("requests = %q", run.server.urls())
			}
		})
	}
}

func TestInventoryReportsOutputFailure(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	run := newTestRun()
	opts := run.options(dir, filepath.Join(file, "snapshot"), "ja=b")
	opts.Force = true
	requireExit(t, inventory(opts, run.env()), 3, "snapshot")
	if len(run.server.requests) != 0 {
		t.Errorf("requests before output setup: %q", run.server.urls())
	}
}

// failingWriter fails every write whose text contains match.
type failingWriter struct{ match string }

func (w failingWriter) Write(p []byte) (int, error) {
	if strings.Contains(string(p), w.match) {
		return 0, errors.New("stdout closed")
	}
	return len(p), nil
}

func TestInventoryReportsOutputStreamFailures(t *testing.T) {
	for _, tc := range []struct {
		name, match string
		complete    bool
	}{
		{"progress", "inventory ja", false},
		{"final message", "wrote ", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			run := newTestRun()
			singlePageBlog(run.server, "b", feed("", entry("a", "text/x-markdown", "a", "no")))
			opts := run.options(dir, "snapshot", "ja=b")
			opts.Stdout = failingWriter{tc.match}
			err := inventory(opts, run.env())
			requireExit(t, err, 3, "stdout closed")
			_, statErr := os.Stat(filepath.Join(dir, "snapshot", InventoryFile))
			if tc.complete {
				// A complete snapshot is kept and not described as incomplete.
				if statErr != nil || strings.Contains(err.Error(), "inventory incomplete") {
					t.Fatalf("err = %v, inventory.json: %v", err, statErr)
				}
				return
			}
			if !os.IsNotExist(statErr) || !strings.Contains(err.Error(), "inventory incomplete") {
				t.Fatalf("err = %v, inventory.json: %v", err, statErr)
			}
		})
	}
}

func TestParseBlog(t *testing.T) {
	for value, want := range map[string]blogSource{
		"ja=ymmt.hatenablog.com": {locale: "ja", id: "ymmt.hatenablog.com"},
		"zh-Hans=a=b":            {locale: "zh-Hans", id: "a=b"},
	} {
		if got, err := parseBlog(value); err != nil || got != want {
			t.Errorf("parseBlog(%q) = %+v, %v", value, got, err)
		}
	}
}

func TestHatenaServiceURL(t *testing.T) {
	if got := hatenaServiceURL("user", "ymmt.hatenablog.com").String(); got != "https://blog.hatena.ne.jp/user/ymmt.hatenablog.com/atom" {
		t.Errorf("service URL = %s", got)
	}
}

func TestOrigin(t *testing.T) {
	for raw, want := range map[string]string{
		"https://Blog.Hatena.ne.jp/x":     "https://blog.hatena.ne.jp",
		"https://blog.hatena.ne.jp:443/x": "https://blog.hatena.ne.jp",
		"HTTP://blog.hatena.ne.jp:80/x":   "http://blog.hatena.ne.jp",
		"https://blog.hatena.ne.jp:80/x":  "https://blog.hatena.ne.jp:80",
		"https://[::1]:8443/x":            "https://[::1]:8443",
		"https://[::1]/x":                 "https://[::1]",
	} {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		if got := origin(u); got != want {
			t.Errorf("origin(%s) = %s, want %s", raw, got, want)
		}
	}
}

func TestInventoryReportsTheRefusingURL(t *testing.T) {
	// A redirect target that never received credentials refuses them.
	run := newTestRun()
	run.server.ok(serviceFor("b"), serviceDoc("https://api.example.invalid/ja"))
	run.server.redirect("https://api.example.invalid/ja", http.StatusFound, "https://sub.api.example.invalid/ja")
	run.server.add("https://sub.api.example.invalid/ja", fakeResponse{status: http.StatusUnauthorized})
	err := run.inventory(t.TempDir(), "snapshot", "ja=b")
	requireExit(t, err, 3, "GET https://sub.api.example.invalid/ja: 401 Unauthorized; credentials are sent only to HTTPS URLs on the service document's origin")
	if strings.Contains(err.Error(), "check CFGB_HATENA_USER") {
		t.Errorf("err = %v", err)
	}

	// A 404 after credentials were dropped is not reported as an unknown blog.
	run = newTestRun()
	run.server.redirect(serviceFor("b"), http.StatusFound, "http://api.example.invalid/service")
	run.server.add("http://api.example.invalid/service", fakeResponse{status: http.StatusNotFound})
	err = run.inventory(t.TempDir(), "snapshot", "ja=b")
	requireExit(t, err, 3, "GET http://api.example.invalid/service: 404 Not Found")
	if strings.Contains(err.Error(), "no blog") {
		t.Errorf("err = %v", err)
	}
}

func TestInventorySnapshotIsPrivate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not use Unix permission bits")
	}
	run := newTestRun()
	singlePageBlog(run.server, "b", feed("", entry("a", "text/x-markdown", "a", "no")))
	dir := t.TempDir()
	if err := run.inventory(dir, "snapshot", "ja=b"); err != nil {
		t.Fatal(err)
	}
	var files, dirs int
	err := filepath.WalkDir(filepath.Join(dir, "snapshot"), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if info.Mode().Perm()&0o077 != 0 {
			t.Errorf("%s has mode %v", path, info.Mode().Perm())
		}
		if d.IsDir() {
			dirs++
		} else {
			files++
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// Both kinds were created: the output and blog directories, and
	// inventory.json, the stored responses and body objects.
	if dirs == 0 || files == 0 {
		t.Errorf("checked %d directories and %d files", dirs, files)
	}
}

func TestInventoryReplacesOutputSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	keep := filepath.Join(target, "keep")
	if err := os.MkdirAll(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keep, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(dir, "snapshot")
	if err := os.Symlink(target, out); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	run := newTestRun()
	singlePageBlog(run.server, "b", feed(""))
	opts := run.options(dir, "snapshot", "ja=b")
	opts.Force = true
	if err := inventory(opts, run.env()); err != nil {
		t.Fatal(err)
	}
	// The link itself is replaced by a directory; its target is unchanged.
	info, err := os.Lstat(out)
	if err != nil {
		t.Fatal(err)
	}
	if !info.IsDir() {
		t.Errorf("output mode = %v", info.Mode())
	}
	if _, err := os.Stat(filepath.Join(out, InventoryFile)); err != nil {
		t.Error(err)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Errorf("symlink target was changed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, InventoryFile)); !os.IsNotExist(err) {
		t.Errorf("snapshot was written through the symlink: %v", err)
	}
}
