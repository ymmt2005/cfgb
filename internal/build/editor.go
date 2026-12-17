package build

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/ymmt2005/cfgb/internal/config"
	"github.com/ymmt2005/cfgb/internal/editorbuild"
	"github.com/ymmt2005/cfgb/internal/version"
)

// DeployEditorOptions selects the configuration and the editor's GitHub
// secret, which the first deployment needs and a later one uses to replace
// it: PrivateKey, the PEM file of the GitHub App's private key that GitHub
// downloads, for editor.github.auth: installation, or ClientSecret, a file
// holding the App's client secret, for user. Both are relative to Dir.
//
// Without CLOUDFLARE_API_TOKEN, AskToken, when set, asks for the token.
// Without CLOUDFLARE_ACCOUNT_ID, the account is the one the token reaches.
type DeployEditorOptions struct {
	Dir, Config, PrivateKey, ClientSecret string
	DryRun                                bool
	Stdout, Stderr                        io.Writer
	AskToken                              func() (string, error)
}

// editorTools are what deployEditor runs: toolchain installs the renderer's
// dependencies and returns the pinned cf script with a function that removes
// the installation, and run runs a command.
type editorTools struct {
	toolchain func(stdout, stderr io.Writer) (cf string, remove func() error, err error)
	run       toolCommand
}

// editorSetting is a text setting of the editor's Worker.
type editorSetting struct{ name, value string }

// workerBinding is one binding in the Cloudflare Workers script settings.
type workerBinding struct {
	Name string `json:"name"`
	Type string `json:"type"`
	Text string `json:"text"`
}

// The Worker secrets that hold the GitHub App's private key and its client
// secret.
const (
	appKeySecret = "CFGB_APP_PRIVATE_KEY"
	clientSecret = "CFGB_CLIENT_SECRET"
)

// editorAuth is one way for the editor's Worker to reach GitHub, as
// editor.github.auth chooses: the cfgb.yaml settings it needs and the Worker
// settings they become, the Worker secret, what that secret is in messages,
// and the flag and file that give it. trim trims a secret that is copied as
// text.
type editorAuth struct {
	mode               string
	settings           []editorAuthSetting
	secret, flag, what string
	file               func(DeployEditorOptions) string
	trim               bool
}

// editorAuthSetting is a cfgb.yaml setting of an editorAuth, the Worker
// setting it becomes, and its value.
type editorAuthSetting struct {
	field, binding string
	value          func(*config.File) string
}

var editorAuths = []editorAuth{
	{
		mode: "installation", secret: appKeySecret, flag: "--private-key", what: "the GitHub App's private key",
		file: func(opts DeployEditorOptions) string { return opts.PrivateKey },
		settings: []editorAuthSetting{
			{"editor.github.appId", "CFGB_APP_ID", func(cfg *config.File) string { return cfg.Editor.GitHub.AppID }},
			{"editor.github.installationId", "CFGB_INSTALLATION_ID", func(cfg *config.File) string { return cfg.Editor.GitHub.InstallationID }},
		},
	},
	{
		mode: "user", secret: clientSecret, flag: "--client-secret", what: "the GitHub App's client secret", trim: true,
		file: func(opts DeployEditorOptions) string { return opts.ClientSecret },
		settings: []editorAuthSetting{
			{"editor.github.clientId", "CFGB_CLIENT_ID", func(cfg *config.File) string { return cfg.Editor.GitHub.ClientID }},
		},
	},
}

// unused returns the Worker settings and secrets of the other ways, which a
// deployment of auth leaves out.
func (auth editorAuth) unused() []string {
	var names []string
	for _, other := range editorAuths {
		if other.mode == auth.mode {
			continue
		}
		for _, setting := range other.settings {
			names = append(names, setting.binding)
		}
		names = append(names, other.secret)
	}
	return names
}

// DeployEditor deploys this CFGB's browser editor to Cloudflare, unless the
// deployed editor already runs this CFGB with the same settings.
func DeployEditor(opts DeployEditorOptions) error {
	archive, err := editorbuild.Archive()
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("read the embedded editor: %w", err)}
	}
	// Each request has the client's own timeout; the installs and the upload
	// between the two reads take as long as they take.
	return deployEditor(opts, archive, newCloudflareClient(context.Background()), editorTools{toolchain: editorToolchain, run: command})
}

