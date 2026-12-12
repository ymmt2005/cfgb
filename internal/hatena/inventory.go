// Package hatena captures Hatena Blog sources for migration.
package hatena

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ymmt2005/cfgb/internal/build"
	"github.com/ymmt2005/cfgb/internal/version"
)

// Environment variables holding the AtomPub credentials. They stay outside Git.
const (
	UserEnv   = "CFGB_HATENA_USER"
	APIKeyEnv = "CFGB_HATENA_API_KEY"
)

// InventoryFile is written last; its presence marks a complete snapshot.
const InventoryFile = "inventory.json"

// The snapshot holds drafts and unpublished source, so only its owner may read
// it: directories are created 0700 and files 0600, before the umask.
const (
	snapshotDirMode  = 0o700
	snapshotFileMode = 0o600
)

const (
	// requestInterval spaces consecutive requests, redirect hops included.
	// Hatena documents no rate limit, so the inventory stays deliberately slow.
	requestInterval = time.Second
	// maxAttempts bounds retries of transient failures for one request.
	maxAttempts = 4
	// maxRetryAfter caps a server-supplied Retry-After delay.
	maxRetryAfter = 5 * time.Minute
	// maxRedirects matches net/http's default redirect limit.
	maxRedirects = 10
)

// InventoryOptions selects the blogs, output directory and AtomPub
// credentials. Each Blogs value has the form LOCALE=BLOG_ID. A relative Out is
// relative to Dir. Force skips the confirmation before an existing Out is
// replaced; otherwise Stdin supplies the response.
type InventoryOptions struct {
	Dir, Out       string
	Blogs          []string
	Force          bool
	User, APIKey   string
	Stdin          io.Reader
	Stdout, Stderr io.Writer
}

// blogSource is one blog to inventory: the locale its entries are written in
// and its Hatena blog ID. The blog ID is the blog's hatenablog domain, which
// stays the ID after the blog moves to a custom domain.
type blogSource struct {
	locale, id string
}

// parseBlog parses a --blog value of the form LOCALE=BLOG_ID.
func parseBlog(value string) (blogSource, error) {
	locale, id, ok := strings.Cut(value, "=")
	if !ok || locale == "" || id == "" {
		return blogSource{}, fmt.Errorf("--blog %q: want LOCALE=BLOG_ID, for example ja=example.hatenablog.com", value)
	}
	return blogSource{locale: locale, id: id}, nil
}

// Snapshot is the inventory.json index of a captured inventory.
type Snapshot struct {
	SchemaVersion int       `json:"schemaVersion"`
	CFGBVersion   string    `json:"cfgbVersion"`
	CapturedAt    time.Time `json:"capturedAt"`
	Blogs         []Blog    `json:"blogs"`
}

// Blog is one selected source blog and everything captured from it.
type Blog struct {
	BlogID        string  `json:"blogId"`
	Locale        string  `json:"locale"`
	ServiceURL    string  `json:"serviceUrl"`
	Service       Stored  `json:"service"`
	CollectionURL string  `json:"collectionUrl"`
	Pages         []Page  `json:"pages"`
	Entries       []Entry `json:"entries"`
}

// Stored is a captured response stored in the snapshot directory.
type Stored struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
}

// Page is one raw Atom collection page, in fetch order. ResponseURL is the
// final URL when the request was redirected; relative links resolve against it.
type Page struct {
	URL         string `json:"url"`
	ResponseURL string `json:"responseUrl,omitempty"`
	Stored
}

// Entry records one source entry as decoded from the collection feed.
// Draft and Preview hold the app:control values verbatim.
type Entry struct {
	ID               string     `json:"id"`
	Pages            []int      `json:"pages"`
	Title            string     `json:"title"`
	Published        *time.Time `json:"published,omitempty"`
	Updated          *time.Time `json:"updated,omitempty"`
	Edited           *time.Time `json:"edited,omitempty"`
	AlternateURL     string     `json:"alternateUrl,omitempty"`
	EditURL          string     `json:"editUrl,omitempty"`
	Categories       []string   `json:"categories"`
	Draft            string     `json:"draft,omitempty"`
	Preview          string     `json:"preview,omitempty"`
	Content          *Body      `json:"content,omitempty"`
	FormattedContent *Body      `json:"formattedContent,omitempty"`
}

