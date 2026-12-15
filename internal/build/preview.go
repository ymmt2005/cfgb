package build

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
)

func (c *previewClient) publish(t *previewTarget, artifact string, manifest deployManifest, upload string, args []string, opts DeployOptions, run toolCommand, extra []string) (err error) {
	// A failed upload stays as the branch's latest preview: the token that
	// uploads it may lack the permission to delete it. Say what was left and
	// how to remove it.
	var deployment, preview string
	checked, verified := false, false
	defer func() {
		var exit *ExitError
		if verified || deployment == "" || !errors.As(err, &exit) {
			return
		}
		served := ""
		if checked {
			served = ", which its branch URL serves; it is public unless Access denied an anonymous request"
		}
		if preview == "" {
			preview = t.branch
		}
		exit.Err = fmt.Errorf("%w\npreview upload left in place: %s is the latest preview of branch %s%s; to remove the branch's preview with all of its uploads, run with a token that may delete previews: npx cf@%s previews delete %s --worker %s",
			exit.Err, deployment, t.branch, served, manifest.Toolchain.CfVersion, shellQuote(preview), t.worker)
	}()
	var output bytes.Buffer
	if err := run(upload, &output, opts.Stderr, extra, "node", args...); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("cloudflare preview: %w", err)}
	}
	var result struct {
		PreviewID      string   `json:"preview_id"`
		PreviewURLs    []string `json:"preview_urls"`
		DeploymentID   string   `json:"deployment_id"`
		DeploymentURLs []string `json:"deployment_urls"`
	}
	if err := json.Unmarshal(output.Bytes(), &result); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("decode cf preview result: %w", err)}
	}
	deployment, preview = result.DeploymentID, result.PreviewID
	if result.PreviewID == "" || result.DeploymentID == "" {
		return &ExitError{Code: 3, Err: fmt.Errorf("cf omitted preview/deployment identifiers")}
	}
	urls := append(slices.Clone(result.PreviewURLs), result.DeploymentURLs...)
	if len(result.PreviewURLs) == 0 || len(result.DeploymentURLs) == 0 {
		return &ExitError{Code: 3, Err: fmt.Errorf("E_PREVIEW_ACCESS: provider returned no active branch or deployment URLs; configure Preview URL routing")}
	}
	checked = true
	if err := c.verify(t, artifact, manifest, urls); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("E_PREVIEW_ACCESS: post-upload verification: %w", err)}
	}
	prefix, err := siteBasePath(manifest.BaseURL)
	if err != nil {
		return &ExitError{Code: 3, Err: err}
	}
	verified = true
	// Branch URLs keep serving the branch's latest upload; upload URLs serve
	// only this one. A URL reported as both is printed once, as a branch URL.
	printed := map[string]bool{}
	for _, group := range []struct {
		label string
		urls  []string
	}{
		{"branch " + t.branch, result.PreviewURLs},
		{"this upload", result.DeploymentURLs},
	} {
		for _, address := range group.urls {
			entry := strings.TrimSuffix(address, "/") + prefix + "/"
			if printed[entry] {
				continue
			}
			printed[entry] = true
			if _, err := fmt.Fprintf(opts.Stdout, "Private preview of %s: %s\n", group.label, entry); err != nil {
				return &ExitError{Code: 3, Err: fmt.Errorf("write preview result: %w", err)}
			}
		}
	}
	return nil
}

type previewProbe struct {
	path      string
	hash      [sha256.Size]byte
	status    int
	locations []string
}