func deployEditor(opts DeployEditorOptions, archive []byte, client *previewClient, tools editorTools) (err error) {
	if opts.Stdout == nil {
		opts.Stdout = io.Discard
	}
	if opts.Stderr == nil {
		opts.Stderr = io.Discard
	}
	cfg, err := LoadConfig(opts.Dir, opts.Config)
	if err != nil {
		return err
	}
	wanted, auth, err := editorSettings(cfg)
	if err != nil {
		return err
	}
	// The other way's secret has no place on this Worker.
	for _, other := range editorAuths {
		if other.mode != auth.mode && other.file(opts) != "" {
			return &ExitError{Code: 2, Err: fmt.Errorf("E_EDITOR_SECRET: %s is for editor.github.auth: %s; with %s, pass %s FILE", other.flag, other.mode, auth.mode, auth.flag)}
		}
	}
	keyFile := auth.file(opts)
	if archive == nil {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: this cfgb was built without the editor; use a release binary or image")}
	}
	token := os.Getenv("CLOUDFLARE_API_TOKEN")
	if token == "" && opts.AskToken != nil {
		if token, err = opts.AskToken(); err != nil {
			return &ExitError{Code: 3, Err: fmt.Errorf("read the Cloudflare API token: %w", err)}
		}
	}
	if token == "" {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_DEPLOY_TARGET: set CLOUDFLARE_API_TOKEN")}
	}
	account := os.Getenv("CLOUDFLARE_ACCOUNT_ID")
	if account == "" {
		if account, err = tokenAccount(client, token, opts.Stdout); err != nil {
			return err
		}
	}
	name := cfg.Editor.WorkerName
	current, deployed, err := client.workerBindings(account, name, token)
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("read the editor Worker %s: %w", name, err)}
	}
	changed, hasSecret := editorChanges(wanted, current, auth.secret)
	// cf attaches the host name after it deploys the settings, so a run that
	// failed in between leaves current settings on a Worker without its host.
	attached := false
	if deployed && hasSecret && len(changed) == 0 {
		attached, err = client.workerServes(account, name, cfg.Editor.Hostname, token)
		if err != nil {
			return &ExitError{Code: 3, Err: fmt.Errorf("read the host names of the editor Worker %s: %w", name, err)}
		}
	}
	if keyFile == "" && attached {
		return progress(opts.Stdout, "editor %s is up to date with CFGB %s\n", name, version.Version)
	}
	if keyFile == "" && !hasSecret {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_EDITOR_SECRET: the editor Worker %s has no %s; pass %s FILE with %s", name, auth.secret, auth.flag, auth.what)}
	}
	var reason string
	switch {
	case !deployed:
		reason = "it is not deployed"
	case !hasSecret:
		reason = "it has no " + auth.secret
	case len(changed) > 0:
		reason = "these settings differ: " + strings.Join(changed, ", ")
	case !attached:
		reason = "it does not serve " + cfg.Editor.Hostname
	default:
		reason = auth.flag + " was given"
	}
	var key []byte
	if keyFile != "" {
		if !filepath.IsAbs(keyFile) {
			keyFile = filepath.Join(opts.Dir, keyFile)
		}
		key, err = os.ReadFile(keyFile)
		if err != nil {
			return &ExitError{Code: 2, Err: fmt.Errorf("E_EDITOR_SECRET: read %s: %w", auth.what, err)}
		}
		// GitHub shows the client secret to copy; a file of it may end
		// with a newline. An empty one cannot sign anyone in.
		if auth.trim {
			key = bytes.TrimSpace(key)
			if len(key) == 0 {
				return &ExitError{Code: 2, Err: fmt.Errorf("E_EDITOR_SECRET: %s is empty", keyFile)}
			}
		}
	}
	if err := progress(opts.Stdout, "deploying editor %s, as %s\n", name, reason); err != nil {
		return err
	}
	upload, err := os.MkdirTemp("", "cfgb-editor-*")
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("create upload workspace: %w", err)}
	}
	defer func() {
		if removeErr := os.RemoveAll(upload); removeErr != nil {
			err = errors.Join(err, &ExitError{Code: 3, Err: fmt.Errorf("remove upload workspace %s: %w", upload, removeErr)})
		}
	}()
	if err := writeEditorOutput(archive, upload, cfg, account, wanted, auth); err != nil {
		return err
	}
	// cf reads secrets from a JSON file. It stays in the private upload
	// workspace, outside the Build Output that cf uploads.
	secrets := ""
	if key != nil {
		secrets = filepath.Join(upload, "secrets.json")
		if err := writeSecretsFile(secrets, auth.secret, key); err != nil {
			return err
		}
	}
	cf, remove, err := tools.toolchain(opts.Stdout, opts.Stderr)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, remove()) }()
	args := []string{cf, "deploy", "--prebuilt", "--force"}
	if secrets != "" {
		args = append(args, "--secrets-file", secrets)
	}
	if opts.DryRun {
		args = append(args, "--dry-run")
	}
	// cf reads the token and account from its environment, which lacks them
	// when they were asked for or looked up.
	env := append(slices.Clone(cfExtraEnv), "CLOUDFLARE_API_TOKEN="+token, "CLOUDFLARE_ACCOUNT_ID="+account)
	if err := tools.run(upload, opts.Stdout, opts.Stderr, env, "node", args...); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("cloudflare deploy-editor: %w", err)}
	}
	if opts.DryRun {
		return nil
	}
	// A deployment that lost the secret, or did not take, fails here rather
	// than on the editor's first request.
	after, deployed, err := client.workerBindings(account, name, token)
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("read the deployed editor Worker %s: %w", name, err)}
	}
	_, hasSecret = editorChanges(wanted, after, auth.secret)
	if !deployed || !hasSecret {
		return &ExitError{Code: 3, Err: fmt.Errorf("E_EDITOR_SECRET: the deployed editor Worker %s has no %s; deploy again with %s FILE", name, auth.secret, auth.flag)}
	}
	// Only the version is checked: the API may leave out the text of a
	// setting, which the next run then deploys again.
	hasVersion := false
	for _, binding := range after {
		if binding.Name != "CFGB_VERSION" {
			continue
		}
		hasVersion = true
		if binding.Text != "" && binding.Text != version.Version {
			return &ExitError{Code: 3, Err: fmt.Errorf("the deployed editor Worker %s runs CFGB %s, not %s", name, binding.Text, version.Version)}
		}
	}
	if !hasVersion {
		return &ExitError{Code: 3, Err: fmt.Errorf("the deployed editor Worker %s has no CFGB_VERSION setting", name)}
	}
	return progress(opts.Stdout, "deployed editor %s to https://%s/\n", name, cfg.Editor.Hostname)
}

