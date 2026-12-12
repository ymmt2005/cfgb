package hatena

import (
	"bytes"
	"cmp"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

// candidate is a possible translation pair between two locales. It is advice
// only: pairs.yaml is the sole pairing authority.
type candidate struct {
	a, b    *variant
	score   int
	signals []string
}

var titleWord = regexp.MustCompile(`[a-z0-9][a-z0-9.+-]{3,}`)

// candidates scores every pair of planned entries in different locales with
// deterministic signals. Only pairs with a content signal are reported, best
// first, ties by source IDs. Approved and rejected pairs are omitted.
func (p *planner) candidates() []candidate {
	decided := map[[2]string]bool{}
	for _, list := range [][]map[string]string{p.decisions.Pairs.Approved, p.decisions.Pairs.Rejected} {
		for _, pair := range list {
			var ids []string
			for k, id := range pair {
				if k != pairArticleKey {
					ids = append(ids, id)
				}
			}
			for _, x := range ids {
				for _, y := range ids {
					decided[[2]string{x, y}] = true
				}
			}
		}
	}
	vs := p.variantsInOrder()
	links := map[*variant]map[string]bool{}
	for _, v := range vs {
		links[v] = p.outboundLinks(v)
	}
	var out []candidate
	for i, a := range vs {
		for _, b := range vs[i+1:] {
			if a.entry.Locale == b.entry.Locale || a.group == b.group || decided[[2]string{a.entry.ID, b.entry.ID}] {
				continue
			}
			x, y := a, b
			if cmp.Compare(x.entry.ID, y.entry.ID) > 0 {
				x, y = y, x
			}
			c := candidate{a: x, b: y}
			if keyA, err := urlKey(a.entry.AlternateURL); err == nil && links[b][keyA] {
				c.score += 3
				c.signals = append(c.signals, fmt.Sprintf("%s links to %s", b.entry.Locale, a.entry.Locale))
			}
			if keyB, err := urlKey(b.entry.AlternateURL); err == nil && links[a][keyB] {
				c.score += 3
				c.signals = append(c.signals, fmt.Sprintf("%s links to %s", a.entry.Locale, b.entry.Locale))
			}
			if pa, pb := customPath(a), customPath(b); pa != "" && pa == pb {
				c.score += 3
				c.signals = append(c.signals, "same entry path "+pa)
			}
			shared := 0
			for l := range links[a] {
				if links[b][l] {
					shared++
				}
			}
			if shared > 0 {
				c.score += min(shared, 3)
				c.signals = append(c.signals, fmt.Sprintf("%d shared outbound links", shared))
			}
			words := 0
			wb := titleWord.FindAllString(strings.ToLower(b.entry.Title), -1)
			for _, w := range slices.Compact(slices.Sorted(slices.Values(titleWord.FindAllString(strings.ToLower(a.entry.Title), -1)))) {
				if slices.Contains(wb, w) {
					words++
				}
			}
			if words >= 2 {
				c.score++
				c.signals = append(c.signals, fmt.Sprintf("%d shared title words", words))
			}
			if c.score == 0 {
				continue
			}
			if a.entry.Published != nil && b.entry.Published != nil {
				if d := a.entry.Published.Sub(*b.entry.Published); d < 7*24*time.Hour && d > -7*24*time.Hour {
					c.score++
					c.signals = append(c.signals, "published within 7 days")
				}
			}
			out = append(out, c)
		}
	}
	slices.SortFunc(out, func(x, y candidate) int {
		return cmp.Or(cmp.Compare(y.score, x.score), cmp.Compare(x.a.entry.ID, y.a.entry.ID), cmp.Compare(x.b.entry.ID, y.b.entry.ID))
	})
	return out
}

// customPath is the entry's Hatena path when it is not a date path.
func customPath(v *variant) string {
	u, err := url.Parse(v.entry.AlternateURL)
	if err != nil {
		return ""
	}
	path := strings.TrimPrefix(u.Path, "/entry/")
	if datePath.MatchString(path) {
		return ""
	}
	if i := strings.LastIndex(path, "/"); i >= 0 {
		path = path[i+1:]
	}
	return path
}

// outboundLinks are the normalized absolute link targets of v.
func (p *planner) outboundLinks(v *variant) map[string]bool {
	set := map[string]bool{}
	base, err := url.Parse(v.entry.AlternateURL)
	if err != nil {
		return set
	}
	for _, ref := range v.urls {
		if ref.Kind != "link" {
			continue
		}
		u, err := url.Parse(ref.URL)
		if err != nil {
			continue
		}
		if key, err := urlKey(base.ResolveReference(u).String()); err == nil {
			set[key] = true
		}
	}
	return set
}

func (p *planner) candidatesReport() ([]byte, error) {
	var b bytes.Buffer
	// bytes.Buffer writes never return errors.
	b.WriteString("# Translation pair candidates from deterministic signals; scores are advisory.\n# Approve a pair by adding it to pairs.yaml, or silence it under rejected.\nschemaVersion: 1\ncandidates:\n")
	for _, c := range p.candidates() {
		fmt.Fprintf(&b, "- score: %d\n  signals: [%s]\n", c.score, strings.Join(quoteAll(c.signals), ", "))
		for _, v := range []*variant{c.a, c.b} {
			fmt.Fprintf(&b, "  # %s %s\n  %s: %s\n", v.entry.Locale, v.entry.Title, v.entry.Locale, quote(v.entry.ID))
		}
	}
	return b.Bytes(), nil
}

func quoteAll(list []string) []string {
	out := make([]string, len(list))
	for i, s := range list {
		out[i] = quote(s)
	}
	return out
}