// Probe the supplied bytes, rather than accepting a login/error page with HTTP
// 200. Check generated HTML, media, feeds and the actual Pagefind index files.
func previewProbes(artifact, baseURL string) (probes []previewProbe, err error) {
	prefix, err := siteBasePath(baseURL)
	if err != nil {
		return nil, err
	}
	prefix, err = url.PathUnescape(prefix)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(filepath.Join(artifact, "site"))
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	byPath := map[string]previewProbe{}
	err = fs.WalkDir(root.FS(), ".", func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		if name == "_headers" || name == "_redirects" || filepath.Base(name) == "404.html" {
			return nil
		}
		raw, err := root.ReadFile(name)
		if err != nil {
			return err
		}
		path := "/" + name
		if strings.HasSuffix(path, "/index.html") {
			path = strings.TrimSuffix(path, "index.html")
		} else {
			path = strings.TrimSuffix(path, ".html")
		}
		byPath[prefix+path] = previewProbe{path: prefix + path, hash: sha256.Sum256(raw), status: http.StatusOK}
		return nil
	})
	if err != nil {
		return nil, err
	}
	// Worker locale negotiation wins over the static entry document. Infer
	// allowed locale homes from the supplied site, without parsing Worker JS or
	// substituting the current checkout's configuration for the artifact.
	var homes []string
	for path := range byPath {
		relative := strings.TrimPrefix(path, prefix+"/")
		if strings.HasSuffix(relative, "/") && strings.Count(relative, "/") == 1 {
			homes = append(homes, (&url.URL{Path: path}).String())
		}
	}
	if len(homes) == 0 {
		return nil, fmt.Errorf("no locale homes available for readiness checks")
	}
	byPath[prefix+"/"] = previewProbe{path: prefix + "/", status: http.StatusFound, locations: homes}
	if prefix != "" {
		byPath[prefix] = previewProbe{path: prefix, status: http.StatusFound, locations: homes}
	}
	// Generated aliases are literal same-site 301 rules. Static builds also
	// contain fallback HTML at these paths, but Static Assets serves the rule.
	redirects, err := root.ReadFile("_redirects")
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, line := range strings.Split(string(redirects), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 || fields[2] != "301" || strings.HasPrefix(fields[0], "#") {
			continue
		}
		from, err := url.Parse(fields[0])
		if err != nil {
			return nil, err
		}
		to, err := url.Parse(fields[1])
		if err != nil {
			return nil, err
		}
		if from.IsAbs() || from.Host != "" || to.IsAbs() || to.Host != "" || !strings.HasPrefix(from.Path, "/") || !strings.HasPrefix(to.Path, "/") {
			continue
		}
		byPath[from.Path] = previewProbe{path: from.Path, status: http.StatusMovedPermanently, locations: []string{to.String()}}
	}
	for _, probe := range byPath {
		probes = append(probes, probe)
	}
	sort.Slice(probes, func(i, j int) bool { return probes[i].path < probes[j].path })
	return probes, nil
}

func (c *previewClient) verify(t *previewTarget, artifact string, manifest deployManifest, addresses []string) error {
	probes, err := previewProbes(artifact, manifest.BaseURL)
	if err != nil {
		return err
	}
	// Cloudflare takes a while to serve a new upload on every host, so the
	// checks share one deadline for retries.
	deadline := time.Now().Add(c.settle)
	seen := map[string]bool{}
	for _, address := range addresses {
		origin, err := url.Parse(address)
		if err != nil {
			return fmt.Errorf("parse preview URL: %w", err)
		}
		if origin.Scheme != "https" || origin.User != nil || origin.Port() != "" || (origin.Path != "" && origin.Path != "/") || origin.RawQuery != "" || origin.Fragment != "" {
			return fmt.Errorf("provider returned an unverifiable preview origin")
		}
		matched := false
		for _, host := range t.hosts {
			if globOverlap(strings.ToLower(origin.Hostname()), strings.ToLower(host)) {
				matched = true
			}
		}
		if !matched {
			return fmt.Errorf("provider returned a preview host outside verified Worker destinations")
		}
		if seen[origin.Host] {
			continue
		}
		seen[origin.Host] = true
		for _, probe := range probes {
			address := (&url.URL{Scheme: origin.Scheme, Host: origin.Host, Path: probe.path}).String()
			if err := c.probe(t, address, probe, deadline); err != nil {
				return err
			}
		}
	}
	return nil
}

