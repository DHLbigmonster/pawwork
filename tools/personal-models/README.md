# Local models: check and sync

`catalog.json` is the only shared baseline for the `openai-codex` model list. It contains public model descriptors, not accounts or credentials. The baseline is a local configuration reference, not a live report of account permissions. This tool works offline and never reads credentials, changes login, updates dependencies, or contacts a model endpoint.

## Run

Use ordinary Node.js 20+ and a locally available `yaml` 2.x package. From the PawWork repository root, with its existing dependencies installed:

```sh
node tools/personal-models/sync.mjs check --profile "$PROFILE_DIR"
node tools/personal-models/sync.mjs apply --profile "$PROFILE_DIR"
```

`PROFILE_DIR` is the existing profile **directory** that contains `cordis.patch.yml`. For example, current macOS PawWork Dev installations typically use `$HOME/.pawwork/dsh-dev/profiles/web`; specify the correct directory for your installation. No implied profile is selected. Windows PowerShell can use `$env:PROFILE_DIR` instead. Paths containing spaces must be quoted.

The tool tries to resolve the parser from the repository or from the desktop package's installed credentials dependency. If the checkout has no usable parser, pass `--yaml-from` with a **trusted local package directory** from which Node can resolve `yaml` 2.x. For the unpacked macOS PawWork Dev application:

```sh
node tools/personal-models/sync.mjs check --profile "$PROFILE_DIR" \
  --yaml-from '/Applications/PawWork Dev.app/Contents/Resources/app'
```

This uses a Node-resolvable installation, not a path embedded inside `app.asar`. No network fallback or automatic installation is attempted.

- `check` is read-only: **0** in sync, **2** changes needed, **1** refusal/error. It uses the same validation as `apply`.
- `apply` is the only writing command: **0** successful or already in sync, **1** refusal/error. Back up the patch if desired, and close other profile editors or the desktop app before applying. The CLI checks for concurrent changes before replacing the file, but does not lock out unrelated writers.

## What changes

The tool only edits the model list under the existing top-level `llm-pi-ai` patch row, `config.providers.openai-codex.models`. An empty provider mapping or a mapping without a `models` field can receive the list. Model IDs not in the catalog are kept; existing order is kept, and missing entries append in catalog order. For matching IDs, only catalog-declared fields are reconciled: mapping keys merge recursively, and declared scalar/array values take precedence. An ID-only entry does not override any fields. Removing a model from the catalog does not remove it from a profile. The default model, other providers and profile settings, and all untouched source text (including comments) are preserved. The tool never enables a provider or creates a profile.

The candidate is parsed and checked against the intended semantic merge before any write. Changed files are written through an exclusive temporary file and same-directory atomic rename, with permission bits preserved. In-sync `apply` does not rewrite the file. Symlink/hard-link targets, non-UTF-8 files, ambiguous patch rows/model IDs, anchors, aliases, explicit tags (including `!!js`), directives, multiple YAML documents, nonempty `modelOverrides`, and edits that would need to rewrite multiline/commented values or unsupported flow syntax are refused without changing the original. A normal block list and simple inline maps/lists are supported. No configuration content is printed on error.

## Tests

```sh
node --test tools/personal-models/sync.test.mjs
```

To test with the app parser instead, set `PAWWORK_TEST_YAML_FROM` to the same directory you would supply to `--yaml-from`. Tests use their own temporary fixture profiles, not the active profile.