// Body is entry text stored as an object named by the SHA-256 of its exact
// UTF-8 bytes as returned by XML decoding.
type Body struct {
	Type   string `json:"type"`
	SHA256 string `json:"sha256"`
	Bytes  int    `json:"bytes"`
	File   string `json:"file"`
}

type serviceDocument struct {
	XMLName    xml.Name `xml:"http://www.w3.org/2007/app service"`
	Workspaces []struct {
		Collections []struct {
			Href string `xml:"href,attr"`
		} `xml:"http://www.w3.org/2007/app collection"`
	} `xml:"http://www.w3.org/2007/app workspace"`
}

type atomFeed struct {
	XMLName xml.Name    `xml:"http://www.w3.org/2005/Atom feed"`
	Links   []atomLink  `xml:"http://www.w3.org/2005/Atom link"`
	Entries []atomEntry `xml:"http://www.w3.org/2005/Atom entry"`
}

type atomLink struct {
	Rel  string `xml:"rel,attr"`
	Href string `xml:"href,attr"`
}

type atomText struct {
	Type string `xml:"type,attr"`
	Text string `xml:",chardata"`
}

type atomEntry struct {
	ID         string     `xml:"http://www.w3.org/2005/Atom id"`
	Title      string     `xml:"http://www.w3.org/2005/Atom title"`
	Published  *time.Time `xml:"http://www.w3.org/2005/Atom published"`
	Updated    *time.Time `xml:"http://www.w3.org/2005/Atom updated"`
	Edited     *time.Time `xml:"http://www.w3.org/2007/app edited"`
	Links      []atomLink `xml:"http://www.w3.org/2005/Atom link"`
	Categories []struct {
		Term string `xml:"term,attr"`
	} `xml:"http://www.w3.org/2005/Atom category"`
	Content   *atomText `xml:"http://www.w3.org/2005/Atom content"`
	Formatted *atomText `xml:"http://www.hatena.ne.jp/info/xmlns# formatted-content"`
	Control   struct {
		Draft   string `xml:"http://www.w3.org/2007/app draft"`
		Preview string `xml:"http://www.w3.org/2007/app preview"`
	} `xml:"http://www.w3.org/2007/app control"`
}

// inventoryEnv supplies the network, clock and endpoint used by an inventory.
type inventoryEnv struct {
	client     *http.Client
	sleep      func(time.Duration)
	now        func() time.Time
	serviceURL func(user, blogID string) *url.URL
}

// Inventory captures every entry of each selected blog through Hatena Blog
// AtomPub and writes a local snapshot to Out. It only sends GET requests and
// does not read cfgb.yaml.
func Inventory(opts InventoryOptions) error {
	return inventory(opts, inventoryEnv{
		client:     &http.Client{Timeout: time.Minute},
		sleep:      time.Sleep,
		now:        time.Now,
		serviceURL: hatenaServiceURL,
	})
}

// hatenaServiceURL is the documented root endpoint
// https://blog.hatena.ne.jp/{Hatena ID}/{blog ID}/atom.
func hatenaServiceURL(user, blogID string) *url.URL {
	return &url.URL{Scheme: "https", Host: "blog.hatena.ne.jp", Path: "/" + user + "/" + blogID + "/atom"}
}

