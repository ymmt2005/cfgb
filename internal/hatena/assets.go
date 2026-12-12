package hatena

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/ymmt2005/cfgb/internal/build"
)

// maxAssetBytes bounds one downloaded image (25 MiB); larger sources stay
// remote and are reported.
const maxAssetBytes = 25 << 20

// errRefused marks a request the asset client declined to make or follow;
// the image stays remote with a finding.
var errRefused = errors.New("refused")

// assetClient downloads owned images. Its dialer refuses non-public
// addresses at connect time, after DNS resolution, including on redirects.
func assetClient() *http.Client {
	dialer := &net.Dialer{Timeout: 30 * time.Second, Control: publicAddressOnly}
	transport := &http.Transport{
		Proxy:               nil,
		DialContext:         dialer.DialContext,
		TLSHandshakeTimeout: 30 * time.Second,
	}
	return &http.Client{Transport: transport, Timeout: 2 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxRedirects {
			return fmt.Errorf("%w: %w", errRefused, errTooManyRedirects)
		}
		if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
			return fmt.Errorf("%w: redirect to %s", errRefused, req.URL.Scheme)
		}
		return nil
	}}
}

func publicAddressOnly(_, address string, _ syscall.RawConn) error {
	addrPort, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	if !publicAddress(addrPort.Addr()) {
		return fmt.Errorf("%w: non-public address %s", errRefused, addrPort.Addr())
	}
	return nil
}

func publicAddress(a netip.Addr) bool {
	a = a.Unmap()
	return a.IsGlobalUnicast() && !a.IsPrivate() && !a.IsLoopback() && !a.IsLinkLocalUnicast() &&
		!netip.MustParsePrefix("100.64.0.0/10").Contains(a) && !netip.MustParsePrefix("fc00::/7").Contains(a)
}

// fetchAssets downloads images decided as owned, once per URL, and stores
// them with the groups that use them, deduplicated by content within a group.
func (p *planner) fetchAssets(client *http.Client, progress io.Writer) error {
	type fetched struct {
		raw  []byte
		mime string
		ext  string
		err  string
	}
	cache := map[string]*fetched{}
	for _, g := range p.groups {
		byHash := map[string]string{}
		for _, v := range g.variants {
			base, err := url.Parse(v.entry.AlternateURL)
			if err != nil {
				continue
			}
			for _, ref := range v.urls {
				if ref.Kind != "image" {
					continue
				}
				u, err := url.Parse(ref.URL)
				if err != nil {
					continue
				}
				abs := base.ResolveReference(u)
				if abs.Scheme != "http" && abs.Scheme != "https" {
					continue
				}
				key := abs.String()
				if !slices.Contains(p.images[key], v.entry.ID) {
					p.images[key] = append(p.images[key], v.entry.ID)
				}
				if !p.owned[key] {
					if _, decided := p.owned[key]; !decided {
						v.note("review", "remote-image", "%s stays remote; decide its ownership in assets.yaml", abs.Redacted())
					}
					continue
				}
				f := cache[key]
				if f == nil {
					if _, err := fmt.Fprintf(progress, "fetching %s\n", abs.Redacted()); err != nil {
						return &build.ExitError{Code: 3, Err: fmt.Errorf("write plan progress: %w", err)}
					}
					raw, mimeType, ext, problem, err := fetchAsset(client, abs)
					if err != nil {
						return err
					}
					f = &fetched{raw: raw, mime: mimeType, ext: ext, err: problem}
					cache[key] = f
				}
				if f.err != "" {
					v.note("review", "asset-unavailable", "%s stays remote: %s", abs.Redacted(), f.err)
					continue
				}
				sha := digest(f.raw)
				p.assetData[sha] = f.raw
				local, ok := byHash[sha]
				if !ok {
					local = assetPath(sha, f.ext)
					byHash[sha] = local
					g.assets = append(g.assets, PlanAsset{SourceURL: key, Path: path.Join("posts", g.key, local), SHA256: sha, MIME: f.mime, Bytes: int64(len(f.raw))})
				}
				g.assetByURL[key] = "./" + local
			}
		}
	}
	return nil
}

// fetchAsset returns the image bytes, or a problem that keeps the image
// remote (an HTTP status, a size or type the plan cannot store, or a request
// the client refused). err is set only for transport failures, which stop the
// plan.
func fetchAsset(client *http.Client, u *url.URL) (raw []byte, mimeType, ext, problem string, err error) {
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, "", "", err.Error(), nil
	}
	req.Header.Set("User-Agent", userAgent())
	resp, err := client.Do(req)
	if errors.Is(err, errRefused) {
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return nil, "", "", err.Error(), nil
	}
	if err != nil {
		return nil, "", "", "", &build.ExitError{Code: 3, Err: fmt.Errorf("E_HATENA_HTTP: GET %s: %w", u.Redacted(), err)}
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil && err == nil {
			err = &build.ExitError{Code: 3, Err: fmt.Errorf("E_HATENA_HTTP: GET %s: %w", u.Redacted(), closeErr)}
		}
	}()
	if resp.StatusCode != http.StatusOK {
		return nil, "", "", resp.Status, nil
	}
	raw, err = io.ReadAll(io.LimitReader(resp.Body, maxAssetBytes+1))
	if err != nil {
		return nil, "", "", "", &build.ExitError{Code: 3, Err: fmt.Errorf("E_HATENA_HTTP: GET %s: %w", u.Redacted(), err)}
	}
	if len(raw) > maxAssetBytes {
		return nil, "", "", "larger than 25 MiB", nil
	}
	mimeType, ext = imageType(raw, u.Path)
	if mimeType == "" {
		return nil, "", "", "not a recognized image", nil
	}
	return raw, mimeType, ext, "", nil
}

// imageType sniffs the bytes. SVG has no reliable signature, so an .svg path
// whose bytes sniff as XML or text is accepted as SVG when its first element
// is svg.
func imageType(raw []byte, urlPath string) (string, string) {
	sniffed := http.DetectContentType(raw)
	mediaType, _, err := mime.ParseMediaType(sniffed)
	if err != nil {
		return "", ""
	}
	switch mediaType {
	case "image/png":
		return mediaType, ".png"
	case "image/jpeg":
		return mediaType, ".jpg"
	case "image/gif":
		return mediaType, ".gif"
	case "image/webp":
		return mediaType, ".webp"
	case "image/bmp":
		return mediaType, ".bmp"
	case "text/xml", "text/plain":
		if strings.EqualFold(path.Ext(urlPath), ".svg") && isSVG(raw) {
			return "image/svg+xml", ".svg"
		}
	}
	return "", ""
}

// isSVG reports whether the first element of raw is svg. Entities and the
// declared encoding do not matter for that name, so neither is checked.
func isSVG(raw []byte) bool {
	d := xml.NewDecoder(bytes.NewReader(raw))
	d.Strict = false
	d.CharsetReader = func(_ string, r io.Reader) (io.Reader, error) { return r, nil }
	for {
		token, err := d.Token()
		if err != nil {
			return false
		}
		if start, ok := token.(xml.StartElement); ok {
			return start.Name.Local == "svg"
		}
	}
}