// tokenAccount returns the one Cloudflare account that token reaches.
func tokenAccount(client *previewClient, token string, stdout io.Writer) (string, error) {
	var accounts []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if _, err := client.api("GET", "/accounts?per_page=50", token, nil, &accounts); err != nil {
		if apiErr := (*cfAPIError)(nil); errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden {
			err = fmt.Errorf("%w; set CLOUDFLARE_ACCOUNT_ID to deploy without listing them", err)
		}
		return "", &ExitError{Code: 3, Err: fmt.Errorf("list the API token's Cloudflare accounts: %w", err)}
	}
	if len(accounts) != 1 {
		return "", &ExitError{Code: 2, Err: fmt.Errorf("E_DEPLOY_TARGET: the API token reaches %d Cloudflare accounts; set CLOUDFLARE_ACCOUNT_ID", len(accounts))}
	}
	if err := progress(stdout, "using Cloudflare account %s (%s)\n", accounts[0].Name, accounts[0].ID); err != nil {
		return "", err
	}
	return accounts[0].ID, nil
}

// writeSecretsFile writes key as the Worker secret name to file, the secrets
// file that cf reads, readable only by the user.
func writeSecretsFile(file, name string, key []byte) error {
	raw, err := json.Marshal(map[string]string{name: string(key)})
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("encode %s for cf: %w", name, err)}
	}
	if err := os.WriteFile(file, raw, 0o600); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("write %s for cf: %w", name, err)}
	}
	return nil
}

func progress(w io.Writer, format string, args ...any) error {
	if _, err := fmt.Fprintf(w, format, args...); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("write progress: %w", err)}
	}
	return nil
}