func inventory(opts InventoryOptions, env inventoryEnv) (err error) {
	if opts.Stdout == nil {
		opts.Stdout = io.Discard
	}
	if opts.Stderr == nil {
		opts.Stderr = io.Discard
	}
	if len(opts.Blogs) == 0 {
		return &build.ExitError{Code: 2, Err: errors.New("import hatena inventory requires at least one --blog LOCALE=BLOG_ID")}
	}
	blogs := make([]blogSource, len(opts.Blogs))
	for i, value := range opts.Blogs {
		if blogs[i], err = parseBlog(value); err != nil {
			return &build.ExitError{Code: 2, Err: err}
		}
	}
	if opts.User == "" || opts.APIKey == "" {
		return &build.ExitError{Code: 2, Err: fmt.Errorf("E_HATENA_CREDENTIALS: set %s (Hatena ID) and %s (AtomPub API key)", UserEnv, APIKeyEnv)}
	}
	if opts.Out == "" {
		return &build.ExitError{Code: 2, Err: errors.New("import hatena inventory requires --out DIR")}
	}
	out := opts.Out
	if !filepath.IsAbs(out) {
		out = filepath.Join(opts.Dir, out)
	}
	out = filepath.Clean(out)
	if err := build.ConfirmReplace("inventory", out, opts.Force, opts.Stdin, opts.Stderr); err != nil {
		return err
	}
	// RemoveAll deletes a symlink entry without following it.
	if err := os.RemoveAll(out); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("replace output %q: %w", out, err)}
	}
	if err := os.MkdirAll(out, snapshotDirMode); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("create output %q: %w", out, err)}
	}
	// Captured pages and objects are checkpoints for diagnosis. A failed run
	// leaves them in place without inventory.json, which marks completion.
	complete := false
	defer func() {
		if err != nil && !complete {
			err = incomplete(err, out)
		}
	}()
	snapshot := Snapshot{SchemaVersion: 1, CFGBVersion: version.Version, CapturedAt: env.now().UTC()}
	// One fetcher spaces every request of the run, across blogs.
	f := newFetcher(env.client, env.sleep, opts.User, opts.APIKey)
	for i, blog := range blogs {
		if _, err := fmt.Fprintf(opts.Stdout, "inventory %s %s\n", blog.locale, blog.id); err != nil {
			return &build.ExitError{Code: 3, Err: fmt.Errorf("write inventory progress: %w", err)}
		}
		captured, err := captureBlog(f, out, i+1, blog, env.serviceURL(opts.User, blog.id))
		if err != nil {
			return err
		}
		snapshot.Blogs = append(snapshot.Blogs, captured)
		if _, err := fmt.Fprintln(opts.Stdout, blogSummary(captured)); err != nil {
			return &build.ExitError{Code: 3, Err: fmt.Errorf("write inventory progress: %w", err)}
		}
	}
	index, err := json.MarshalIndent(snapshot, "", "  ")
	if err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("encode %s: %w", InventoryFile, err)}
	}
	if err := writeAtomically(filepath.Join(out, InventoryFile), append(index, '\n')); err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	// The snapshot is complete: a failed final message must not describe it
	// as incomplete.
	complete = true
	if _, err := fmt.Fprintf(opts.Stdout, "wrote %s\nThe snapshot includes drafts and unpublished source; keep it out of Git.\n", out); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("write inventory result: %w", err)}
	}
	return nil
}

// incomplete adds the location of the partial snapshot to the ExitError that
// every failure after output setup returns, keeping its code and cause.
func incomplete(err error, out string) error {
	var exit *build.ExitError
	if errors.As(err, &exit) {
		exit.Err = fmt.Errorf("%w\ninventory incomplete: %s has no %s; rerun to replace it", exit.Err, out, InventoryFile)
	}
	return err
}

