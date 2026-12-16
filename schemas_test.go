package cfgb_test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/goccy/go-yaml"
	"github.com/santhosh-tekuri/jsonschema/v6"
	cfgb "github.com/ymmt2005/cfgb"
	"github.com/ymmt2005/cfgb/internal/config"
	"github.com/ymmt2005/cfgb/internal/exampletest"
	"github.com/ymmt2005/cfgb/internal/frontmatter"
)

// node is the part of a JSON Schema that the tests compare with Go types.
type node struct {
	Type                 any              `json:"type"`
	Properties           map[string]*node `json:"properties"`
	AdditionalProperties json.RawMessage  `json:"additionalProperties"`
	Default              any              `json:"default"`
	Definitions          map[string]*node `json:"definitions"`
	Enum                 []string         `json:"enum"`
}

func readNode(t *testing.T, name string) *node {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("schemas", name))
	if err != nil {
		t.Fatal(err)
	}
	var n node
	if err := json.Unmarshal(raw, &n); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return &n
}

// TestConfigSchemaMatchesConfig checks that cfgb.schema.json has the settings
// and defaults of the Go type cfgb.yaml decodes into.
func TestConfigSchemaMatchesConfig(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	file := filepath.Join(dir, "cfgb.yaml")
	if err := os.WriteFile(file, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	defaults, err := config.LoadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	compareSchema(t, "", readNode(t, "cfgb.schema.json"), reflect.ValueOf(*defaults))
}

func compareSchema(t *testing.T, path string, n *node, value reflect.Value) {
	t.Helper()
	switch value.Kind() {
	case reflect.Struct:
		if string(n.AdditionalProperties) != "false" {
			t.Errorf("%s: additionalProperties is not false, but cfgb rejects unknown settings", path)
		}
		seen := map[string]bool{}
		for i := range value.NumField() {
			field := value.Type().Field(i)
			if !field.IsExported() {
				continue
			}
			key, _, _ := strings.Cut(field.Tag.Get("yaml"), ",")
			seen[key] = true
			child, ok := n.Properties[key]
			if !ok {
				t.Errorf("%s.%s: missing from the schema", path, key)
				continue
			}
			compareSchema(t, path+"."+key, child, value.Field(i))
		}
		for key := range n.Properties {
			if !seen[key] {
				t.Errorf("%s.%s: in the schema, but cfgb.yaml has no such setting", path, key)
			}
		}
	case reflect.Map:
		var item node
		if err := json.Unmarshal(n.AdditionalProperties, &item); err != nil {
			t.Errorf("%s: additionalProperties is not a schema: %v", path, err)
			return
		}
		compareSchema(t, path+".*", &item, reflect.New(value.Type().Elem()).Elem())
	default:
		got, err := json.Marshal(n.Default)
		if err != nil {
			t.Fatal(err)
		}
		want, err := json.Marshal(value.Interface())
		if err != nil {
			t.Fatal(err)
		}
		if n.Default == nil && value.IsZero() {
			return
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s: schema default %s, cfgb default %s", path, got, want)
		}
	}
}

// TestConfigSchemaLanguages checks that cfgb.schema.json lists the languages
// of the release catalog.
func TestConfigSchemaLanguages(t *testing.T) {
	t.Parallel()
	raw, err := cfgb.FS.ReadFile("renderer/src/lib/locales.json")
	if err != nil {
		t.Fatal(err)
	}
	var catalog struct {
		Locales map[string]json.RawMessage `json:"locales"`
	}
	if err := json.Unmarshal(raw, &catalog); err != nil {
		t.Fatal(err)
	}
	var want []string
	for language := range catalog.Locales {
		want = append(want, language)
	}
	language := readNode(t, "cfgb.schema.json").Definitions["language"]
	if language == nil {
		t.Fatal("cfgb.schema.json has no language definition")
	}
	got := slices.Clone(language.Enum)
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Errorf("schema languages %v, catalog %v", got, want)
	}
}

