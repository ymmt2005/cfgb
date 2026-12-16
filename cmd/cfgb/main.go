// Command cfgb is the Git-based blog tool.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/spf13/cobra"
	"github.com/ymmt2005/cfgb/internal/build"
	"github.com/ymmt2005/cfgb/internal/hatena"
	"github.com/ymmt2005/cfgb/internal/version"
	"golang.org/x/term"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	cmd := newRootCommand(build.Run)
	// Cobra's help callback cannot return an error. Record stream failures so
	// help (and other framework output) cannot turn a failed write into exit 0.
	out := &checkedWriter{Writer: stdout}
	errOut := &checkedWriter{Writer: stderr}
	cmd.SetOut(out)
	cmd.SetErr(errOut)
	// A nil Cobra args slice would fall back to os.Args, including test flags.
	cmd.SetArgs(append([]string{}, args...))
	err := cmd.Execute()
	if writeErr := errors.Join(out.err, errOut.err); writeErr != nil {
		err = errors.Join(&build.ExitError{Code: 3, Err: fmt.Errorf("write command output: %w", writeErr)}, err)
	}
	if err != nil {
		if _, writeErr := fmt.Fprintln(stderr, err); writeErr != nil {
			// The diagnostic stream itself has failed; there is no other stream
			// to report it on. Preserve failure through the I/O exit code.
			return 3
		}
		var exit *build.ExitError
		if errors.As(err, &exit) {
			return exit.Code
		}
		return 2
	}
	return 0
}

type checkedWriter struct {
	io.Writer
	err error
}

func (w *checkedWriter) Write(p []byte) (int, error) {
	n, err := w.Writer.Write(p)
	if err == nil && n < len(p) {
		err = io.ErrShortWrite
	}
	if err != nil && w.err == nil {
		w.err = err
	}
	return n, err
}