// captureBlog reads the service document, then follows rel="next" from the
// first collection it lists. Hatena lists the entry collection first; the
// fixed-page collection, when enabled, follows it.
func captureBlog(f *fetcher, out string, number int, blog blogSource, service *url.URL) (Blog, error) {
	// Credentials belong to the origin of this blog's service document.
	f.authOrigin = origin(service)
	captured := Blog{BlogID: blog.id, Locale: blog.locale, ServiceURL: service.String(), Pages: []Page{}, Entries: []Entry{}}
	dir := path.Join("blogs", strconv.Itoa(number))
	raw, serviceBase, err := f.get(service)
	if err != nil {
		// A 404 from the authenticated endpoint names an unknown blog ID.
		var status *statusError
		if errors.As(err, &status) && status.code == http.StatusNotFound && status.credentialsSent {
			return Blog{}, &build.ExitError{Code: 3, Err: fmt.Errorf("%w\nno blog %q for the Hatena ID in %s; the blog ID is the blog's hatenablog domain, also for a blog with a custom domain", err, blog.id, UserEnv)}
		}
		return Blog{}, err
	}
	if captured.Service, err = store(out, path.Join(dir, "service.xml"), raw); err != nil {
		return Blog{}, &build.ExitError{Code: 3, Err: err}
	}
	var doc serviceDocument
	if err := xml.Unmarshal(raw, &doc); err != nil {
		return Blog{}, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_FEED: service document %s: %w", service.Redacted(), err)}
	}
	var collection *url.URL
	for _, workspace := range doc.Workspaces {
		for _, c := range workspace.Collections {
			if collection == nil && c.Href != "" {
				collection, err = serviceBase.Parse(c.Href)
				if err != nil {
					return Blog{}, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_FEED: service document %s: collection %q: %w", service.Redacted(), c.Href, err)}
				}
			}
		}
	}
	if collection == nil {
		return Blog{}, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_FEED: service document %s lists no collection", service.Redacted())}
	}
	captured.CollectionURL = collection.String()
	seen := map[string]bool{}
	byID := map[string]int{}
	for next := collection; next != nil; {
		current := next
		pageURL := current.String()
		if seen[pageURL] {
			return Blog{}, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_FEED: pagination loop: %s was already fetched", current.Redacted())}
		}
		seen[pageURL] = true
		raw, base, err := f.get(current)
		if err != nil {
			return Blog{}, err
		}
		pageNumber := len(captured.Pages) + 1
		page := Page{URL: pageURL}
		if base.String() != pageURL {
			page.ResponseURL = base.String()
		}
		if page.Stored, err = store(out, path.Join(dir, "pages", fmt.Sprintf("%04d.xml", pageNumber)), raw); err != nil {
			return Blog{}, &build.ExitError{Code: 3, Err: err}
		}
		captured.Pages = append(captured.Pages, page)
		var feed atomFeed
		if err := xml.Unmarshal(raw, &feed); err != nil {
			return Blog{}, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_FEED: page %s: %w", current.Redacted(), err)}
		}
		for _, item := range feed.Entries {
			entry, err := recordEntry(out, item, pageNumber)
			if err != nil {
				return Blog{}, &build.ExitError{Code: 3, Err: err}
			}
			if prior, ok := byID[entry.ID]; ok {
				same, err := sameEntry(captured.Entries[prior], entry)
				if err != nil {
					return Blog{}, &build.ExitError{Code: 3, Err: err}
				}
				if !same {
					return Blog{}, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_DUPLICATE_ID: entry %q differs between pages %v and %d; rerun the inventory while the blog is not being edited", entry.ID, captured.Entries[prior].Pages, pageNumber)}
				}
				captured.Entries[prior].Pages = append(captured.Entries[prior].Pages, pageNumber)
				continue
			}
			byID[entry.ID] = len(captured.Entries)
			captured.Entries = append(captured.Entries, entry)
		}
		next = nil
		for _, link := range feed.Links {
			if link.Rel == "next" && link.Href != "" {
				// A relative link resolves against the URL that served it.
				next, err = base.Parse(link.Href)
				if err != nil {
					return Blog{}, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_FEED: page %s: next link %q: %w", current.Redacted(), link.Href, err)}
				}
				break
			}
		}
	}
	return captured, nil
}

func recordEntry(out string, item atomEntry, page int) (Entry, error) {
	entry := Entry{
		ID: item.ID, Pages: []int{page}, Title: item.Title,
		Published: item.Published, Updated: item.Updated, Edited: item.Edited,
		Categories: []string{}, Draft: item.Control.Draft, Preview: item.Control.Preview,
	}
	for _, link := range item.Links {
		switch link.Rel {
		case "", "alternate": // Atom's default relation is alternate.
			if entry.AlternateURL == "" {
				entry.AlternateURL = link.Href
			}
		case "edit":
			if entry.EditURL == "" {
				entry.EditURL = link.Href
			}
		}
	}
	for _, category := range item.Categories {
		entry.Categories = append(entry.Categories, category.Term)
	}
	var err error
	if entry.Content, err = recordBody(out, item.Content); err != nil {
		return Entry{}, err
	}
	if entry.FormattedContent, err = recordBody(out, item.Formatted); err != nil {
		return Entry{}, err
	}
	return entry, nil
}

func recordBody(out string, text *atomText) (*Body, error) {
	if text == nil {
		return nil, nil
	}
	raw := []byte(text.Text)
	hash := digest(raw)
	name := path.Join("objects", hash)
	target := filepath.Join(out, filepath.FromSlash(name))
	// Objects are content-addressed, so an existing object has these bytes.
	if _, err := os.Lstat(target); err != nil {
		if !os.IsNotExist(err) {
			return nil, fmt.Errorf("inspect %s: %w", target, err)
		}
		if err := writeFile(target, raw); err != nil {
			return nil, err
		}
	}
	return &Body{Type: text.Type, SHA256: hash, Bytes: len(raw), File: name}, nil
}