// probe checks that an anonymous request is denied, then that the service
// token gets the supplied response. Until the deadline, it retries a response
// from a host that does not serve the upload yet.
func (c *previewClient) probe(t *previewTarget, address string, expected previewProbe, deadline time.Time) error {
	if err := c.retry(deadline, func() error { return c.probeAnonymous(address) }); err != nil {
		return err
	}
	return c.retry(deadline, func() error { return c.probeAuthorized(t, address, expected) })
}

// retry calls check until it returns anything but a pendingResponseError, or
// until the next attempt would come after the deadline.
func (c *previewClient) retry(deadline time.Time, check func() error) error {
	delay := c.retryDelay
	for {
		err := check()
		var pending *pendingResponseError
		if !errors.As(err, &pending) || time.Until(deadline) < delay {
			return err
		}
		select {
		case <-c.ctx.Done():
			return errors.Join(err, c.ctx.Err())
		case <-time.After(delay):
		}
		delay = min(2*delay, maxRetryDelay)
	}
}

// shellQuote quotes s for a POSIX shell unless it needs no quoting.
func shellQuote(s string) string {
	if s != "" && strings.Trim(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@%+=:,./_-") == "" {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// pendingResponseError is a response that a host gives while it does not
// serve the upload yet: an anonymous HTTP 404 from a new branch's host before
// Access protects it, or an authorized response that differs from the upload.
type pendingResponseError struct{ msg string }

func (e *pendingResponseError) Error() string { return e.msg }

func (c *previewClient) probeAnonymous(address string) (err error) {
	req, err := http.NewRequestWithContext(c.ctx, "GET", address, nil)
	if err != nil {
		return err
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, resp.Body.Close()) }()
	denied := resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden
	if resp.StatusCode == http.StatusFound || resp.StatusCode == http.StatusSeeOther || resp.StatusCode == http.StatusTemporaryRedirect {
		login, err := url.Parse(resp.Header.Get("Location"))
		if err != nil {
			return err
		}
		denied = login.Scheme == "https" && strings.HasSuffix(login.Hostname(), ".cloudflareaccess.com") && strings.HasPrefix(login.Path, "/cdn-cgi/access/login")
	}
	if !denied {
		msg := fmt.Sprintf("anonymous request was not denied by Access: %s (HTTP %d)", address, resp.StatusCode)
		if resp.StatusCode == http.StatusNotFound {
			return &pendingResponseError{msg}
		}
		return errors.New(msg)
	}
	return nil
}

func (c *previewClient) probeAuthorized(t *previewTarget, address string, expected previewProbe) (err error) {
	req, err := http.NewRequestWithContext(c.ctx, "GET", address, nil)
	if err != nil {
		return err
	}
	req.Header.Set("CF-Access-Client-Id", t.accessID)
	req.Header.Set("CF-Access-Client-Secret", t.accessSecret)
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, resp.Body.Close()) }()
	if resp.StatusCode != expected.status {
		return &pendingResponseError{fmt.Sprintf("authorized request failed: %s (HTTP %d)", address, resp.StatusCode)}
	}
	if len(expected.locations) > 0 {
		actual, err := req.URL.Parse(resp.Header.Get("Location"))
		if err != nil {
			return err
		}
		for _, location := range expected.locations {
			target, err := url.Parse(location)
			if err != nil {
				return err
			}
			if actual.String() == req.URL.ResolveReference(target).String() {
				return nil
			}
		}
		return &pendingResponseError{fmt.Sprintf("authorized redirect has an unexpected target: %s", address)}
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, resp.Body); err != nil {
		return fmt.Errorf("read authorized response: %w", err)
	}
	if !bytes.Equal(hash.Sum(nil), expected.hash[:]) {
		return &pendingResponseError{fmt.Sprintf("authorized response differs from supplied artifact: %s", address)}
	}
	return nil
}
