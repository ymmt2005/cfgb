package hatena

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/goccy/go-yaml"

	"github.com/ymmt2005/cfgb/internal/build"
	"github.com/ymmt2005/cfgb/internal/textinput"
)

// Decisions are the reviewed human choices plan reads. Every file is optional;
// a missing file means no decisions of that kind.
type Decisions struct {
	Pairs      PairDecisions
	Categories CategoryDecisions
	Entries    EntryDecisions
	Assets     AssetDecisions
}

// PairDecisions lists translation groups. Each approved group maps locales to
// source entry IDs; the optional articleKey key names the group directory as
// <YYYY>/<article key>. Rejected groups only silence candidates.
type PairDecisions struct {
	SchemaVersion int                 `yaml:"schemaVersion"`
	Approved      []map[string]string `yaml:"approved"`
	Rejected      []map[string]string `yaml:"rejected"`
}

// CategoryDecisions map each blog's categories to topic keys.
type CategoryDecisions struct {
	SchemaVersion int               `yaml:"schemaVersion"`
	Mappings      []CategoryMapping `yaml:"mappings"`
}

// CategoryMapping maps one Hatena category of one locale to a topic key.
type CategoryMapping struct {
	Locale   string `yaml:"locale"`
	Category string `yaml:"category"`
	Topic    string `yaml:"topic"`
}

// EntryDecisions carry per-entry choices.
type EntryDecisions struct {
	SchemaVersion int             `yaml:"schemaVersion"`
	Entries       []EntryDecision `yaml:"entries"`
}

// EntryDecision sets one entry's slug, replaces its category-derived topics
// when Topics is non-empty, and supplies a human-written summary.
type EntryDecision struct {
	SourceID string   `yaml:"sourceId"`
	Slug     string   `yaml:"slug"`
	Topics   []string `yaml:"topics"`
	Summary  string   `yaml:"summary"`
}

// AssetDecisions record which remote images the author owns. Only owned
// images are downloaded into articles; the rest stay remote.
type AssetDecisions struct {
	SchemaVersion int             `yaml:"schemaVersion"`
	Assets        []AssetDecision `yaml:"assets"`
}

// AssetDecision is the ownership decision for one image URL.
type AssetDecision struct {
	SourceURL string `yaml:"sourceUrl"`
	Owned     bool   `yaml:"owned"`
}

const pairArticleKey = "articleKey"

// loadDecisions reads the decision files in dir. An empty dir means none.
func loadDecisions(dir string) (Decisions, error) {
	var d Decisions
	if dir == "" {
		return d, nil
	}
	for _, file := range []struct {
		name  string
		value any
	}{
		{"pairs.yaml", &d.Pairs},
		{"categories.yaml", &d.Categories},
		{"entries.yaml", &d.Entries},
		{"assets.yaml", &d.Assets},
	} {
		if err := decodeDecision(filepath.Join(dir, file.name), file.value); err != nil {
			return Decisions{}, err
		}
	}
	return d, nil
}

func decodeDecision(path string, value any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return &build.ExitError{Code: 3, Err: fmt.Errorf("read decisions: %w", err)}
	}
	text, err := textinput.Normalize(raw)
	if err != nil {
		return &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_DECISION: %s: %w", path, err)}
	}
	if err := yaml.UnmarshalWithOptions(text, value, yaml.DisallowUnknownField()); err != nil {
		return &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_DECISION: %s: %w", path, err)}
	}
	return nil
}