// sameEntry compares everything recorded for two occurrences except the pages
// on which they appeared.
func sameEntry(a, b Entry) (bool, error) {
	a.Pages, b.Pages = nil, nil
	left, err := json.Marshal(a)
	if err != nil {
		return false, err
	}
	right, err := json.Marshal(b)
	if err != nil {
		return false, err
	}
	return string(left) == string(right), nil
}

func digest(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// prefixedDigest is digest in the "sha256:<hex>" form of sidecars, plans and
// the migration manifest.
func prefixedDigest(raw []byte) string {
	return "sha256:" + digest(raw)
}

// userAgent identifies CFGB in every Hatena and asset request.
func userAgent() string {
	return "cfgb/" + version.Version
}

// store writes raw at the slash-separated name below out and records its hash.
func store(out, name string, raw []byte) (Stored, error) {
	if err := writeFile(filepath.Join(out, filepath.FromSlash(name)), raw); err != nil {
		return Stored{}, err
	}
	return Stored{File: name, SHA256: digest(raw)}, nil
}

func writeFile(target string, raw []byte) error {
	if err := os.MkdirAll(filepath.Dir(target), snapshotDirMode); err != nil {
		return fmt.Errorf("create %s: %w", filepath.Dir(target), err)
	}
	// os.WriteFile reports a failed Close as well as a failed write.
	if err := os.WriteFile(target, raw, snapshotFileMode); err != nil {
		return fmt.Errorf("write %s: %w", target, err)
	}
	return nil
}

func writeAtomically(target string, raw []byte) error {
	temp := target + ".tmp"
	if err := os.WriteFile(temp, raw, snapshotFileMode); err != nil {
		return fmt.Errorf("write %s: %w", temp, err)
	}
	if err := os.Rename(temp, target); err != nil {
		err = fmt.Errorf("rename %s: %w", temp, err)
		if removeErr := os.Remove(temp); removeErr != nil {
			err = errors.Join(err, fmt.Errorf("remove %s: %w", temp, removeErr))
		}
		return err
	}
	return nil
}

func blogSummary(blog Blog) string {
	drafts, previews := 0, 0
	types := map[string]int{}
	for _, entry := range blog.Entries {
		if entry.Draft == "yes" {
			drafts++
		}
		if entry.Preview == "yes" {
			previews++
		}
		if entry.Content != nil {
			types[entry.Content.Type]++
		}
	}
	var parts []string
	for _, name := range slices.Sorted(maps.Keys(types)) {
		parts = append(parts, fmt.Sprintf("%s %d", name, types[name]))
	}
	return fmt.Sprintf("  %d entries in %d pages; %d drafts, %d previews; content types: %s",
		len(blog.Entries), len(blog.Pages), drafts, previews, strings.Join(parts, ", "))
}

// origin is the scheme and host of u, lowercased, without a default port.
func origin(u *url.URL) string {
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	if port != "" {
		return scheme + "://" + net.JoinHostPort(host, port)
	}
	if strings.Contains(host, ":") {
		return scheme + "://[" + host + "]"
	}
	return scheme + "://" + host
}

// errTooManyRedirects stops a redirect chain; it is not retried.
var errTooManyRedirects = fmt.Errorf("stopped after %d redirects", maxRedirects)

// statusError is a non-200 response. url is the URL that answered, after any
// redirect; credentialsSent says whether that request carried credentials.
// readErr is a failure to read or close its body.
type statusError struct {
	url             string
	status          string
	code            int
	credentialsSent bool
	readErr         error
}

func (e *statusError) Error() string {
	message := fmt.Sprintf("GET %s: %s", e.url, e.status)
	if e.code == http.StatusUnauthorized || e.code == http.StatusForbidden {
		if e.credentialsSent {
			message += fmt.Sprintf("; check %s and %s", UserEnv, APIKeyEnv)
		} else {
			message += "; credentials are sent only to HTTPS URLs on the service document's origin"
		}
	}
	if e.readErr != nil {
		message += "; read response: " + e.readErr.Error()
	}
	return message
}

func (e *statusError) Unwrap() error {
	return e.readErr
}

// fetcher sends spaced, retried GET requests. Basic credentials go only to
// HTTPS URLs on the service document's origin, including after redirects.
type fetcher struct {
	client     *http.Client
	sleep      func(time.Duration)
	user, key  string
	authOrigin string
	requested  bool
}

func newFetcher(base *http.Client, sleep func(time.Duration), user, key string) *fetcher {
	f := &fetcher{sleep: sleep, user: user, key: key}
	client := *base
	client.CheckRedirect = f.checkRedirect
	f.client = &client
	return f
}

// checkRedirect spaces each redirect hop like any other request and gives it
// the credentials get would send to its URL: net/http copies Authorization
// to a redirect on the same host or a subdomain regardless of scheme and
// port, and never adds it to a redirect from another origin.
func (f *fetcher) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= maxRedirects {
		return errTooManyRedirects
	}
	f.sleep(requestInterval)
	if f.authorized(req.URL) {
		req.SetBasicAuth(f.user, f.key)
	} else {
		req.Header.Del("Authorization")
	}
	return nil
}

