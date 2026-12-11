# changelog-forge

Generate Markdown release notes from two Git revisions. The TypeScript CLI and GitHub Action use the same core. The CLI can preview notes or add a release section to `CHANGELOG.md`. The Action returns preview Markdown as a multiline step output.

## Requirements and installation

Use Node.js 22 or later, npm, and Git 2.45 or later. The CLI and Action read local commits from a Git worktree with full history. In a shallow clone, run `git fetch --unshallow --tags` and retry. Fetch any other missing refs or tags separately. The examples were verified with Git 2.50.1. Git 2.45 has not been tested directly.

Build and run the CLI from the source checkout.

```sh
npm ci
npm run build
node dist/cli.js --help
```

The CLI has not been published to npm. To use it from another directory, build a tarball from the source checkout and install it into a temporary npm prefix.

```sh
cli_dir="$(mktemp -d)"
npm pack --pack-destination "$cli_dir"
npm install --prefix "$cli_dir" "$cli_dir/changelog-forge-0.1.0.tgz"
export PATH="$cli_dir/node_modules/.bin:$PATH"
changelog-forge --help
```

## Preview or write a release

Run these commands in a checkout with tags `v1.2.0` and `v1.3.0`.

```sh
changelog-forge --from v1.2.0 --to v1.3.0
changelog-forge --from v1.2.0 --to v1.3.0 --write --release-version v1.3.0
```

Both endpoints accept local tags, branches, commit SHAs, or single-revision expressions such as `HEAD~1`. The Git range is `from..to`, which selects commits reachable from `to` and excludes everything reachable from `from`. The refs can diverge. Merge commits are skipped, and regular commits brought in by a merge remain eligible.

### How commits are grouped

`feat` goes under **Features**, `fix` under **Fixes**, and `perf` under **Performance**. Other Conventional Commit types and plain commit subjects go under **Other Changes**. A scope such as `cli` in `feat(cli): preview notes` appears in bold.

**Breaking Changes** appears first when at least one commit qualifies. A commit qualifies when its header has `!` before the colon, as in `feat(cli)!: change flags`, or when its final trailer paragraph includes a nonempty `BREAKING CHANGE:` or `BREAKING-CHANGE:` footer. Each breaking commit appears once, in **Breaking Changes**. Footer descriptions take precedence over the subject. Empty groups are omitted. Within a group, commits are ordered by committer timestamp, newest first, with the full commit ID breaking ties in ascending order. Each bullet shows the first 12 characters of the commit ID.

### Output, writes, and errors

Preview prints an `## Unreleased` section to stdout. To write, pass both `--write` and `--release-version`. The CLI prints the versioned section to stdout and writes `CHANGELOG.md` at the worktree root, including when invoked from a subdirectory. The new section goes before the first recognized document-level version heading, preserving any introduction and Unreleased section above it. The CLI skips headings inside fenced code blocks and HTML comments. Comment delimiters in code spans, indented code blocks, backslash escapes, or a stray `-->` are plain text. If there is no visible version heading, the CLI appends the section. If an unclosed HTML block, including a comment, makes that insertion unsafe, close it before retrying. An empty range, including one with only merge commits, prints the requested heading followed by `No changes.` and leaves the file untouched.

The version must follow SemVer 2.0.0. An optional lowercase `v` is removed, and prerelease and build identifiers remain part of the version. The file records the resolved from and to commit IDs in an HTML comment after the version heading. Repeating a version with the same pair of commit IDs prints the section again and leaves the file unchanged. A different or missing range marker, or duplicate headings for that version, causes a conflict.

The exit code is `0` on success, `2` for invalid arguments, and `1` for errors such as missing or non-commit refs, shallow history, a version conflict, or an unavailable changelog file or lock. Errors go to stderr. If another process holds the write lock, retry after it finishes.

### Example with a temporary repository

Put the tarball-installed CLI on your PATH using the installation commands above.

```sh
demo_dir="$(mktemp -d)"
git -C "$demo_dir" init --quiet
git -C "$demo_dir" -c user.name=Demo -c user.email=demo@example.invalid \
  commit --quiet --allow-empty -m 'chore: seed demo'
git -C "$demo_dir" tag v1.2.0
git -C "$demo_dir" -c user.name=Demo -c user.email=demo@example.invalid \
  commit --quiet --allow-empty -m 'feat(cli): preview notes'
git -C "$demo_dir" tag v1.3.0

(
  cd "$demo_dir"
  changelog-forge --from v1.2.0 --to v1.3.0
  test ! -e CHANGELOG.md || exit 1

  changelog-forge --from v1.2.0 --to v1.3.0 --write --release-version v1.3.0
  cp CHANGELOG.md first-write.md
  changelog-forge --from v1.2.0 --to v1.3.0 --write --release-version v1.3.0
  cmp first-write.md CHANGELOG.md
)
```

The preview has this form, with the actual commit's abbreviated ID. Both write invocations print the same section under `## [1.3.0]`. A successful `cmp` produces no output.

```markdown
## Unreleased

### Features

- **cli:** preview notes (0123456789ab)
```

## GitHub Action

The Action runs under GitHub's `node24` runtime. It takes required `from` and `to` inputs, reads Git history from the checked-out repository, and returns the preview through the multiline `markdown` step output. The bundled action needs no npm install step. The preview writes only to the step output, and the workflow below displays it in the job summary.

### Use in another repository

Save the example as `.github/workflows/preview-release-notes.yml` in the repository whose history you want to read. The example uses the planned `feat/changelog-forge-mvp` ref and can run after that branch is pushed to GitHub. For a stable integration, replace that ref with a full commit SHA containing `action.yml` and `dist/action.js`. [GitHub guidance on pinning Actions](https://docs.github.com/en/actions/reference/security/secure-use#using-third-party-actions)

```yaml
name: Preview release notes
on:
  workflow_dispatch:
    inputs:
      from:
        description: Starting Git revision (excluded)
        required: true
        type: string
      to:
        description: Ending Git revision (included)
        required: true
        type: string

permissions:
  contents: read

jobs:
  preview:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          fetch-depth: 0
          persist-credentials: false
      - id: notes
        uses: duyhoang17204/changelog-forge@feat/changelog-forge-mvp
        with:
          from: ${{ inputs.from }}
          to: ${{ inputs.to }}
      - name: Show release notes
        env:
          RELEASE_NOTES: ${{ steps.notes.outputs.markdown }}
        run: printf '%s' "$RELEASE_NOTES" >> "$GITHUB_STEP_SUMMARY"
```

Use the **Run workflow** button on the **Actions** tab once the workflow file is on the consumer repository's default branch. Supply two revisions available in that checkout. [GitHub documentation for manual workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)

### Preview in this repository

The [bundled workflow](.github/workflows/preview.yml) uses the Action from the checkout with `uses: ./`. The GitHub default branch currently contains only the bootstrap commit, so the bundled workflow is unavailable from the **Run workflow** button. The Action bundle was exercised locally. A GitHub-hosted run remains unverified.

## Development

```sh
npm ci
npm run typecheck
npm run build
npm run check:dist
npm test
```

The TypeScript sources use strict checking. esbuild produces standalone CommonJS bundles for the CLI and Action with no runtime npm install step. The CLI bundles the CommonMark parser to locate release headings without rewriting the existing Markdown. Keep both `dist/*.js` files in Git. `npm run check:dist` compares them byte-for-byte with a fresh build.