// Construct each invocation independently: commands/flags must not retain
// parsed values across calls. Domain behavior stays in internal packages.
func newRootCommand(buildRun func(build.Options) error) *cobra.Command {
	var configPath string
	root := &cobra.Command{
		Use:           "cfgb",
		Short:         "Git-based Blog on Cloudflare",
		Version:       version.Version,
		SilenceErrors: true,
		SilenceUsage:  true,
		Args:          cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			return fmt.Errorf("cfgb: a command is required (implemented: version, build, deploy, preview, editor-settings, deploy-editor, import hatena)")
		},
	}
	root.CompletionOptions.DisableDefaultCmd = true
	root.SetVersionTemplate("cfgb {{.Version}}\n")
	root.PersistentFlags().StringVar(&configPath, "config", "", "configuration file (default: nearest ancestor cfgb.yaml)")
	root.PersistentFlags().BoolP("version", "v", false, "print the CFGB version")
	root.PersistentPreRunE = func(cmd *cobra.Command, args []string) error {
		if cmd.Flags().Changed("config") && configPath == "" {
			return fmt.Errorf("cfgb: --config requires a nonempty file path")
		}
		return nil
	}
	root.AddCommand(&cobra.Command{
		Use:   "version",
		Short: "Print the CFGB version",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "cfgb %s\n", version.Version)
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			return nil
		},
	})
	var out, baseURL string
	var static, force bool
	buildCmd := &cobra.Command{
		Use:     "build",
		Short:   "Build the site with the embedded renderer",
		Version: version.Version,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			dir, err := os.Getwd()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			return buildRun(build.Options{
				Dir: dir, Config: configPath, Out: out, BaseURL: baseURL, Static: static, Force: force,
				Stdin: cmd.InOrStdin(), Stdout: cmd.OutOrStdout(), Stderr: cmd.ErrOrStderr(),
			})
		},
	}
	buildCmd.Flags().StringVar(&out, "out", "", "artifact directory to replace, relative to the configuration directory (default: dist)")
	buildCmd.Flags().BoolVarP(&force, "force", "f", false, "replace existing output without confirmation")
	buildCmd.Flags().StringVar(&baseURL, "base-url", "", "override the public site URL, including its hosting path")
	buildCmd.Flags().BoolVar(&static, "static", false, "emit static entry/alias pages and direct language links for hosts without a Worker")
	root.AddCommand(buildCmd)
	var from string
	var dryRun bool
	deployCmd := &cobra.Command{
		Use: "deploy --from DIR", Short: "Deploy an existing artifact to Cloudflare",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if from == "" {
				return fmt.Errorf("cfgb deploy: --from DIR is required")
			}
			dir, err := os.Getwd()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			return build.Deploy(build.DeployOptions{
				Dir: dir, Config: configPath, From: from, DryRun: dryRun,
				Stdout: cmd.OutOrStdout(), Stderr: cmd.ErrOrStderr(),
			})
		},
	}
	deployCmd.Flags().StringVar(&from, "from", "", "existing build artifact, relative to the working directory")
	deployCmd.Flags().BoolVar(&dryRun, "dry-run", false, "check the upload with cf without publishing")
	root.AddCommand(deployCmd)
	var previewFrom string
	var previewDryRun bool
	previewCmd := &cobra.Command{
		Use: "preview --from DIR", Short: "Upload a private Cloudflare branch preview",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if previewFrom == "" {
				return fmt.Errorf("cfgb preview: --from DIR is required")
			}
			dir, err := os.Getwd()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			return build.Preview(build.PreviewOptions{Dir: dir, Config: configPath, From: previewFrom, DryRun: previewDryRun, Stdout: cmd.OutOrStdout(), Stderr: cmd.ErrOrStderr()})
		},
	}
	previewCmd.Flags().StringVar(&previewFrom, "from", "", "existing build artifact, relative to the working directory")
	previewCmd.Flags().BoolVar(&previewDryRun, "dry-run", false, "inspect Access and validate locally without changing Cloudflare")
	root.AddCommand(previewCmd)
	root.AddCommand(&cobra.Command{
		Use: "editor-settings", Short: "Print the site settings that the browser editor reads, as JSON",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			dir, err := os.Getwd()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			return build.EditorSettings(dir, configPath, cmd.OutOrStdout())
		},
	})
	var privateKey, clientSecretFile string
	var editorDryRun bool
	editorCmd := &cobra.Command{
		Use: "deploy-editor", Short: "Deploy the browser editor to Cloudflare unless it is up to date",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			dir, err := os.Getwd()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			opts := build.DeployEditorOptions{
				Dir: dir, Config: configPath, PrivateKey: privateKey, ClientSecret: clientSecretFile, DryRun: editorDryRun,
				Stdout: cmd.OutOrStdout(), Stderr: cmd.ErrOrStderr(),
			}
			if stdin := int(os.Stdin.Fd()); term.IsTerminal(stdin) {
				opts.AskToken = func() (string, error) { return askSecret(cmd.ErrOrStderr(), stdin, "Cloudflare API token: ") }
			}
			return build.DeployEditor(opts)
		},
	}
	editorCmd.Flags().StringVar(&privateKey, "private-key", "", "the GitHub App's private key, the .pem file GitHub downloads, to deploy with that key (editor.github.auth: installation)")
	editorCmd.Flags().StringVar(&clientSecretFile, "client-secret", "", "a file holding the GitHub App's client secret, to deploy with that secret (editor.github.auth: user)")
	editorCmd.Flags().BoolVar(&editorDryRun, "dry-run", false, "check the upload with cf without publishing")
	root.AddCommand(editorCmd)
	root.AddCommand(newImportCommand(&configPath))
	return root
}

// askSecret asks for a value on the terminal fd without echoing it.
func askSecret(prompt io.Writer, fd int, label string) (string, error) {
	if _, err := io.WriteString(prompt, label); err != nil {
		return "", err
	}
	value, err := term.ReadPassword(fd)
	if _, newlineErr := io.WriteString(prompt, "\n"); err == nil {
		err = newlineErr
	}
	return string(value), err
}

