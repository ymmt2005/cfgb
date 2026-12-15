package locale

import (
	"strings"
	"testing"
)

func TestValidateConfiguredLocales(t *testing.T) {
	t.Parallel()
	ja := map[string]Entry{"ja": {Label: "日本語"}, "en": {Label: "English"}}
	if err := Validate(ja, "ja"); err != nil {
		t.Fatal(err)
	}
	if err := Validate(map[string]Entry{}, "ja"); err == nil || !strings.Contains(err.Error(), "nonempty") {
		t.Fatalf("empty map: %v", err)
	}
	unsafe := map[string]Entry{"../../escape": {Label: "Bad"}, "ja": {Label: "日本語"}}
	if err := Validate(unsafe, "ja"); err == nil || !strings.Contains(err.Error(), "not supported") {
		t.Fatalf("unsafe: %v", err)
	}
	unsupported := map[string]Entry{"pt-BR": {Label: "Português"}, "ja": {Label: "日本語"}}
	err := Validate(unsupported, "ja")
	if err == nil || !strings.Contains(err.Error(), "not supported") {
		t.Fatalf("unsupported: %v", err)
	}
	blank := map[string]Entry{"ja": {Label: "  "}}
	if err := Validate(blank, "ja"); err == nil || !strings.Contains(err.Error(), "label") {
		t.Fatalf("blank label: %v", err)
	}
	if err := Validate(map[string]Entry{"ja": {Label: "日本語"}}, "en"); err == nil || !strings.Contains(err.Error(), "defaultLocale") {
		t.Fatalf("default: %v", err)
	}
}

func TestLanguageCatalogRequiresExactSupportedIdentifier(t *testing.T) {
	t.Parallel()
	for _, language := range []string{"ja", "en", "zh-Hans", "ko"} {
		if err := Validate(map[string]Entry{language: {Label: "Label"}}, language); err != nil {
			t.Fatalf("supported language %q: %v", language, err)
		}
	}
	for _, language := range []string{"EN", "JA", "en-US", "ja-JP", "zh-hans", "zh-CN", "KO", "ko-KR", "pt-BR", "fr", "../../escape", "%2e%2e", "", "constructor", "__proto__"} {
		if err := Validate(map[string]Entry{language: {Label: "Label"}}, language); err == nil || !strings.Contains(err.Error(), "not supported") {
			t.Fatalf("unsupported identifier %q: %v, want catalog-membership error", language, err)
		}
	}
}