func (f *fetcher) authorized(u *url.URL) bool {
	return strings.EqualFold(u.Scheme, "https") && origin(u) == f.authOrigin
}

// get returns the response body and the final URL that served it.
func (f *fetcher) get(target *url.URL) ([]byte, *url.URL, error) {
	var wait time.Duration
	if f.requested {
		wait = requestInterval
	}
	for attempt := 1; ; attempt++ {
		if wait > 0 {
			f.sleep(wait)
		}
		f.requested = true
		body, final, retryAfter, err := f.attempt(target)
		if err == nil {
			return body, final, nil
		}
		if retryAfter < 0 || attempt == maxAttempts {
			return nil, nil, &build.ExitError{Code: 3, Err: fmt.Errorf("E_HATENA_HTTP: %w", err)}
		}
		wait = retryAfter
		if wait == 0 {
			wait = time.Duration(1<<attempt) * time.Second
		}
	}
}

// attempt performs one request. A negative retryAfter means the failure is
// not transient; zero means retry with the default backoff.
func (f *fetcher) attempt(target *url.URL) (body []byte, final *url.URL, retryAfter time.Duration, err error) {
	req, err := http.NewRequest(http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, nil, -1, err
	}
	req.Header.Set("User-Agent", userAgent())
	if f.authorized(target) {
		req.SetBasicAuth(f.user, f.key)
	}
	resp, err := f.client.Do(req)
	if err != nil {
		if errors.Is(err, errTooManyRedirects) {
			return nil, nil, -1, err
		}
		return nil, nil, 0, err
	}
	body, readErr := io.ReadAll(resp.Body)
	if closeErr := resp.Body.Close(); closeErr != nil {
		readErr = errors.Join(readErr, closeErr)
	}
	if resp.StatusCode == http.StatusOK {
		if readErr != nil {
			return nil, nil, 0, fmt.Errorf("GET %s: read response: %w", target.Redacted(), readErr)
		}
		return body, resp.Request.URL, 0, nil
	}
	status := &statusError{
		url: resp.Request.URL.Redacted(), status: resp.Status, code: resp.StatusCode,
		credentialsSent: resp.Request.Header.Get("Authorization") != "",
		readErr:         readErr,
	}
	if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
		return nil, nil, parseRetryAfter(resp.Header.Get("Retry-After"), time.Now()), status
	}
	return nil, nil, -1, status
}

// parseRetryAfter accepts the delay-seconds form and an HTTP date after now,
// capped at maxRetryAfter; a date less than requestInterval away waits
// requestInterval. Anything else uses the default backoff.
func parseRetryAfter(value string, now time.Time) time.Duration {
	if date, err := http.ParseTime(strings.TrimSpace(value)); err == nil {
		delay := date.Sub(now)
		switch {
		case delay <= 0:
			return 0
		case delay < requestInterval:
			return requestInterval
		case delay > maxRetryAfter:
			return maxRetryAfter
		}
		return delay
	}
	seconds, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
	if errors.Is(err, strconv.ErrRange) && seconds > 0 {
		return maxRetryAfter
	}
	if err != nil || seconds <= 0 {
		return 0
	}
	if seconds >= int64(maxRetryAfter/time.Second) {
		return maxRetryAfter
	}
	return time.Duration(seconds) * time.Second
}