// newImportCommand returns the one-time migration commands. inventory reads
// its sources from flags; plan and apply work in the content repository's
// cfgb.yaml.
func newImportCommand(configPath *string) *cobra.Command {
	importCmd := &cobra.Command{
		Use: "import", Short: "Import content from another blog service",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			return fmt.Errorf("cfgb import: a source is required (implemented: hatena inventory, hatena plan, hatena apply)")
		},
	}
	hatenaCmd := &cobra.Command{
		Use: "hatena", Short: "Migrate Hatena blogs",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			return fmt.Errorf("cfgb import hatena: a command is required (implemented: inventory, plan, apply)")
		},
	}
	var out string
	var blogs []string
	var force bool
	inventoryCmd := &cobra.Command{
		Use:   "inventory --blog LOCALE=BLOG_ID... --out DIR",
		Short: "Capture a local snapshot of Hatena blogs through AtomPub",
		Long: "Capture every entry of each --blog through Hatena Blog AtomPub.\n" +
			"BLOG_ID is the blog's hatenablog domain, such as example.hatenablog.com, also for a blog with a custom domain.\n" +
			"Credentials come from " + hatena.UserEnv + " (Hatena ID) and " + hatena.APIKeyEnv + " (AtomPub API key).\n" +
			"cfgb.yaml is not read, so the global --config flag is ignored; --out is relative to the working directory.\n" +
			"Only GET requests are sent. The snapshot contains drafts and unpublished source and is readable only by its owner; keep it out of Git.",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			dir, err := os.Getwd()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			return hatena.Inventory(hatena.InventoryOptions{
				Dir: dir, Out: out, Blogs: blogs, Force: force,
				User: os.Getenv(hatena.UserEnv), APIKey: os.Getenv(hatena.APIKeyEnv),
				Stdin: cmd.InOrStdin(), Stdout: cmd.OutOrStdout(), Stderr: cmd.ErrOrStderr(),
			})
		},
	}
	inventoryCmd.Flags().StringArrayVar(&blogs, "blog", nil, "blog to capture as LOCALE=BLOG_ID, e.g. ja=example.hatenablog.com (repeatable)")
	inventoryCmd.Flags().StringVar(&out, "out", "", "snapshot directory to replace, relative to the working directory")
	inventoryCmd.Flags().BoolVarP(&force, "force", "f", false, "replace existing output without confirmation")
	hatenaCmd.AddCommand(inventoryCmd)
	var planOpts hatena.PlanOptions
	planCmd := &cobra.Command{
		Use:   "plan --input SNAPSHOT [--decisions DIR] --out DIR",
		Short: "Propose migrated articles from an inventory snapshot",
		Long: "Read an inventory snapshot and reviewed decisions, and write proposed articles, reports and plan.json to --out.\n" +
			"Nothing in the content repository changes. Paths are relative to the directory of the selected cfgb.yaml.\n" +
			"Markdown conversion runs in the embedded renderer, so Node.js and npm are required as for build.\n" +
			"Images decided as owned in assets.yaml are downloaded; nothing else is fetched.",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			dir, err := os.Getwd()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			opts := planOpts
			opts.Dir, opts.Config = dir, *configPath
			opts.Stdin, opts.Stdout, opts.Stderr = cmd.InOrStdin(), cmd.OutOrStdout(), cmd.ErrOrStderr()
			return hatena.Plan(opts)
		},
	}
	planCmd.Flags().StringVar(&planOpts.Input, "input", "", "inventory snapshot directory")
	planCmd.Flags().StringVar(&planOpts.Decisions, "decisions", "", "directory of reviewed decision files (pairs.yaml, categories.yaml, entries.yaml, assets.yaml)")
	planCmd.Flags().StringVar(&planOpts.Out, "out", "", "plan directory to replace")
	planCmd.Flags().BoolVarP(&planOpts.Force, "force", "f", false, "replace existing output without confirmation")
	hatenaCmd.AddCommand(planCmd)
	var applyOpts hatena.ApplyOptions
	applyCmd := &cobra.Command{
		Use:   "apply --plan DIR [--dry-run]",
		Short: "Write a reviewed plan into the content repository",
		Long: "Write the articles, images and provenance of a reviewed plan, and record each success in " + hatena.ManifestPath + ".\n" +
			"A target is written only when it is absent and unowned, or still holds the bytes of the last apply, and is unchanged since planning.\n" +
			"Other targets are kept: edits after the last apply with an unchanged source are reported as local edits, and the rest as conflicts in " + hatena.ConflictsPath + ", which exit 1 with E_CONFLICT.\n" +
			"An interrupted apply leaves " + hatena.JournalPath + "; the next apply verifies its targets before recording them.\n" +
			"--plan is relative to the directory of the selected cfgb.yaml.",
		Version: version.Version, Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			dir, err := os.Getwd()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			opts := applyOpts
			opts.Dir, opts.Config = dir, *configPath
			opts.Stdout = cmd.OutOrStdout()
			return hatena.Apply(opts)
		},
	}
	applyCmd.Flags().StringVar(&applyOpts.Plan, "plan", "", "plan directory written by cfgb import hatena plan")
	applyCmd.Flags().BoolVar(&applyOpts.DryRun, "dry-run", false, "report what apply would do without writing")
	hatenaCmd.AddCommand(applyCmd)
	importCmd.AddCommand(hatenaCmd)
	return importCmd
}