// editorSettings returns the editor Worker's text settings from cfg, in the
// order they are reported, and how it reaches GitHub, or an error naming a
// missing editor setting.
func editorSettings(cfg *config.File) ([]editorSetting, editorAuth, error) {
	editor := cfg.Editor
	i := slices.IndexFunc(editorAuths, func(auth editorAuth) bool { return auth.mode == editor.GitHub.Auth })
	if i < 0 {
		return nil, editorAuth{}, &ExitError{Code: 2, Err: fmt.Errorf("E_EDITOR_CONFIG: editor.github.auth is %q; use installation or user", editor.GitHub.Auth)}
	}
	auth := editorAuths[i]
	fields := []struct{ name, value string }{
		{"editor.hostname", editor.Hostname},
		{"editor.workerName", editor.WorkerName},
		{"editor.access.issuer", editor.Access.Issuer},
		{"editor.access.audience", editor.Access.Audience},
		{"editor.github.repository", editor.GitHub.Repository},
	}
	for _, setting := range auth.settings {
		fields = append(fields, struct{ name, value string }{setting.field, setting.value(cfg)})
	}
	for _, field := range fields {
		if field.value == "" {
			return nil, editorAuth{}, &ExitError{Code: 2, Err: fmt.Errorf("E_EDITOR_CONFIG: set %s in cfgb.yaml to deploy the editor", field.name)}
		}
	}
	site, err := editorSite(cfg)
	if err != nil {
		return nil, editorAuth{}, &ExitError{Code: 2, Err: fmt.Errorf("E_EDITOR_CONFIG: %w", err)}
	}
	siteJSON, err := json.Marshal(site)
	if err != nil {
		return nil, editorAuth{}, &ExitError{Code: 3, Err: fmt.Errorf("encode the editor's site settings: %w", err)}
	}
	// The host name is a setting too, so that moving the editor deploys it.
	settings := []editorSetting{
		{"CFGB_VERSION", version.Version},
		{"CFGB_EDITOR_HOSTNAME", editor.Hostname},
		{"CFGB_SITE", string(siteJSON)},
		{"CFGB_ACCESS_ISSUER", editor.Access.Issuer},
		{"CFGB_ACCESS_AUD", editor.Access.Audience},
		{"CFGB_REPOSITORY", editor.GitHub.Repository},
		{"CFGB_BASE_BRANCH", cfg.Deploy.ProductionBranch},
		{"CFGB_GITHUB_AUTH", auth.mode},
	}
	for _, setting := range auth.settings {
		settings = append(settings, editorSetting{setting.binding, setting.value(cfg)})
	}
	return settings, auth, nil
}

// editorChanges returns the names of the wanted settings that the deployed
// bindings lack or hold another value for, and whether they hold the secret
// named secret. A value the API does not return counts as different.
func editorChanges(wanted []editorSetting, current []workerBinding, secret string) (changed []string, hasSecret bool) {
	texts := map[string]string{}
	for _, binding := range current {
		switch binding.Type {
		case "plain_text":
			texts[binding.Name] = binding.Text
		case "secret_text":
			hasSecret = hasSecret || binding.Name == secret
		}
	}
	for _, setting := range wanted {
		if value, ok := texts[setting.name]; !ok || value != setting.value {
			changed = append(changed, setting.name)
		}
	}
	return changed, hasSecret
}

// workerBindings returns the bindings of the named Worker, and false when the
// account has no such Worker.
func (c *previewClient) workerBindings(account, name, token string) ([]workerBinding, bool, error) {
	var result struct {
		Bindings []workerBinding `json:"bindings"`
	}
	_, err := c.api("GET", "/accounts/"+url.PathEscape(account)+"/workers/scripts/"+url.PathEscape(name)+"/settings", token, nil, &result)
	if apiErr := (*cfAPIError)(nil); errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return result.Bindings, true, nil
}

// workerServes reports whether the named Worker serves hostname as its
// custom domain.
func (c *previewClient) workerServes(account, name, hostname, token string) (bool, error) {
	var domains []struct {
		Hostname string `json:"hostname"`
		Service  string `json:"service"`
	}
	query := url.Values{"hostname": {hostname}, "service": {name}}
	if _, err := c.api("GET", "/accounts/"+url.PathEscape(account)+"/workers/domains?"+query.Encode(), token, nil, &domains); err != nil {
		return false, err
	}
	for _, domain := range domains {
		if domain.Hostname == hostname && domain.Service == name {
			return true, nil
		}
	}
	return false, nil
}