// TestExampleMatchesSchemas validates the example corpus's settings, topics
// and link cards against the schemas.
func TestExampleMatchesSchemas(t *testing.T) {
	t.Parallel()
	root := exampletest.Root(t)
	configs, err := filepath.Glob(filepath.Join(root, "examples", "*.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	cards, err := filepath.Glob(filepath.Join(root, "src", "data", "linkcards", "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(cards) == 0 {
		t.Fatal("the example corpus has no link cards")
	}
	for schema, files := range map[string][]string{
		"cfgb.schema.json":     append([]string{filepath.Join(root, "cfgb.yaml")}, configs...),
		"topics.schema.json":   {filepath.Join(root, "src", "data", "topics.yaml")},
		"linkcard.schema.json": cards,
	} {
		compiled := compile(t, schema)
		for _, file := range files {
			raw, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var value any
			if err := yaml.Unmarshal(raw, &value); err != nil {
				t.Fatalf("%s: %v", file, err)
			}
			if err := compiled.Validate(jsonValue(t, value)); err != nil {
				t.Errorf("%s: %v", file, err)
			}
		}
	}
}

// TestSchemasAgreeWithCFGB checks that the schemas accept what cfgb accepts
// and reject what it rejects.
func TestSchemasAgreeWithCFGB(t *testing.T) {
	t.Parallel()
	const site = "site: {defaultLocale: ja}\nlocales: {ja: {label: 日本語}}\n"
	for _, c := range []struct {
		name, schema, text string
		valid              bool
	}{
		{"minimal", "cfgb.schema.json", site, true},
		{"no time zone, an http URL", "cfgb.schema.json", "site: {defaultLocale: ja, baseUrl: http://localhost:8080/}\nlocales: {ja: {label: 日本語}}\n", true},
		{"many latest posts", "cfgb.schema.json", site + "home: {latestPosts: 100}\n", true},
		{"previews without Access", "cfgb.schema.json", site + "security: {previewAccess: false}\n", true},
		{"numeric GitHub IDs", "cfgb.schema.json", site + "editor: {github: {appId: 1, installationId: 2}}\n", true},
		{"GitHub sign-in", "cfgb.schema.json", site + "editor: {github: {auth: user, clientId: Iv23client}}\n", true},
		{"unknown setting", "cfgb.schema.json", site + "site2: {}\n", false},
		{"unknown nested setting", "cfgb.schema.json", site + "editor: {github: {owner: me}}\n", false},
		{"unsupported language", "cfgb.schema.json", "site: {defaultLocale: ja}\nlocales: {ja: {label: 日本語}, en-US: {label: English}}\n", false},
		{"blank label", "cfgb.schema.json", "site: {defaultLocale: ja}\nlocales: {ja: {label: \" \"}}\n", false},
		{"no languages", "cfgb.schema.json", "site: {defaultLocale: ja}\nlocales: {}\n", false},
		{"no default language", "cfgb.schema.json", "site: {title: Blog}\nlocales: {ja: {label: 日本語}}\n", false},
		{"text for a number", "cfgb.schema.json", site + "home: {latestPosts: many}\n", false},
		{"topic IDs and languages", "topics.schema.json", "Go: {ja: Go, fr: Go}\nc++: {en: C++}\n", true},
		{"topic without names", "topics.schema.json", "go:\n", true},
		{"numeric topic name", "topics.schema.json", "protobuf: {ja: 3}\n", true},
		{"topic names as a list", "topics.schema.json", "go: [Go]\n", false},
	} {
		var value any
		if err := yaml.Unmarshal([]byte(c.text), &value); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got := cfgbAccepts(t, c.schema, c.text); got != c.valid {
			t.Errorf("%s: cfgb accepts it: %v, want %v", c.name, got, c.valid)
		}
		err := compile(t, c.schema).Validate(jsonValue(t, value))
		if got := err == nil; got != c.valid {
			t.Errorf("%s: the schema accepts it: %v, want %v (%v)", c.name, got, c.valid, err)
		}
	}
}

// cfgbAccepts reports whether cfgb build accepts text as the file schema describes.
func cfgbAccepts(t *testing.T, schema, text string) bool {
	t.Helper()
	switch schema {
	case "cfgb.schema.json":
		file := filepath.Join(t.TempDir(), "cfgb.yaml")
		if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		cfg, err := config.LoadFile(file)
		if err != nil {
			return false
		}
		return cfg.ValidateSite() == nil
	case "topics.schema.json":
		_, err := frontmatter.Topics([]byte(text))
		return err == nil
	}
	t.Fatalf("no loader for %s", schema)
	return false
}

// TestConfigSchemaAcceptsDecodedValues sets each setting and section of a
// valid cfgb.yaml to values of every JSON type, and checks that the schema
// accepts each document cfgb accepts. The schema may accept more: it cannot
// know, for example, every time zone.
func TestConfigSchemaAcceptsDecodedValues(t *testing.T) {
	t.Parallel()
	schema := compile(t, "cfgb.schema.json")
	samples := []any{2026, 1.5, true, false, nil, "5", "x", "true", "", []any{"a"}, map[string]any{}}
	for _, path := range settingPaths(reflect.TypeFor[config.File](), nil) {
		for _, sample := range samples {
			doc := map[string]any{
				"site":    map[string]any{"defaultLocale": "ja"},
				"locales": map[string]any{"ja": map[string]any{"label": "日本語"}},
			}
			set(doc, path, sample)
			raw, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			// JSON is YAML, so cfgb reads the same document.
			if !cfgbAccepts(t, "cfgb.schema.json", string(raw)) {
				continue
			}
			if err := schema.Validate(jsonValue(t, doc)); err != nil {
				t.Errorf("%s: cfgb accepts, the schema rejects: %v", raw, err)
			}
		}
	}
}

// settingPaths lists the YAML paths of every setting and section of a
// configuration type, naming the entry of a map "ja".
func settingPaths(typ reflect.Type, prefix []string) [][]string {
	var paths [][]string
	switch typ.Kind() {
	case reflect.Struct:
		for i := range typ.NumField() {
			field := typ.Field(i)
			if !field.IsExported() {
				continue
			}
			key, _, _ := strings.Cut(field.Tag.Get("yaml"), ",")
			path := append(slices.Clone(prefix), key)
			paths = append(paths, path)
			paths = append(paths, settingPaths(field.Type, path)...)
		}
	case reflect.Map:
		path := append(slices.Clone(prefix), "ja")
		paths = append(paths, path)
		paths = append(paths, settingPaths(typ.Elem(), path)...)
	}
	return paths
}

// set puts value at path in doc, replacing what is there.
func set(doc map[string]any, path []string, value any) {
	for _, key := range path[:len(path)-1] {
		next, ok := doc[key].(map[string]any)
		if !ok {
			next = map[string]any{}
			doc[key] = next
		}
		doc = next
	}
	doc[path[len(path)-1]] = value
}

// TestLinkcardSchemaCases checks the link-card schema against the cases
// that renderer/tests/load-site.test.mjs loads with the renderer.
func TestLinkcardSchemaCases(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile(filepath.Join("schemas", "testdata", "linkcard-cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name  string          `json:"name"`
		Card  json.RawMessage `json:"card"`
		Valid bool            `json:"valid"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	schema := compile(t, "linkcard.schema.json")
	for _, c := range cases {
		card, err := jsonschema.UnmarshalJSON(bytes.NewReader(c.Card))
		if err != nil {
			t.Fatal(err)
		}
		err = schema.Validate(card)
		if got := err == nil; got != c.Valid {
			t.Errorf("%s: the schema accepts it: %v, want %v (%v)", c.Name, got, c.Valid, err)
		}
	}
}

func compile(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
	compiler := jsonschema.NewCompiler()
	compiled, err := compiler.Compile(filepath.Join("schemas", name))
	if err != nil {
		t.Fatal(err)
	}
	return compiled
}

// jsonValue converts a decoded YAML value to the JSON value the validator reads.
func jsonValue(t *testing.T, value any) any {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	return doc
}