// writeEditorOutput stages the embedded editor as cf Build Output under
// upload, with the Worker's name, host name and settings from cfg, and
// without the settings of the GitHub authentication that auth is not.
func writeEditorOutput(archive []byte, upload string, cfg *config.File, account string, wanted []editorSetting, auth editorAuth) error {
	dir := filepath.Join(upload, filepath.FromSlash(buildOutputDir), "workers", "default")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("create Build Output: %w", err)}
	}
	if err := extractEditor(archive, dir); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("extract the embedded editor: %w", err)}
	}
	raw, err := os.ReadFile(filepath.Join(dir, "worker.config.json"))
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("read the editor's Worker settings: %w", err)}
	}
	var settings map[string]any
	if err := json.Unmarshal(raw, &settings); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("decode the editor's Worker settings: %w", err)}
	}
	env, ok := settings["env"].(map[string]any)
	if !ok {
		return &ExitError{Code: 3, Err: fmt.Errorf("the editor's Worker settings have no bindings")}
	}
	for _, name := range auth.unused() {
		delete(env, name)
	}
	values := map[string]string{}
	for _, setting := range wanted {
		values[setting.name] = setting.value
		env[setting.name] = map[string]string{"type": "text", "value": setting.value}
	}
	// Every text setting of the editor's build must come from cfgb.yaml. The
	// static assets, the secret and Workers AI need no value.
	for name, binding := range env {
		if _, ok := values[name]; ok {
			continue
		}
		fields, _ := binding.(map[string]any)
		if kind := fields["type"]; kind != "assets" && kind != "secret" && kind != "ai" {
			return &ExitError{Code: 3, Err: fmt.Errorf("the embedded editor has a setting %s that cfgb deploy-editor does not set", name)}
		}
	}
	if binding, _ := env[auth.secret].(map[string]any); binding["type"] != "secret" {
		return &ExitError{Code: 3, Err: fmt.Errorf("the embedded editor does not declare the secret %s", auth.secret)}
	}
	settings["name"] = cfg.Editor.WorkerName
	settings["domains"] = []string{cfg.Editor.Hostname}
	settings["workersDev"] = false
	settings["previewUrls"] = false
	if err := writeJSON(filepath.Join(dir, "worker.config.json"), settings); err != nil {
		return err
	}
	return writeBuildOutputConfig(upload, account, false)
}

// extractEditor writes the regular files and directories of the gzipped tar
// archive under dest.
func extractEditor(archive []byte, dest string) (err error) {
	gz, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, gz.Close()) }()
	tr := tar.NewReader(gz)
	for {
		header, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		name := path.Clean(strings.TrimPrefix(header.Name, "./"))
		if name == "." {
			continue
		}
		if !filepath.IsLocal(filepath.FromSlash(name)) {
			return fmt.Errorf("archive entry %q is outside the archive", header.Name)
		}
		target := filepath.Join(dest, filepath.FromSlash(name))
		switch header.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o700); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
				return err
			}
			if err := writeEntry(target, tr); err != nil {
				return err
			}
		default:
			return fmt.Errorf("archive entry %q is not a file or directory", header.Name)
		}
	}
}

func writeEntry(target string, r io.Reader) (err error) {
	file, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	_, err = io.Copy(file, r)
	return err
}

// editorToolchain installs the renderer's pinned dependencies in a new
// workspace and returns its cf, checked against the release pins.
func editorToolchain(stdout, stderr io.Writer) (string, func() error, error) {
	pins, err := loadToolchain()
	if err != nil {
		return "", nil, &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: %w", err)}
	}
	renderer, err := PrepareRenderer(stdout, stderr)
	if err != nil {
		return "", nil, err
	}
	remove := func() error {
		if err := renderer.Remove(); err != nil {
			return &ExitError{Code: 3, Err: err}
		}
		return nil
	}
	cf := filepath.Join(renderer.Dir, "node_modules", "cf", "bin", "cf")
	if err := checkCf(command, renderer.Dir, cf, stderr, pins.CfVersion); err != nil {
		return "", nil, errors.Join(err, remove())
	}
	return cf, remove, nil
}
